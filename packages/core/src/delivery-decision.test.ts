import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "./db.js";
import {
	type DeliveryDecision,
	type DeliveryQuestion,
	deliveryDecision,
} from "./delivery-decision.js";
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
	storeGateKey,
} from "./delivery-gate-test-fixtures.js";
import { type ProjectSpaceRules, readProjectSpaceRules } from "./project-space-send.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { authorityId } from "./scope-membership-cache.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";

const MONTH = 30 * 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const COORDINATOR = "https://coordinator.example.test";
const GROUP = GATE_AUTHORITY.groupId;
const OTHER_SPACE = "gate-other-space";

const EVIDENCE = {
	space: expect.objectContaining({ scope_id: GATE_SPACE, label: "Gate Space" }),
	membershipEpoch: 3,
	recordRevision: null,
	confirmedAt: GATE_CONFIRMED_AT,
};

let monotonic = 0;
function setAge(ms: number): void {
	vi.setSystemTime(afterConfirmation(ms));
	monotonic = ms;
}
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.spyOn(performance, "now").mockImplementation(() => monotonic);
	setAge(0);
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Asks about the paired device and the whole Space, unless told otherwise. */
const decide = (
	db: Database,
	question: Partial<DeliveryQuestion> = {},
	rules?: ProjectSpaceRules | null,
): DeliveryDecision =>
	deliveryDecision(
		db,
		{
			deviceId: GATE_PEER,
			key: { expectedPublicKey: GATE_KEY },
			scopeId: GATE_SPACE,
			projectNames: null,
			direction: "send",
			...question,
		},
		rules,
	);

const DENIED_FOR: Record<GateStateName, readonly string[] | null> = {
	"a current, proven member": null,
	"a member whose proof is missing": ["unproven"],
	"a member whose cached membership changed since the proof": ["unproven"],
	"a member signing with a key the proof does not name": ["unproven"],
	"a member with no key": ["unproven"],
	"a member whose last refresh failed": null,
	"a device with no membership": ["not_member"],
	"a revoked member": ["revoked"],
	"a member at an older epoch than the Space": ["older_epoch"],
	"a member of an archived Space": ["space_inactive"],
	"a member of a Space this device has no record of": ["space_unknown"],
	"a member this device's sharing rules refuse": ["refused_here"],
	"a member of a Space no coordinator manages (manual)": ["unproven", "unmanaged"],
	"a member of a Space no coordinator manages (invite)": ["unproven", "unmanaged"],
	"a member of a Space kept on this device only": ["kept_local"],
	"a member of a Space with an authority this version does not know": ["unknown_authority"],
	"a member of a Space this device left locally": ["left_here"],
};

describe.each([
	["the paired device", GATE_PEER],
	["this device", GATE_LOCAL],
])("the decision about a whole Space when %s is", (_label, deviceId) => {
	it.each(GATE_STATE_NAMES)("%s", async (state) => {
		const { db, key } = await gateStoreIn(state, deviceId);
		const question = { deviceId, key: { expectedPublicKey: key } };
		const reasons = DENIED_FOR[state];

		for (const direction of ["send", "receive"] as const)
			expect(decide(db, { ...question, direction })).toMatchObject(
				reasons ? { answer: "deny", reasons } : { answer: "allow" },
			);
		// It never allows what the proof-backed membership read refuses.
		const proven = getEffectiveCachedScopeAuthorization(db, {
			deviceId,
			scopeId: GATE_SPACE,
			expectedPublicKey: key,
		});
		if (!proven.authorized) expect(reasons).not.toBeNull();
		db.close();
	});
});

