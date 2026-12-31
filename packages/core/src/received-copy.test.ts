import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, setSyncResetState } from "./sync-replication.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import { initTestSchemaWithPeers, pairedSender, pairedSnapshotSender } from "./test-utils.js";

const PEER = "peer-1";
const SPACE = "acme-work";
const KEY = "key-1";
const at = (rev: number) => `2026-01-0${rev}T00:00:00.000Z`;
const TEXT = { title: "Title", body_text: "Body", visibility: "shared" };

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	ensureSyncTransferActivitySchema(db);
	setSyncResetState(db, { generation: 1, snapshot_id: "s-1", baseline_cursor: null }, SPACE);
});
afterEach(() => db.close());

interface Version {
	rev: number;
	type?: "upsert" | "delete";
	payload: Record<string, unknown> | string;
}

function sent({ rev, type = "upsert", payload }: Version) {
	const own = { scope_id: SPACE, origin_device_id: PEER };
	return {
		entity_id: KEY,
		op_type: type,
		payload_json: typeof payload === "string" ? payload : JSON.stringify({ ...own, ...payload }),
		clock_rev: rev,
		clock_updated_at: at(rev),
		clock_device_id: PEER,
	};
}

function asChange(version: Version): void {
	const ids = { op_id: `op-${version.rev}`, entity_type: "memory_item", device_id: PEER };
	const op = { ...sent(version), ...ids, created_at: at(version.rev), scope_id: SPACE };
	const sender = pairedSender(db, PEER);
	applyReplicationOps(db, [op], "local", undefined, sender);
}

function asSnapshot(version: Version): void {
	const reset = {
		reset_required: true as const,
		reason: "initial_bootstrap" as const,
		generation: 1,
		snapshot_id: `snapshot-${version.rev}`,
		baseline_cursor: null,
		retained_floor_cursor: null,
		scope_id: SPACE,
	};
	const sender = pairedSnapshotSender(db, "local", PEER);
	mergeBootstrapSnapshot(db, PEER, [sent(version)], reset, undefined, sender);
}

const copy = () => db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
const reasons = () => db.prepare("SELECT reason FROM unapplied_changes").pluck().all();

/** The copy that an update finds. */
function storeCopy(): Record<string, unknown> {
	asChange({ rev: 2, payload: { ...TEXT, project: "garden" } });
	return copy();
}

describe.each([
	["a change", asChange],
	["a snapshot", asSnapshot],
])("a version that arrives in %s", (_, arrive) => {
	it.each(["title", "body_text"])("isn't stored without a %s, but listed", (field) => {
		const before = storeCopy();

		arrive({ rev: 3, payload: { ...TEXT, narrative: "New", [field]: null } });

		expect(copy()).toEqual(before);
		expect(reasons()).toEqual(["without_text"]);
	});

	it("is listed when its content can't be read", () => {
		const before = storeCopy();

		arrive({ rev: 3, payload: "{" });

		expect(copy()).toEqual(before);
		expect(reasons()).toEqual(["unreadable"]);
	});
});
