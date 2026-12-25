/*
 * What each gate on a whole Space exchange answers for the same access state.
 *
 * A Space's memories move only after a gate allows the Space: when a peer asks for it,
 * when this device lists it for a peer, when a sync pass pulls or pushes it, when relay
 * carries it, and when a transitioned group's transfer window is checked. These tests
 * pin today's answers side by side, disagreements included, so moving the gates onto one
 * shared decision shows every answer that would change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedManagedScopes } from "./coordinator-runtime.js";
import type { Database } from "./db.js";
import {
	afterConfirmation,
	arrangeGateState,
	GATE_AUTHORITY,
	GATE_CONFIRMED_AT,
	GATE_KEY,
	GATE_LOCAL,
	GATE_PEER,
	GATE_SPACE,
	GATE_STATE_NAMES,
	type GateStateName,
	gateStore,
	gateStoreIn,
	insertGateMemory,
	storeGateKey,
} from "./delivery-gate-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import * as syncAuth from "./sync-auth.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import * as identity from "./sync-identity.js";
import { syncOnce } from "./sync-pass.js";
import { recordReplicationOp } from "./sync-replication.js";
import {
	listAuthorizedScopesForPeer,
	parseSyncScopeRequest,
	type SyncScopeRefusalReason,
} from "./sync-scope-protocol.js";
import { transitionedTransferAllowed } from "./transitioned-transfer-window.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MONTH = 30 * 24 * HOUR;
const BASELINE = "2026-01-01T00:00:00Z|baseline";
const BOUNDARY = {
	generation: 1,
	snapshot_id: "gate-snapshot",
	baseline_cursor: BASELINE,
	retained_floor_cursor: null,
};

let monotonic = 0;

/** Moves the wall clock and this process's monotonic clock to an age after the confirmation. */
function setAge(ms: number): void {
	vi.setSystemTime(afterConfirmation(ms));
	monotonic = ms;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.spyOn(performance, "now").mockImplementation(() => monotonic);
	vi.spyOn(identity, "ensureDeviceIdentity").mockReturnValue([GATE_LOCAL, "ed25519 fixture"]);
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	setAge(0);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** The key each side of the exchange presents, when only `deviceId` is in the state. */
interface PresentedKeys {
	local: string;
	peer: string;
}

const PROVEN_KEYS: PresentedKeys = { local: GATE_KEY, peer: GATE_KEY };

async function exchangeIn(name: GateStateName, deviceId: string, { transitioned = false } = {}) {
	const { db, key } = await gateStoreIn(name, deviceId, { transitioned });
	storeGateKey(db, deviceId, key);
	const keys = { ...PROVEN_KEYS, [deviceId === GATE_LOCAL ? "local" : "peer"]: key };
	return { db, keys };
}

const exchangeContext = (keys: PresentedKeys) => ({
	localDeviceId: GATE_LOCAL,
	localSigningPublicKey: keys.local,
	peerDeviceId: GATE_PEER,
	authenticatedPeerSigningKey: keys.peer,
});

/** The answer to a peer that asks for the Space by name. */
function requested(db: Database, keys: PresentedKeys): "allowed" | SyncScopeRefusalReason {
	const request = parseSyncScopeRequest(GATE_SPACE, true, {
		db,
		...exchangeContext(keys),
	});
	return request.ok ? "allowed" : request.reason;
}

/** Whether this device lists the Space among those the peer may sync. */
const advertised = (db: Database, keys: PresentedKeys) =>
	listAuthorizedScopesForPeer(db, exchangeContext(keys)).length > 0;

/** Whether relay may carry the Space: it may, only its freshness is missing, or it may not. */
function relayed(db: Database, keys: PresentedKeys): "allowed" | "not fresh" | "refused" {
	const { scopes, indeterminate } = sharedManagedScopes(db, {
		localDeviceId: GATE_LOCAL,
		peerDeviceId: GATE_PEER,
		coordinatorId: GATE_AUTHORITY.coordinatorId,
		peerGroupIds: null,
		peerPublicKey: keys.peer,
		kinds: ["team"],
	});
	if (scopes.length > 0) return "allowed";
	return indeterminate ? "not fresh" : "refused";
}

const windowAllows = (db: Database, keys: PresentedKeys) =>
	transitionedTransferAllowed(db, GATE_SPACE, {
		deviceId: GATE_PEER,
		expectedPublicKey: keys.peer,
	});

/** A peer that lists the Space and accepts everything, whatever this device decides. */
function agreeablePeer(db: Database, pushed: string[]): RequestJsonExecutor {
	const fingerprint = db.prepare("SELECT pinned_fingerprint FROM sync_peers").pluck().get();
	return async (method, url, options) => {
		const { pathname, searchParams } = new URL(url);
		const scope_id = searchParams.get("scope_id");
		if (pathname === "/v1/status") {
			const scope = {
				scope_id: GATE_SPACE,
				label: "Gate Space",
				authority_type: "coordinator",
				membership_epoch: 3,
				sync_reset: { ...BOUNDARY, scope_id: GATE_SPACE },
			};
			const sync_reset = { ...BOUNDARY, scope_id: null };
			const capability = { protocol_version: "2", sync_capability: "scoped" };
			return [200, { fingerprint, ...capability, sync_reset, authorized_scopes: [scope] }];
		}
		if (method === "POST") {
			const body = JSON.parse(String(options?.bodyBytes ?? "{}")) as { ops?: unknown[] };
			pushed.push(...(body.ops ?? []).map(() => GATE_SPACE));
			return [200, { applied: 0, skipped: 0, errors: [] }];
		}
		const page = { ...BOUNDARY, scope_id, reset_required: false, skipped: 0 };
		if (pathname === "/v1/snapshot")
			return [200, { ...page, items: [], has_more: false, next_page_token: null }];
		return [200, { ...page, ops: [], next_cursor: null }];
	};
}

async function runPass(db: Database, pushed: string[]) {
	db.prepare(
		`INSERT INTO replication_cursors_v2(peer_device_id, scope_id, last_applied_cursor,
			last_acked_cursor, updated_at) VALUES (?, 'local-default', ?, ?, ?)`,
	).run(GATE_PEER, BASELINE, BASELINE, GATE_CONFIRMED_AT);
	return syncOnce(db, GATE_PEER, ["http://gate.example.test:47337"], {
		requestExecutor: agreeablePeer(db, pushed),
		scanner: new SecretScanner(),
	});
}

/** What a pass does about a Space its peer lists, with nothing of its own to send. */
async function pulled(db: Database): Promise<string> {
	const result = await runPass(db, []);
	const space = result.perScopeResults?.find((scope) => scope.scope_id === GATE_SPACE);
	if (space) return space.error ?? "allowed";
	return result.ok ? "skipped" : (result.error ?? "failed");
}

/** What a pass does with one of this device's own memories in the Space. */
async function pushed(db: Database): Promise<string> {
	const memoryId = insertGateMemory(db);
	recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: GATE_LOCAL });
	const sent: string[] = [];
	const result = await runPass(db, sent);
	if (sent.length > 0) return "allowed";
	const ended = /(peer|this device's) access ended during push/.exec(result.error ?? "");
	return ended ? "ends the pass" : "left out";
}