describe("the decision about a whole Space", () => {
	it("accepts the pinned fingerprint in place of the key", async () => {
		const db = await gateStore();

		expect(decide(db, { key: { expectedFingerprint: GATE_PEER_FINGERPRINT } }).answer).toBe(
			"allow",
		);
		expect(decide(db, { key: { expectedFingerprint: "another" } })).toMatchObject({
			answer: "deny",
			reasons: ["unproven"],
		});
		db.close();
	});

	it("names every reason it finds", async () => {
		const { db } = await gateStoreIn("a member of a Space this device left locally");
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(
			GATE_PEER,
		);

		expect(decide(db)).toMatchObject({ answer: "deny", reasons: ["revoked", "left_here"] });

		db.prepare(
			"UPDATE replication_scopes SET status = 'archived', authority_type = 'future'",
		).run();
		expect(decide(db)).toMatchObject({
			reasons: ["revoked", "space_inactive", "unknown_authority", "left_here"],
		});
		db.prepare("DELETE FROM scope_memberships").run();
		db.prepare("DELETE FROM replication_scopes").run();
		expect(decide(db)).toMatchObject({ reasons: ["not_member", "space_unknown", "left_here"] });
		db.close();
	});

	it("names a refused device's other problems too", async () => {
		const { db } = await gateStoreIn("a member this device's sharing rules refuse");
		const set = (sql: string) => db.prepare(`UPDATE scope_memberships SET ${sql}`).run();

		set("membership_epoch = 2");
		expect(decide(db)).toMatchObject({ reasons: ["refused_here", "older_epoch"] });
		set("status = 'revoked'");
		expect(decide(db)).toMatchObject({ reasons: ["refused_here", "revoked", "older_epoch"] });
		db.prepare("DELETE FROM scope_memberships").run();
		expect(decide(db)).toMatchObject({ reasons: ["refused_here", "not_member"] });
		db.close();
	});

	it("counts only access recorded under the coordinator and group it is asked about", async () => {
		const db = await gateStore();
		const elsewhere = { ...GATE_AUTHORITY, coordinatorId: "another-coordinator" };

		expect(decide(db, { authority: GATE_AUTHORITY }).answer).toBe("allow");
		expect(decide(db, { authority: elsewhere })).toMatchObject({
			answer: "deny",
			reasons: ["not_member", "space_unknown"],
		});
		db.close();
	});

	it("gives the same answer however old the confirmation is, and says when it was", async () => {
		const db = await gateStore();
		setAge(MONTH);

		expect(decide(db)).toEqual({ ...EVIDENCE, answer: "allow" });
		db.close();
	});

	it("reports no confirmation while the latest refresh failed", async () => {
		const { db } = await gateStoreIn("a member whose last refresh failed");

		expect(decide(db)).toEqual({ ...EVIDENCE, answer: "allow", confirmedAt: null });

		db.prepare("UPDATE scope_membership_cache_state SET last_error = ' '").run();
		expect(decide(db).confirmedAt).toBe(GATE_CONFIRMED_AT);
		db.close();
	});

	it("reads no Project records", async () => {
		const db = await gateStore();
		const rules = { confirmed: false, confirmedAt: null } as ProjectSpaceRules;

		expect(decide(db, {}, rules)).toEqual({ ...EVIDENCE, answer: "allow" });
		db.close();
	});
});

describe("a transitioned group", () => {
	it("has no answer once an hour has passed since a refresh this process verified", async () => {
		const db = await gateStore({ transitioned: true });
		setAge(HOUR - 1);
		expect(decide(db).answer).toBe("allow");
		setAge(HOUR);

		expect(decide(db)).toEqual({ ...EVIDENCE, answer: "unavailable", reason: "window_closed" });
		db.close();
	});

	it("still denies a device that lost access while the window is closed", async () => {
		const { db } = await gateStoreIn("a revoked member", GATE_PEER, { transitioned: true });
		setAge(HOUR);

		expect(decide(db)).toMatchObject({ answer: "deny", reasons: ["revoked"] });
		db.close();
	});

	it("has no answer about the paired device while this device cannot prove itself", async () => {
		const { db } = await gateStoreIn("a member with no key", GATE_LOCAL, { transitioned: true });
		storeGateKey(db, GATE_LOCAL, "");

		expect(decide(db)).toMatchObject({ answer: "unavailable", reason: "window_closed" });
		db.close();
	});
});

const AUTHORITY = { coordinatorId: authorityId(COORDINATOR), groupId: GROUP };
const rulesOf = (db: Database) => readProjectSpaceRules(db, [AUTHORITY], { syncIntervalS: 120 });

/** `garden` is in the Space, `meadow` in another, `barn` left the Space, and no other was named. */
async function storeWithRecords(): Promise<Database> {
	const db = await gateStore();
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: GATE_SPACE, pond: GATE_SPACE, meadow: OTHER_SPACE },
		revisions: { garden: 4, pond: 6, meadow: 5 },
		changes: [{ revision: 7, project_name: "barn", left_scope_id: GATE_SPACE }],
	});
	return db;
}

const NOT_RECORDED = { answer: "deny", reasons: ["not_recorded"] };
const WAITS = { answer: "unavailable", reason: "awaiting_first_record" };
const ALLOWS = { answer: "allow" };

