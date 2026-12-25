/*
 * What each read of cached Space membership answers for the same access state.
 *
 * Several reads decide whether a device belongs to a Space, and they do not all
 * agree. These tests pin today's answers side by side, so replacing the reads with
 * one shared decision shows every answer that would change. A pinned disagreement
 * is a record of current behavior and does not endorse it.
 */
import { describe, expect, it } from "vitest";
import type { Database } from "./db.js";
import {
	afterConfirmation,
	GATE_AUTHORITY,
	GATE_CONFIRMED_AT,
	GATE_KEY,
	GATE_LOCAL,
	GATE_PEER,
	GATE_PEER_FINGERPRINT,
	GATE_SPACE,
	GATE_STATE_NAMES,
	type GateStateName,
	gateStore,
	gateStoreIn,
	unprovenKey,
} from "./delivery-gate-test-fixtures.js";
import { ownMemoryCoordinatorSpaces } from "./project-space-refile.js";
import type { ProjectSpaceRules } from "./project-space-send.js";
import {
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
	getPeerCachedScopeAuthorization,
	listCachedScopesForDevice,
	type ScopeMembershipAuthorizationState,
} from "./scope-membership-cache-read.js";
import { resolveVisibleScopeIds } from "./scope-visibility.js";
import { spaceAccessChange } from "./space-access-change.js";

interface MembershipAnswers {
	/** The membership row alone. Cleanup, removal and diagnostics ask this. */
	row: ScopeMembershipAuthorizationState;
	/** The row, in a Space that can be shared at all. The per-memory filters ask this. */
	rowForPeers: ScopeMembershipAuthorizationState;
	/** The row and the coordinator's proof for the device's key. The routes and passes ask this. */
	proven: ScopeMembershipAuthorizationState;
	/** Whether the Space is on the device's cached list of Spaces. */
	listed: boolean;
}

const denied = (state: ScopeMembershipAuthorizationState): MembershipAnswers => ({
	row: state,
	rowForPeers: state,
	proven: state,
	listed: false,
});
const ALLOWED: MembershipAnswers = {
	row: "authorized",
	rowForPeers: "authorized",
	proven: "authorized",
	listed: true,
};
/** Only the read that asks for the coordinator's proof denies. */
const UNPROVEN: MembershipAnswers = { ...ALLOWED, proven: "not_authorized" };
/** The row still authorizes on its own in a Space that can never be shared. */
const UNSHAREABLE: MembershipAnswers = { ...UNPROVEN, rowForPeers: "not_authorized" };

const MEMBERSHIP_ANSWERS: Record<GateStateName, MembershipAnswers> = {
	"a current, proven member": ALLOWED,
	"a member whose proof is missing": UNPROVEN,
	"a member whose cached membership changed since the proof": UNPROVEN,
	"a member signing with a key the proof does not name": UNPROVEN,
	"a member with no key": UNPROVEN,
	"a member whose last refresh failed": ALLOWED,
	"a device with no membership": denied("not_authorized"),
	"a revoked member": denied("revoked"),
	"a member at an older epoch than the Space": denied("stale_epoch"),
	"a member of an archived Space": denied("scope_inactive"),
	"a member of a Space this device has no record of": denied("scope_unknown"),
	"a member this device's sharing rules refuse": denied("policy_denied"),
	"a member of a Space no coordinator manages (manual)": UNSHAREABLE,
	"a member of a Space no coordinator manages (invite)": UNSHAREABLE,
	// Callers exclude these authorities and local withdrawals themselves.
	"a member of a Space kept on this device only": ALLOWED,
	"a member of a Space with an authority this version does not know": ALLOWED,
	"a member of a Space this device left locally": ALLOWED,
};

function membershipAnswers(db: Database, deviceId: string, key: string): MembershipAnswers {
	const lookup = { deviceId, scopeId: GATE_SPACE };
	return {
		row: getCachedScopeAuthorization(db, lookup).state,
		rowForPeers: getPeerCachedScopeAuthorization(db, lookup).state,
		proven: getEffectiveCachedScopeAuthorization(db, { ...lookup, expectedPublicKey: key }).state,
		listed: listCachedScopesForDevice(db, deviceId).memberships.length > 0,
	};
}