interface ExchangeAnswers {
	requested: "allowed" | SyncScopeRefusalReason;
	advertised: boolean;
	relayed: "allowed" | "not fresh" | "refused";
	pulled: string;
	pushed: string;
}

const refused = (reason: SyncScopeRefusalReason): ExchangeAnswers => ({
	requested: reason,
	advertised: false,
	relayed: "refused",
	pulled: `reset_required:${reason}`,
	pushed: "left out",
});
const ALLOWED: ExchangeAnswers = {
	requested: "allowed",
	advertised: true,
	relayed: "allowed",
	pulled: "allowed",
	pushed: "allowed",
};
/** The filter picks the memory by its row, and the check before sending ends the whole pass. */
const UNPROVEN: ExchangeAnswers = { ...refused("missing_scope"), pushed: "ends the pass" };

const EXCHANGE_ANSWERS: Record<GateStateName, ExchangeAnswers> = {
	"a current, proven member": ALLOWED,
	"a member whose proof is missing": UNPROVEN,
	"a member whose cached membership changed since the proof": UNPROVEN,
	"a member signing with a key the proof does not name": UNPROVEN,
	"a member with no key": UNPROVEN,
	"a member whose last refresh failed": { ...ALLOWED, relayed: "not fresh" },
	"a device with no membership": refused("missing_scope"),
	"a revoked member": refused("scope_inactive"),
	"a member at an older epoch than the Space": refused("stale_epoch"),
	"a member of an archived Space": refused("scope_inactive"),
	"a member of a Space this device has no record of": refused("missing_scope"),
	"a member this device's sharing rules refuse": refused("missing_scope"),
	"a member of a Space no coordinator manages (manual)": refused("missing_scope"),
	"a member of a Space no coordinator manages (invite)": refused("missing_scope"),
	"a member of a Space kept on this device only": refused("missing_scope"),
	"a member of a Space with an authority this version does not know": {
		...ALLOWED,
		relayed: "refused",
	},
	// Relay picks a path between two devices. The gates behind it still refuse the Space.
	"a member of a Space this device left locally": {
		...refused("missing_scope"),
		relayed: "allowed",
		pulled: "skipped",
	},
};

/*
 * Before a pull, the pass checks this device's own membership row and not its proof, so a
 * device that cannot prove its own membership still asks. The serving peer decides then.
 */