describe("the decision about a memory's Projects", () => {
	it.each<[string, string[], object, object, number | null]>([
		["one recorded in the Space", ["garden"], ALLOWS, ALLOWS, 4],
		["two recorded in the Space", ["garden", "pond"], ALLOWS, ALLOWS, 6],
		["one recorded in another Space", ["meadow"], NOT_RECORDED, NOT_RECORDED, 5],
		["one that left the Space", ["barn"], NOT_RECORDED, NOT_RECORDED, null],
		["one never recorded", ["orchard"], WAITS, NOT_RECORDED, null],
		["one recorded here and one never recorded", ["garden", "orchard"], WAITS, NOT_RECORDED, 4],
		["one recorded here and one elsewhere", ["garden", "meadow"], NOT_RECORDED, NOT_RECORDED, 5],
		["one never recorded and one elsewhere", ["orchard", "meadow"], NOT_RECORDED, NOT_RECORDED, 5],
		["none", [], NOT_RECORDED, NOT_RECORDED, null],
		["a blank name", [" "], NOT_RECORDED, NOT_RECORDED, null],
	])("naming %s", async (_label, projectNames, sending, receiving, recordRevision) => {
		const db = await storeWithRecords();
		const rules = rulesOf(db);

		expect(decide(db, { projectNames, direction: "send" }, rules)).toEqual({
			...EVIDENCE,
			recordRevision,
			...sending,
		});
		expect(decide(db, { projectNames, direction: "receive" }, rules)).toEqual({
			...EVIDENCE,
			recordRevision,
			...receiving,
		});
		db.close();
	});

	it("waits for the records to be confirmed before it refuses or allows any name", async () => {
		const db = await storeWithRecords();
		setAge(3 * 120_000 + 1);
		const rules = rulesOf(db);

		for (const projectNames of [["garden"], ["meadow"], ["orchard"], []])
			expect(decide(db, { projectNames }, rules)).toMatchObject({
				answer: "unavailable",
				reason: "records_unconfirmed",
			});
		db.close();
	});

	it("denies a device without access whatever the records say", async () => {
		const db = await storeWithRecords();
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(
			GATE_PEER,
		);

		expect(decide(db, { projectNames: ["garden"] }, rulesOf(db))).toMatchObject({
			answer: "deny",
			reasons: ["revoked"],
		});
		expect(decide(db, { projectNames: ["meadow"] }, rulesOf(db))).toMatchObject({
			answer: "deny",
			reasons: ["revoked", "not_recorded"],
		});
		db.close();
	});

	it("rests on the older of the two confirmations", async () => {
		const db = await gateStore();
		setAge(60_000);
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { garden: GATE_SPACE },
		});
		const question = { projectNames: ["garden"] };
		expect(decide(db, question, rulesOf(db)).confirmedAt).toBe(GATE_CONFIRMED_AT);

		const newer = afterConfirmation(90_000).toISOString();
		db.prepare("UPDATE scope_membership_cache_state SET last_success_at = ?").run(newer);
		expect(decide(db, question, rulesOf(db)).confirmedAt).toBe(
			afterConfirmation(60_000).toISOString(),
		);
		db.prepare("UPDATE scope_membership_cache_state SET last_error = 'offline'").run();
		expect(decide(db, question, rulesOf(db)).confirmedAt).toBeNull();
		db.close();
	});

	it("reads the configured coordinator's records itself, and none without a coordinator", async () => {
		const directory = mkdtempSync(join(tmpdir(), "codemem-delivery-decision-"));
		const path = join(directory, "config.json");
		vi.stubEnv("CODEMEM_CONFIG", path);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", undefined);
		const db = await storeWithRecords();
		writeFileSync(path, "{}");
		expect(decide(db, { projectNames: ["meadow"] }).answer).toBe("allow");

		const config = { sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP };
		writeFileSync(path, JSON.stringify(config));
		expect(decide(db, { projectNames: ["meadow"] })).toMatchObject(NOT_RECORDED);
		db.close();
		rmSync(directory, { recursive: true, force: true });
	});
});

it("writes nothing", async () => {
	const db = await storeWithRecords();
	const before = db.serialize();
	decide(db, { projectNames: ["garden"] }, rulesOf(db));
	decide(db, { projectNames: ["orchard"], direction: "receive" }, rulesOf(db));

	expect(db.serialize().equals(before)).toBe(true);
	db.close();
});
