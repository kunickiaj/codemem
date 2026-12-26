import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_SOURCE_GENERATION_PARAM } from "./legacy-source-generation-wire.js";
import {
	change,
	type Db,
	everything,
	evidenceFor,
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
import { insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/* Each pull hands over the sender it started with, and reads on past what it refuses. */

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
/** Fields of the sent changes that were read while no transaction was open. */
let readEarly: string[];
let duringPull: () => void;

beforeEach(async () => {
	readEarly = [];
	duringPull = () => {};
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([SELF, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	db = await openCheckedStore();
	setSyncResetState(db, BOUNDARY, SPACE);
	for (const scopeId of [undefined, SPACE])
		setReplicationCursor(db, MIA, { lastApplied: BASELINE, lastAcked: BASELINE }, scopeId);
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

const watched = (op: ReplicationOp) =>
	new Proxy(op, {
		get(target, field, receiver) {
			if (!db.inTransaction) readEarly.push(String(field));
			return Reflect.get(target, field, receiver);
		},
	});

/** Mia's device, which sends `ops` in the stream of the one Space or in the default stream. */
function mia(ops: ReplicationOp[], stream: string | null): RequestJsonExecutor {
	return async (method, url) => {
		const { pathname, searchParams } = new URL(url);
		const scopes = stream === null ? [] : [stream];
		if (pathname === "/v1/status")
			return [
				200,
				{
					fingerprint: FINGERPRINT,
					protocol_version: "2",
					sync_capability: "scoped",
					sync_reset: { ...BOUNDARY, scope_id: null },
					authorized_scopes: scopes.map((scopeId) => ({
						scope_id: scopeId,
						label: scopeId,
						authority_type: "coordinator",
						membership_epoch: 1,
						sync_reset: { ...BOUNDARY, scope_id: scopeId },
					})),
				},
			];
		if (method === "POST") return [200, { applied: 0, skipped: 0, errors: [] }];
		duringPull();
		const scopeId = searchParams.get("scope_id");
		const sent = scopeId === stream ? ops : [];
		const last = sent.at(-1);
		return [
			200,
			{
				...BOUNDARY,
				scope_id: scopeId,
				reset_required: false,
				skipped: 0,
				[LEGACY_SOURCE_GENERATION_PARAM]: 0,
				ops: sent.map(watched),
				next_cursor: last ? `${last.created_at}|${last.op_id}` : null,
			},
		];
	};
}

const syncWith = (stream: string | null) => (ops: ReplicationOp[]) =>
	syncOnce(db, MIA, ["http://mia.example.test:47337"], {
		requestExecutor: mia(ops, stream),
		scanner: new SecretScanner(),
	});

function pullSelected(ops: ReplicationOp[]) {
	recordUnmovedSource(db);
	return syncScopedPeerPull(db, {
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
		requestExecutor: mia(ops, SPACE),
		scanner: new SecretScanner(),
		limit: 200,
		pinnedFingerprint: FINGERPRINT,
		pairingInstanceId: pairingOf(db, MIA),
		legacySourceOpsScopeIds: new Set([SPACE]),
	});
}

describe.each([
	["the pull of a Space", syncWith(SPACE), SPACE],
	["the default pull", syncWith(null), undefined],
	["the pull of a selected source", pullSelected, SPACE],
])("%s", (_, pull, stream) => {
	const position = () => getReplicationCursor(db, MIA, stream)[0];

	it("refuses the change, applies what is behind it and moves its position", async () => {
		hold(db, TOMS);
		const refused = change(MIA, TOMS, { payload: text(TOM) });
		const next = change(MIA, MIAS, { payload: text(MIA) });
		expect(await pull([refused, next])).toMatchObject({ ok: true });
		expect(db.prepare("SELECT import_key, title FROM memory_items ORDER BY id").all()).toEqual([
			{ import_key: TOMS, title: "Held title" },
			{ import_key: MIAS, title: "New title" },
		]);
		expect(evidenceFor(db, MIAS)).toMatchObject({ kind: "creator", voucherDeviceId: MIA });
		expect(refusals(db)).toEqual([{ peer: MIA, id: TOMS, reason: "not_from_creator", times: 1 }]);
		expect(position()).toBe(`${next.created_at}|${next.op_id}`);
		// Only the check of the reply's form, which compares each required field with two values.
		expect(readEarly).not.toContain("payload_json");
		expect(readEarly.filter((field) => field === "entity_id")).toHaveLength(2 * 2);
	});

	it("moves its position when every change was refused", async () => {
		const refused = change(MIA, TOMS, { payload: text(TOM) });
		expect(await pull([refused])).toMatchObject({ ok: true });
		expect(db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
		expect(position()).toBe(`${refused.created_at}|${refused.op_id}`);
	});

	it("applies nothing and keeps its position when the pairing changed meanwhile", async () => {
		const before = everything(db).memory_items;
		duringPull = () => {
			db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(MIA);
			insertTestPeer(db, MIA);
		};
		await pull([change(MIA, MIAS, { payload: text(MIA) })]).catch(() => undefined);
		expect(everything(db).memory_items).toEqual(before);
		expect(refusals(db)).toEqual([]);
		expect(position() ?? BASELINE).toBe(BASELINE);
	});
});