const PULLED_WITHOUT_OWN_PROOF: ReadonlySet<GateStateName> = new Set<GateStateName>([
	"a member whose proof is missing",
	"a member whose cached membership changed since the proof",
	"a member signing with a key the proof does not name",
	"a member with no key",
]);

function expectedAnswers(state: GateStateName, deviceId: string): ExchangeAnswers {
	const answers = EXCHANGE_ANSWERS[state];
	if (deviceId === GATE_LOCAL)
		return PULLED_WITHOUT_OWN_PROOF.has(state) ? { ...answers, pulled: "allowed" } : answers;
	// A pairing with no pinned key or fingerprint starts no exchange at all.
	if (state === "a member with no key")
		return { ...answers, pulled: "peer not pinned", pushed: "left out" };
	return answers;
}

describe.each([
	["the paired device", GATE_PEER],
	["this device", GATE_LOCAL],
])("exchanging a Space when %s is", (_label, deviceId) => {
	it.each(GATE_STATE_NAMES)("%s", async (state) => {
		const { db, keys } = await exchangeIn(state, deviceId);
		const pulling = await exchangeIn(state, deviceId);
		const answers: ExchangeAnswers = {
			requested: requested(db, keys),
			advertised: advertised(db, keys),
			relayed: relayed(db, keys),
			pulled: await pulled(pulling.db),
			pushed: await pushed(db),
		};

		expect(answers).toEqual(expectedAnswers(state, deviceId));
		db.close();
		pulling.db.close();
	});
});

describe("the age of the last confirmation", () => {
	it.each([
		["at once", 0, "allowed"],
		["a minute later", MINUTE, "allowed"],
		["just over a minute later", MINUTE + 1, "not fresh"],
		["a month later", MONTH, "not fresh"],
	] as const)("ends relay and leaves direct sync allowed %s", async (_label, ageMs, relay) => {
		const db = await gateStore();
		const pulling = await gateStore();
		setAge(ageMs);

		expect({
			requested: requested(db, PROVEN_KEYS),
			advertised: advertised(db, PROVEN_KEYS),
			relayed: relayed(db, PROVEN_KEYS),
			pulled: await pulled(pulling),
			pushed: await pushed(db),
		}).toEqual({ ...ALLOWED, relayed: relay });
		db.close();
		pulling.close();
	});

	it.each([
		["within the hour", HOUR - 1, ALLOWED],
		[
			"after an hour",
			HOUR,
			{
				requested: "transfer_paused",
				advertised: false,
				relayed: "not fresh",
				pulled: "transfer_paused",
				pushed: "left out",
			},
		],
	] as const)(
		"decides every transfer of a transitioned group %s",
		async (_label, ageMs, answers) => {
			const db = await gateStore({ transitioned: true });
			const pulling = await gateStore({ transitioned: true });
			setAge(ageMs);

			expect({
				requested: requested(db, PROVEN_KEYS),
				advertised: advertised(db, PROVEN_KEYS),
				relayed: relayed(db, PROVEN_KEYS),
				pulled: await pulled(pulling),
				pushed: await pushed(db),
			}).toEqual(answers);
			db.close();
			pulling.close();
		},
	);
});

/*
 * An open window asks for both devices' proven membership again. Where it does not apply it
 * always answers yes, because the other gates refuse the Space themselves.
 */
const WINDOW_REFUSES: ReadonlySet<GateStateName> = new Set<GateStateName>([
	"a member whose proof is missing",
	"a member whose cached membership changed since the proof",
	"a member signing with a key the proof does not name",
	"a member with no key",
	"a device with no membership",
	"a revoked member",
	"a member at an older epoch than the Space",
	"a member of an archived Space",
	"a member this device's sharing rules refuse",
]);

describe.each([
	["the paired device", GATE_PEER],
	["this device", GATE_LOCAL],
])("a transitioned group's open transfer window when %s is", (_label, deviceId) => {
	it.each(GATE_STATE_NAMES)("%s", async (state) => {
		const { db, keys } = await exchangeIn(state, deviceId, { transitioned: true });
		const untransitioned = await exchangeIn(state, deviceId);

		expect(windowAllows(db, keys)).toBe(!WINDOW_REFUSES.has(state));
		expect(windowAllows(untransitioned.db, untransitioned.keys)).toBe(true);
		db.close();
		untransitioned.db.close();
	});
});