describe.each([
	["the paired device", GATE_PEER],
	["this device", GATE_LOCAL],
])("cached membership of %s", (_label, deviceId) => {
	it.each(GATE_STATE_NAMES)("for %s", async (state) => {
		const { db, key } = await gateStoreIn(state, deviceId);

		expect(membershipAnswers(db, deviceId, key)).toEqual(MEMBERSHIP_ANSWERS[state]);
		db.close();
	});
});

describe("the key a proof is checked against", () => {
	const proven = (db: Database, key: object) =>
		getEffectiveCachedScopeAuthorization(db, { deviceId: GATE_PEER, scopeId: GATE_SPACE, ...key })
			.authorized;

	it("is checked by public key or by pinned fingerprint", async () => {
		const db = await gateStore();

		expect(proven(db, { expectedPublicKey: GATE_KEY })).toBe(true);
		expect(proven(db, { expectedFingerprint: GATE_PEER_FINGERPRINT })).toBe(true);
		expect(proven(db, { expectedPublicKey: unprovenKey() })).toBe(false);
		expect(proven(db, { expectedFingerprint: "another-fingerprint" })).toBe(false);
		db.close();
	});

	it("is not checked for a caller that names no key", async () => {
		const db = await gateStore();

		expect(proven(db, {})).toBe(true);
		db.close();
	});
});

describe("the age of a confirmed membership", () => {
	const MINUTE = 60_000;
	const DAY = 24 * 60 * MINUTE;
	const at = (db: Database, ageMs: number) => {
		const lookup = { deviceId: GATE_PEER, scopeId: GATE_SPACE, now: afterConfirmation(ageMs) };
		const proven = getEffectiveCachedScopeAuthorization(db, lookup);
		return { authorized: proven.authorized, freshness: proven.freshness };
	};

	it.each([
		["at the confirmation", 0, "fresh"],
		["a minute later", MINUTE, "fresh"],
		["just over a minute later", MINUTE + 1, "stale"],
		["a month later", 30 * DAY, "stale"],
	])("is reported and does not change the answer %s", async (_label, ageMs, freshness) => {
		const db = await gateStore();

		expect(at(db, ageMs)).toEqual({ authorized: true, freshness });
		db.close();
	});

	it("is stale after a failed refresh, however recent the last success", async () => {
		const { db } = await gateStoreIn("a member whose last refresh failed");

		expect(at(db, 0)).toEqual({ authorized: true, freshness: "stale" });
		db.close();
	});

	it("is unknown when no refresh was ever recorded", async () => {
		const db = await gateStore();
		db.prepare("DELETE FROM scope_membership_cache_state").run();

		expect(at(db, 0)).toEqual({ authorized: true, freshness: "unknown" });
		db.close();
	});

	it("is unknown and unauthorized under another coordinator group", async () => {
		const db = await gateStore();
		const other = getEffectiveCachedScopeAuthorization(db, {
			deviceId: GATE_PEER,
			scopeId: GATE_SPACE,
			authority: { ...GATE_AUTHORITY, groupId: "another-group" },
			now: afterConfirmation(0),
		});

		expect(other).toMatchObject({ state: "not_authorized", freshness: "unknown", scope: null });
		db.close();
	});
});

/*
 * What this device may read of its own store. Unlike the reads above it admits the
 * Spaces no coordinator manages, because reading them sends nothing.
 */
const READABLE_STATES: ReadonlySet<GateStateName> = new Set<GateStateName>([
	"a current, proven member",
	"a member whose last refresh failed",
	"a member of a Space no coordinator manages (manual)",
	"a member of a Space no coordinator manages (invite)",
	"a member of a Space kept on this device only",
	"a member of a Space this device left locally",
]);

