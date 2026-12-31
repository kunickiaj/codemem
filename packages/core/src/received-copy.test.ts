import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { exportedSessionKey } from "./session-export-identity.js";
import { mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, setSyncResetState } from "./sync-replication.js";
import { ensureSyncTransferActivitySchema } from "./sync-transfer-activity.js";
import {
	initTestSchemaWithPeers,
	insertTestSession,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";

const PEER = "peer-1";
const SPACE = "acme-work";
const KEY = "key-1";
const at = (rev: number) => `2026-01-0${rev}T00:00:00.000Z`;
const TEXT = { title: "Title", body_text: "Body", visibility: "shared" };
const SECRET = `ghp_${"a1B2".repeat(9)}`;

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

function queuedVectors(work: "upsert" | "delete"): number[] {
	const jobs = db.prepare("SELECT metadata_json FROM maintenance_jobs").pluck().all() as string[];
	return jobs.flatMap((job) => JSON.parse(job)[`pending_${work}_memory_ids`] ?? []);
}

/** Both ways of arriving return the copies that get a new search vector. */
function asChange(version: Version): number[] {
	const ids = { op_id: `op-${version.rev}`, entity_type: "memory_item", device_id: PEER };
	const op = { ...sent(version), ...ids, created_at: at(version.rev), scope_id: SPACE };
	const sender = pairedSender(db, PEER);
	return applyReplicationOps(db, [op], "local", undefined, sender).vectorWork.upsertMemoryIds;
}

function asSnapshot(version: Version, ...later: Version[]): number[] {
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
	mergeBootstrapSnapshot(db, PEER, [version, ...later].map(sent), reset, undefined, sender);
	return queuedVectors("upsert");
}

const copy = () => db.prepare("SELECT * FROM memory_items").get() as Record<string, unknown>;
const reasons = () => db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
const refs = () =>
	db
		.prepare(`SELECT file_path AS ref FROM memory_file_refs
			UNION ALL SELECT concept FROM memory_concept_refs ORDER BY 1`)
		.pluck()
		.all();

/** The copy that an update finds. Its creation date and session are its own. */
function storeCopy(): Record<string, unknown> {
	const payload = {
		...TEXT,
		kind: "decision",
		project: "garden",
		tags_text: "seeds",
		confidence: 0.9,
		created_at: at(1),
		files_read: ["old.ts"],
	};
	asChange({ rev: 2, payload });
	db.prepare("UPDATE memory_items SET session_id = ?").run(insertTestSession(db));
	return copy();
}

describe.each([
	["a change", asChange],
	["a snapshot", asSnapshot],
])("a version that arrives in %s", (_, arrive) => {
	it("updates the stored copy, and keeps what it doesn't name", () => {
		const before = storeCopy();
		const lists = { files_read: ["new.ts"], files_modified: ["made.ts"], concepts: ["Sync"] };

		const payload = { ...TEXT, title: "Newer", created_at: at(3), ...lists };
		expect(arrive({ rev: 3, payload })).toEqual([before.id]);

		expect(copy()).toMatchObject({
			title: "Newer",
			rev: 3,
			updated_at: at(3),
			active: 1,
			kind: "decision",
			project: "garden",
			tags_text: "seeds",
			confidence: 0.9,
			id: before.id,
			session_id: before.session_id,
			created_at: at(1),
		});
		expect(refs()).toEqual(["made.ts", "new.ts", "sync"]);
	});

	it.each(["garden", null])("leaves a session of %j only for another Project's", (earlier) => {
		const { id, session_id } = storeCopy();
		db.prepare("UPDATE sessions SET project = ? WHERE id = ?").run(earlier, session_id);
		const session = db.prepare("SELECT * FROM sessions WHERE id = ?");
		const exportedKey = () =>
			exportedSessionKey(db, session.get(session_id) as Record<string, unknown>);
		const before = exportedKey();

		arrive({ rev: 3, payload: { ...TEXT, project: earlier } });
		expect(copy()).toMatchObject({ id, session_id });
		arrive({ rev: 4, payload: { ...TEXT, project: "orchard" } });

		expect(copy()).toMatchObject({ id, project: "orchard" });
		// A change leaves the copy in its session, so it is held back or sent on without the name.
		const project = arrive === asSnapshot ? "orchard" : earlier;
		expect(session.get(copy().session_id)).toMatchObject({ project });
		expect(exportedKey()).toBe(before);
	});

	it("brings back a copy that was removed from this device only", () => {
		const { id } = storeCopy();
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?").run(at(2));
		db.transaction(() => recordCopyRemovedHere(db, Number(id)))();

		arrive({ rev: 3, payload: TEXT });

		expect(copy()).toMatchObject({ id, active: 1, deleted_at: null });
		const removals = db.prepare(
			"SELECT op_id FROM replication_op_copies WHERE op_id LIKE 'removed-%'",
		);
		expect(removals.all()).toEqual([]);
	});

	it("gets tags from its content when it names none", () => {
		arrive({ rev: 3, payload: { ...TEXT, kind: "decision", concepts: ["Sync"] } });

		expect(copy()).toMatchObject({ tags_text: expect.stringContaining("sync") });
		expect(refs()).toEqual(["sync"]);
	});

	it.each(["title", "body_text"])("isn't stored without a %s, but listed", (field) => {
		const before = storeCopy();

		arrive({ rev: 3, payload: { ...TEXT, narrative: "New", [field]: null } });

		expect(copy()).toEqual(before);
		expect(reasons()).toEqual(["without_text"]);
	});

	it("keeps the mark of an imported copy", () => {
		storeCopy();
		db.exec(`UPDATE memory_items SET metadata_json = '{"source":"export"}'`);

		arrive({ rev: 3, payload: { ...TEXT, metadata_json: { note: "New" } } });

		expect(JSON.parse(String(copy().metadata_json))).toMatchObject({
			source: "export",
			note: "New",
		});
	});

	it("is listed when its content can't be read", () => {
		const before = storeCopy();

		arrive({ rev: 3, payload: "{" });

		expect(copy()).toEqual(before);
		expect(reasons()).toEqual(["unreadable"]);
	});

	it("has no secrets, in its text or its metadata", () => {
		const secrets = { ...TEXT, body_text: SECRET, metadata_json: { note: SECRET } };
		for (const rev of [2, 3]) {
			arrive({ rev, payload: secrets });
			expect(copy()).toMatchObject({ rev });
			expect(JSON.stringify(copy())).not.toContain(SECRET);
		}
	});

	it("deletes the copy at the time of the deletion, and an earlier such time stays", () => {
		storeCopy();
		for (const rev of [3, 4]) {
			arrive({ rev, type: "delete", payload: { visibility: "shared" } });
			expect(copy()).toMatchObject({ active: 0, rev, updated_at: at(rev), deleted_at: at(3) });
		}
	});

	it("doesn't store the text that a deletion brings", () => {
		const metadata_json = { note: "Hidden" };
		const texts = { title: "Hidden", body_text: "Hidden", narrative: "Hidden", facts: ["Hidden"] };
		const payload = { visibility: "shared", project: "garden", ...texts, metadata_json };

		arrive({ rev: 3, type: "delete", payload });

		const rows = ["memory_items", "replication_ops"].map((table) =>
			db.prepare(`SELECT * FROM ${table}`).all(),
		);
		expect(JSON.stringify(rows)).not.toContain("Hidden");
		// What decides who may still get the deletion stays.
		const [[item], [logged]] = rows as Array<Array<Record<string, unknown>>>;
		const kept = { scope_id: SPACE, project: "garden", visibility: "shared" };
		if (arrive === asSnapshot) expect(item).toMatchObject({ ...kept, active: 0 });
		else expect(JSON.parse(String(logged?.payload_json))).toMatchObject(kept);
	});
});

it.each([
	["upsert", "delete"],
	["delete", "upsert"],
] as const)(
	"has the vector work of the last item when a snapshot has its %s and %s",
	(...types) => {
		const { id } = storeCopy();
		const [first, last] = types.map((type, at) => ({ rev: 3 + at, type, payload: TEXT }));
		asSnapshot(first as Version, last as Version);

		expect({ upsert: queuedVectors("upsert"), delete: queuedVectors("delete") }).toEqual({
			upsert: types[1] === "upsert" ? [id] : [],
			delete: types[1] === "delete" ? [id] : [],
		});
	},
);
