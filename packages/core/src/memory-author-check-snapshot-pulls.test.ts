import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDeviceQuestion, listDeviceQuestions } from "./device-questions.js";
import { LEGACY_SOURCE_GENERATION_PARAM } from "./legacy-source-generation-wire.js";
import {
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	recordUnmovedSource,
	refusals,
	SELF,
	SPACE,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce, syncScopedPeerPull } from "./sync-pass.js";
import {
	getReplicationCursor,
	setReplicationCursor,
	setSyncResetState,
} from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/* Each way into a snapshot hands over the sender that its exchange started with. */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

const TOMS = idFrom(TOM);
const MIAS = idFrom(MIA, 9);
const BASELINE = `${START}|baseline`;
const BOUNDARY = {
	generation: 1,
	snapshot_id: "snapshot-1",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};

let db: Db;

beforeEach(async () => {
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([SELF, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	db = await openCheckedStore();
	setSyncResetState(db, BOUNDARY, SPACE);
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

function snapshotItem(entityId: string, origin: string): SyncMemorySnapshotItem {
	return {
		entity_id: entityId,
		op_type: "upsert",
		payload_json: JSON.stringify(text(origin)),
		clock_rev: 5,
		clock_updated_at: "2026-12-05T00:00:00.000Z",
		clock_device_id: origin,
	};
}

/** One memory Mia created, and one of Tom's that she passes on. */
const BOTH = [snapshotItem(TOMS, TOM), snapshotItem(MIAS, MIA)];

/** Mia's device. `named` is the Space its own reset names, `listed` the Space it lists. */
function mia({
	items,
	listed,
	named = null,
}: {
	items: SyncMemorySnapshotItem[];
	listed: boolean;
	named?: string | null;
}): RequestJsonExecutor {
	const space = {
		scope_id: SPACE,
		label: SPACE,
		authority_type: "coordinator",
		membership_epoch: 1,
		sync_reset: { ...BOUNDARY, scope_id: SPACE },
	};
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		if (pathname === "/v1/status")
			return [
				200,
				{
					fingerprint: FINGERPRINT,
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...BOUNDARY, scope_id: named },
					authorized_scopes: listed ? [space] : [],
				},
			];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		const scopeId = searchParams.get("scope_id");
		const reply = {
			...BOUNDARY,
			scope_id: scopeId,
			[LEGACY_SOURCE_GENERATION_PARAM]: 0,
			skipped: 0,
		};
		if (pathname === "/v1/snapshot")
			return [200, { ...reply, items, has_more: false, next_page_token: null }];
		return [200, { ...reply, reset_required: false, ops: [], next_cursor: null }];
	};
}

const sync = (executor: RequestJsonExecutor) =>
	syncOnce(db, MIA, ["http://mia.example.test:47337"], {
		requestExecutor: executor,
		scanner: new SecretScanner(),
	});

/** The default stream has been read, so only the listed Space takes a snapshot. */
function readDefaultStream() {
	for (const scopeId of [undefined])
		setReplicationCursor(db, MIA, { lastApplied: BASELINE, lastAcked: BASELINE }, scopeId);
}

const titles = () =>
	db.prepare("SELECT import_key AS id, title FROM memory_items ORDER BY import_key").all();

const onlyMias = { id: MIAS, title: "New title" };
const refusedToms = { peer: MIA, id: TOMS, reason: "not_from_creator", times: 1 };

describe("a snapshot in a sync pass", () => {
	it("is checked on the first pull of a Space", async () => {
		readDefaultStream();

		expect(await sync(mia({ items: BOTH, listed: true }))).toMatchObject({ ok: true });

		expect(titles()).toEqual([onlyMias]);
		expect(refusals(db)).toEqual([refusedToms]);
	});

	it("is checked when it's merged into a Space that holds memories", async () => {
		readDefaultStream();
		hold(db, TOMS);

		expect(await sync(mia({ items: BOTH, listed: true }))).toMatchObject({ ok: true });

		expect(titles()).toEqual(
			[{ id: TOMS, title: "Held title" }, onlyMias].sort((a, b) => a.id.localeCompare(b.id)),
		);
		expect(refusals(db)).toEqual([refusedToms]);
	});

	it("is checked on the first pull of a selected source", async () => {
		recordUnmovedSource(db);

		const result = await syncScopedPeerPull(db, {
			peerDeviceId: MIA,
			deviceId: SELF,
			baseUrl: "http://mia.example.test:47337",
			scope: {
				scope_id: SPACE,
				label: SPACE,
				authority_type: "coordinator",
				membership_epoch: 1,
				sync_reset: { ...BOUNDARY, scope_id: SPACE },
			},
			requestExecutor: mia({ items: BOTH, listed: true }),
			scanner: new SecretScanner(),
			limit: 200,
			pinnedFingerprint: FINGERPRINT,
			pairingInstanceId: pairingOf(db, MIA),
			legacySourceOpsScopeIds: new Set([SPACE]),
			legacySourceSnapshotScopeIds: new Set([SPACE]),
		});

		expect(result).toMatchObject({ ok: true, bootstrapped: true });
		expect(titles()).toEqual([onlyMias]);
		expect(refusals(db)).toEqual([refusedToms]);
	});

	it("is checked when the first contact names a Space", async () => {
		expect(await sync(mia({ items: BOTH, listed: false, named: SPACE }))).toMatchObject({
			ok: true,
		});

		expect(titles()).toEqual([onlyMias]);
		expect(refusals(db)).toEqual([refusedToms]);
	});

	it("doesn't count as read when her key is approved during a first contact that names a Space", async () => {
		db.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source,
			accepted_at) VALUES (?, 'other', 'other', 'paired', '2026-01-01')`).run(MIA);
		const device = mia({ items: BOTH, listed: false, named: SPACE });
		await sync(async (method, url, ...rest) => {
			if (url.includes("/v1/snapshot")) {
				const [question] = listDeviceQuestions(db, "ada");
				expect(answerDeviceQuestion(db, question?.revision ?? "", "ada")).toBe(true);
			}
			return device(method, url, ...rest);
		});
		expect(getReplicationCursor(db, MIA, SPACE)).toEqual([null, null]);
	});

	it("is applied when the first contact names no Space and holds nothing", async () => {
		expect(await sync(mia({ items: [], listed: false }))).toMatchObject({ ok: true });
	});
});