describe("whether this device can read a Space's memories in its own store", () => {
	it.each(GATE_STATE_NAMES)("as %s", async (state) => {
		const { db, key } = await gateStoreIn(state, GATE_LOCAL);
		const visible = resolveVisibleScopeIds(db, GATE_LOCAL, { expectedPublicKey: key });

		expect(visible.includes(GATE_SPACE)).toBe(READABLE_STATES.has(state));
		db.close();
	});
});

/*
 * What a person is told before memories move. A device is "receiving" when sync
 * exchanges the Space with it now, and "pending" when only its proof is missing. The
 * key is the one pinned for the pairing, so a key presented in a request plays no part.
 */
const PREVIEWED_AS: Partial<Record<GateStateName, "receiving" | "pending">> = {
	"a current, proven member": "receiving",
	"a member whose proof is missing": "pending",
	"a member whose cached membership changed since the proof": "pending",
	"a member signing with a key the proof does not name": "receiving",
	"a member with no key": "receiving",
	"a member whose last refresh failed": "receiving",
	"a member of a Space with an authority this version does not know": "receiving",
	"a member of a Space this device left locally": "receiving",
};

function previewedAs(db: Database): "receiving" | "pending" | "none" {
	const change = (fromScopeId: string, toScopeId: string) =>
		spaceAccessChange(db, { fromScopeId, toScopeId, localDeviceId: GATE_LOCAL });
	const loses = change(GATE_SPACE, "local-default").losing_devices;
	if (loses.length > 0) return "receiving";
	return change("local-default", GATE_SPACE).gaining_devices.length > 0 ? "pending" : "none";
}

describe("how the access preview lists the paired device", () => {
	it.each(GATE_STATE_NAMES)("as %s", async (state) => {
		const { db } = await gateStoreIn(state, GATE_PEER);

		expect(previewedAs(db)).toBe(PREVIEWED_AS[state] ?? "none");
		db.close();
	});
});

/*
 * Whether this device's own memories wait in a Space for a change that names it.
 * The refile reads the membership row in a coordinator Space, and neither the proof
 * nor this device's sharing rules, so it can wait on a Space that sync refuses.
 */
const REFILE_WAITS_STATES: ReadonlySet<GateStateName> = new Set<GateStateName>([
	"a current, proven member",
	"a member whose proof is missing",
	"a member whose cached membership changed since the proof",
	"a member signing with a key the proof does not name",
	"a member with no key",
	"a member whose last refresh failed",
	"a member this device's sharing rules refuse",
	"a member of a Space this device left locally",
]);

const REFILE_RULES: ProjectSpaceRules = {
	confirmed: true,
	confirmedAt: GATE_CONFIRMED_AT,
	localDeviceId: GATE_LOCAL,
	recordFor: () => null,
	everRecorded: () => false,
};

function insertOwnMemory(db: Database): void {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project, tool_version) VALUES (?, 'garden', 'test')")
		.run(GATE_CONFIRMED_AT).lastInsertRowid;
	db.prepare(
		`INSERT INTO memory_items(session_id, kind, title, body_text, project, scope_id, visibility,
			origin_device_id, import_key, active, rev, created_at, updated_at)
		 VALUES (?, 'discovery', 'Note', 'Body', 'garden', ?, 'shared', ?, 'gate-own', 1, 1, ?, ?)`,
	).run(session, GATE_SPACE, GATE_LOCAL, GATE_CONFIRMED_AT, GATE_CONFIRMED_AT);
}

describe("whether this device's own memories wait in a Space for a change naming it", () => {
	it.each(GATE_STATE_NAMES)("as %s", async (state) => {
		const { db } = await gateStoreIn(state, GATE_LOCAL);
		insertOwnMemory(db);
		const waiting = ownMemoryCoordinatorSpaces(db, REFILE_RULES, "garden", null);

		expect(waiting).toEqual(REFILE_WAITS_STATES.has(state) ? [GATE_SPACE] : []);
		db.close();
	});
});