/** A Space with two problems at once. A gate that overlooks one of them must still see the other. */
describe("the paired device with two problems at once", () => {
	const LEFT = "a member of a Space this device left locally";
	const UNKNOWN_AUTHORITY = "a member of a Space with an authority this version does not know";
	const REVOKED = "a revoked member";

	it.each<[GateStateName, GateStateName, Partial<ExchangeAnswers>]>([
		[UNKNOWN_AUTHORITY, REVOKED, refused("scope_inactive")],
		[UNKNOWN_AUTHORITY, "a member at an older epoch than the Space", refused("stale_epoch")],
		[UNKNOWN_AUTHORITY, "a member this device's sharing rules refuse", refused("missing_scope")],
		[UNKNOWN_AUTHORITY, LEFT, { requested: "missing_scope", advertised: false }],
		[LEFT, REVOKED, { ...refused("missing_scope"), pulled: "skipped" }],
		[LEFT, "a member whose proof is missing", { advertised: false, relayed: "refused" }],
	])("%s, and %s", async (first, second, answers) => {
		const { db, keys } = await exchangeIn(first, GATE_PEER);
		const pulling = await exchangeIn(first, GATE_PEER);
		for (const store of [db, pulling.db]) arrangeGateState(store, second, GATE_PEER);

		expect({
			requested: requested(db, keys),
			advertised: advertised(db, keys),
			relayed: relayed(db, keys),
			pulled: await pulled(pulling.db),
			pushed: await pushed(db),
		}).toMatchObject(answers);
		db.close();
		pulling.db.close();
	});

	// The pull names the Space's own problem, and the request names the device's.
	it("a Space this device has no record of, and a revoked membership of its own", async () => {
		const { db, keys } = await exchangeIn(REVOKED, GATE_LOCAL);
		arrangeGateState(db, "a member of a Space this device has no record of", GATE_LOCAL);

		expect(requested(db, keys)).toBe("scope_inactive");
		expect(await pulled(db)).toBe("reset_required:missing_scope");
		db.close();
	});

	it("a transitioned group's closed window, and a Space this device left locally", async () => {
		const { db, keys } = await exchangeIn(LEFT, GATE_PEER, { transitioned: true });
		expect(relayed(db, keys)).toBe("allowed");
		setAge(HOUR);

		expect(relayed(db, keys)).toBe("not fresh");
		db.close();
	});
});

/** Runs `change` just before the first query that `matches`, as another process could. */
function changeBefore(db: Database, matches: (sql: string) => boolean, change: () => void): void {
	const prepare = db.prepare.bind(db);
	let changed = false;
	vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		if (!changed && matches(sql)) {
			changed = true;
			change();
		}
		return prepare(sql);
	});
}

describe("a Space that another process changes while a gate decides", () => {
	it("is not relayed for a coordinator it moved away from", async () => {
		const db = await gateStore();
		const recordUnder = (coordinatorId: string) => {
			db.prepare("UPDATE replication_scopes SET coordinator_id = ?").run(coordinatorId);
			db.prepare("UPDATE scope_memberships SET coordinator_id = ?").run(coordinatorId);
		};
		recordUnder("earlier-coordinator");
		changeBefore(
			db,
			(sql) => sql.includes("FROM scope_memberships sm"),
			() => recordUnder(GATE_AUTHORITY.coordinatorId),
		);

		const { scopes } = sharedManagedScopes(db, {
			localDeviceId: GATE_LOCAL,
			peerDeviceId: GATE_PEER,
			coordinatorId: "earlier-coordinator",
			peerGroupIds: null,
			peerPublicKey: GATE_KEY,
			kinds: ["team"],
		});

		expect(scopes).toEqual([]);
		db.close();
	});

	it("is listed for a peer as it was when the peer's access was checked", async () => {
		const db = await gateStore();
		changeBefore(
			db,
			(sql) => /^SELECT scope_id, label, kind/.test(sql),
			() => {
				db.prepare("UPDATE scope_memberships SET status = 'revoked'").run();
				db.prepare("UPDATE replication_scopes SET label = 'Renamed'").run();
			},
		);

		const listed = listAuthorizedScopesForPeer(db, exchangeContext(PROVEN_KEYS));

		expect(listed.map((space) => space.label)).toEqual(["Gate Space"]);
		db.close();
	});
});

it("refuses a request for the default Space whoever its record says manages it", async () => {
	const { db, keys } = await exchangeIn(
		"a member of a Space with an authority this version does not know",
		GATE_PEER,
	);
	db.prepare("DELETE FROM replication_scopes WHERE scope_id = 'local-default'").run();
	db.prepare("UPDATE replication_scopes SET scope_id = 'local-default'").run();
	db.prepare("UPDATE scope_memberships SET scope_id = 'local-default'").run();
	const request = () =>
		parseSyncScopeRequest("local-default", true, {
			db,
			...exchangeContext(keys),
		});

	for (const authority of ["future", "coordinator", "local"]) {
		db.prepare("UPDATE replication_scopes SET authority_type = ?").run(authority);
		expect(request()).toEqual({ ok: false, reason: "missing_scope" });
	}
	db.close();
});
