/**
 * The removal conditions of a person invitation approval, on both coordinator stores. Each case
 * runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import {
	ACCESS_REMOVED_MESSAGE,
	REMOVAL_KEY_LIMIT,
	REMOVAL_KEY_UNVERIFIED_MESSAGE,
	type RemovalClaimValues,
	type RemovalKeyIds,
	readRemovalKeyIds,
	removalEvidenceConditions,
	removalRefusal,
} from "./coordinator-person-invitation-removal-checks.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	invite,
	newDevice,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Change = (setup: Setup, values: RemovalClaimValues) => Promise<unknown>;

const PERSON = "identity-person";
const OTHER = "identity-other";
const TEAM = "team-adopted";
/** A Space of the group, which the cases give memberships in. */
const SPACE = "space-unmanaged";
const DEVICE = "device-claimant";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const REMOVED = "access_removed_after_invitation";
const BLOCKED = "device_removed_or_blocked";
const UNVERIFIED = "coordinator_removal_key_unverified";
const MESSAGES: Record<string, string> = {
	[REMOVED]: ACCESS_REMOVED_MESSAGE,
	[UNVERIFIED]: REMOVAL_KEY_UNVERIFIED_MESSAGE,
};
/** A canonical key ID that isn't the claimed key's. */
const OTHER_KEY_ID = "b".repeat(64);
const anotherKey = () => newDevice("another").publicKey;
const unreadable = () => "ssh-ed25519 AAAA";
/** The claimed key written with a comment, which names the same key in other text. */
const respelled = (values: RemovalClaimValues) => `${values.claim_public_key} laptop`;

async function write(setup: Setup, use: (store: ReturnType<Setup["storeFactory"]>) => unknown) {
	const store = setup.storeFactory();
	try {
		await use(store);
	} finally {
		await store.close();
	}
}

/** A real issued invitation, with the claim values that an approval would compare. */
async function issue(setup: Setup, before?: (setup: Setup) => Promise<unknown>) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	await before?.(setup);
	const { id } = await invite(await personSignInApp(setup.storeFactory));
	const stored = (await row(setup.query, id)) as unknown as RemovalClaimValues;
	const publicKey = newDevice(DEVICE).publicKey;
	return {
		group_id: stored.group_id,
		destination_id: stored.destination_id,
		coordinator_id: stored.coordinator_id,
		created_at: stored.created_at,
		issued_after_removal_seq: stored.issued_after_removal_seq,
		issued_after_membership_event_id: stored.issued_after_membership_event_id,
		claim_identity_id: PERSON,
		claim_device_id: DEVICE,
		claim_public_key: publicKey,
		key_id: (await ed25519KeyId(publicKey)) ?? "",
	} satisfies RemovalClaimValues;
}

async function lookUp(setup: Setup, values: RemovalClaimValues) {
	let keyIds: RemovalKeyIds | undefined;
	await write(setup, async (store) => {
		if (!store.personInvitations) throw new Error("The store has no person invitations");
		keyIds = await readRemovalKeyIds(store.personInvitations.storage().backend, values);
	});
	return keyIds as RemovalKeyIds;
}

/**
 * Evaluates the conditions as one statement, which a write guard has to be able to do. `change`
 * replaces values after the key IDs are looked up, unless it gives the key IDs itself.
 */
async function refusal(setup: Setup, values: RemovalClaimValues, change: object = {}) {
	const evidence = { ...values, removal_key_ids: await lookUp(setup, values), ...change };
	const conditions = removalEvidenceConditions(false);
	const results = `json_array(${conditions.map(([, sql]) => `(${sql}) IS 1`).join(", ")})`;
	const from = `(SELECT '${JSON.stringify(evidence).replaceAll("'", "''")}' AS j) q`;
	const [found] = await setup.query(`SELECT ${results} AS held FROM ${from}`);
	const held = JSON.parse(String(found?.held)) as number[];
	const all = JSON.stringify(conditions.map(() => 1));
	const [guard] = await setup.query(
		`SELECT EXISTS (SELECT 1 FROM ${from} WHERE ${results} IS '${all}') AS passed`,
	);
	expect(guard?.passed).toBe(held.every((result) => result === 1) ? 1 : 0);
	return removalRefusal(held);
}

const removeFrom = (teamId: string, identityId: string, groupId = "adopted") => {
	return (setup: Setup) =>
		write(setup, (store) => store.recordTeamMemberRemoval({ groupId, teamId, identityId }));
};

const bind = (
	deviceId: string,
	identityId: string,
	{ boundAt = LONG_AGO, coordinatorId = "coordinator" } = {},
) => {
	return (setup: Setup) =>
		setup.query(`INSERT INTO coordinator_device_ownership_bindings
		 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		 VALUES ('${deviceId}', '${Buffer.from(deviceId).toString("hex").padEnd(64, "0").slice(-64)}',
		 '${identityId}', '${coordinatorId}', 'binding-${deviceId}', 'owner_enrollment', 'source',
		 '${boundAt}')`);
};

const membership = (setup: Setup, deviceId: string) =>
	setup.query(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 VALUES ('${SPACE}', '${deviceId}', 'active', 1, 'coordinator', 'adopted', '${LONG_AGO}')`);

const revoke = (deviceId: string, effectId: string) => (setup: Setup) =>
	write(setup, (store) => store.revokeScopeMembership({ effectId, scopeId: SPACE, deviceId }));

/** A real direct revoke of a stored membership. */
const endAccess = (deviceId: string) => async (setup: Setup) => {
	await membership(setup, deviceId);
	await revoke(deviceId, `end-${deviceId}`)(setup);
};

/** An ended membership as the audit log stores it, for attributions that no writer here makes. */
const ended = (deviceId: string, groupId: string | null = "adopted", action = "revoke") => {
	return (setup: Setup) =>
		setup.query(`INSERT INTO coordinator_scope_membership_audit_log
		 (effect_id, action, scope_id, device_id, status, membership_epoch, previous_status, group_id,
		  created_at) VALUES ('audit-${deviceId}', '${action}', 'space-gone', '${deviceId}', 'revoked',
		  2, 'active', ${groupId === null ? "NULL" : `'${groupId}'`}, '${new Date().toISOString()}')`);
};

const all =
	(...changes: Change[]): Change =>
	async (setup, values) => {
		for (const change of changes) await change(setup, values);
	};

interface Tombstone {
	deviceId?: string;
	identityId?: string;
	/** Seconds before the invitation. */
	age?: number;
	removedAt?: string;
	lifted?: boolean;
	/** The stored canonical key ID. Null, as older removals can have, unless given. */
	keyId?: (values: RemovalClaimValues) => string;
	publicKey?: (values: RemovalClaimValues) => string;
}

const tombstone =
	({ deviceId = DEVICE, identityId, age = 3600, ...rest }: Tombstone = {}): Change =>
	async (setup, values) => {
		const removedAt =
			rest.removedAt ?? new Date(Date.parse(values.created_at) - age * 1000).toISOString();
		const keyId = rest.keyId?.(values);
		await setup.query(`INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, key_id, identity_id, removed_at)
		 VALUES ('r-${deviceId}', 'open', '${deviceId}', '${rest.publicKey?.(values) ?? "earlier"}', 'f',
		 ${keyId === undefined ? "NULL" : `'${keyId}'`},
		 ${identityId ? `'${identityId}'` : "NULL"}, '${removedAt}')`);
		if (rest.lifted ?? true)
			await setup.query(
				`UPDATE coordinator_device_removals SET lifted_at = '${LONG_AGO}',
				 lifted_by_invite_id = 'invite' WHERE removal_id = 'r-${deviceId}'`,
			);
	};

const enrolledAs = (deviceId: string, identityId: string) => (setup: Setup) =>
	write(setup, async (store) => {
		const { publicKey } = newDevice(deviceId);
		await store.enrollDevice("open", { deviceId, publicKey, fingerprint: deviceId });
		await setup.query(
			`UPDATE enrolled_devices SET identity_id = '${identityId}' WHERE device_id = '${deviceId}'`,
		);
	});

const block =
	(kind: "device_id" | "ed25519_key"): Change =>
	(setup, values) =>
		setup.query(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
		 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
		 evidence_fingerprint, created_at) VALUES ('${kind}',
		 '${kind === "device_id" ? DEVICE : values.key_id}', 'r', 'adopted', '${DEVICE}', 'k', 'f',
		 '${LONG_AGO}')`);

/** Each happens after the invitation was issued. */
const REFUSED: [string, string, Change][] = [
	["a removal from another Team", REMOVED, removeFrom("team-unrostered", PERSON)],
	["a removal from the Team itself", REMOVED, removeFrom(TEAM, PERSON)],
	[
		"a removal that names nobody",
		REMOVED,
		// No coordinator route stores a blank Identity, so it goes in as a row.
		(setup) =>
			setup.query(`INSERT INTO coordinator_team_member_removals
			 (group_id, team_id, identity_id, removed_at)
			 VALUES ('adopted', 'team-unrostered', ' ', '${LONG_AGO}')`),
	],
	["ended access of the claimed device", REMOVED, endAccess(DEVICE)],
	[
		"ended access of the person's other device",
		REMOVED,
		all(bind("device-second", PERSON), endAccess("device-second")),
	],
	[
		"ended access of the claimed device, though it is bound to someone else",
		REMOVED,
		all(bind(DEVICE, OTHER), ended(DEVICE)),
	],
	["ended access of a device nobody owns", REMOVED, ended("device-unknown")],
	[
		"ended access of another person's device in no known group",
		REMOVED,
		all(bind("device-other", OTHER), ended("device-other", null)),
	],
	[
		"ended access of another person's device in a group that doesn't exist",
		REMOVED,
		all(bind("device-other", OTHER), ended("device-other", "gone")),
	],
	[
		"ended access of a device bound to someone else only afterwards",
		REMOVED,
		all(
			ended("device-other"),
			bind("device-other", OTHER, { boundAt: new Date(Date.now() + 1000).toISOString() }),
		),
	],
	[
		"ended access of a device bound to someone else just before",
		REMOVED,
		all(bind("device-other", OTHER, { boundAt: new Date().toISOString() }), ended("device-other")),
	],
	[
		"ended access of a device bound by another coordinator",
		REMOVED,
		all(bind("device-other", OTHER, { coordinatorId: "elsewhere" }), ended("device-other")),
	],
	[
		"ended access of a device that the person once had",
		REMOVED,
		all(
			tombstone({ deviceId: "device-other", identityId: PERSON }),
			bind("device-other", OTHER),
			ended("device-other"),
		),
	],
	[
		"ended access of a device that an enrollment gives the person",
		REMOVED,
		all(enrolledAs("device-other", PERSON), bind("device-other", OTHER), ended("device-other")),
	],
	["a device removal lifted since", REMOVED, tombstone({ age: -1 })],
	["a device removal within the margin", REMOVED, tombstone({ age: 240 })],
	["a device removal at no readable time", REMOVED, tombstone({ removedAt: "then" })],
	[
		"a removal of the claimed key",
		REMOVED,
		tombstone({ deviceId: "d", keyId: (values) => values.key_id, age: 0 }),
	],
	[
		"a removal of the claimed public key",
		REMOVED,
		tombstone({
			deviceId: "d",
			keyId: () => OTHER_KEY_ID,
			publicKey: (values) => values.claim_public_key,
			age: 0,
		}),
	],
	["an active removal from long before", BLOCKED, tombstone({ lifted: false })],
	[
		"an old active removal that may be the same key",
		BLOCKED,
		tombstone({ deviceId: "d", publicKey: respelled, age: 3600, lifted: false }),
	],
	[
		"a removal since that may be the same key",
		REMOVED,
		tombstone({ deviceId: "d", publicKey: respelled, age: -1 }),
	],
	[
		"an active removal with a key ID that isn't canonical",
		UNVERIFIED,
		tombstone({ deviceId: "d", keyId: () => "A".repeat(64), lifted: false }),
	],
	[
		"an active removal of the claimed device under a known different key",
		BLOCKED,
		tombstone({ keyId: () => OTHER_KEY_ID, lifted: false }),
	],
	[
		"an active removal whose key text can't be read",
		UNVERIFIED,
		tombstone({ deviceId: "d", publicKey: unreadable, lifted: false }),
	],
	[
		"a removal since whose key text can't be read, once lifted",
		REMOVED,
		tombstone({ deviceId: "d", publicKey: unreadable, age: -1 }),
	],
	[
		"an active removal of the claimed device, though its key text names another key",
		BLOCKED,
		tombstone({ publicKey: anotherKey, lifted: false }),
	],
	["a block of the claimed device", BLOCKED, block("device_id")],
	["a block of the claimed key", BLOCKED, block("ed25519_key")],
	[
		"an untrusted history",
		"membership_history_untrusted",
		(setup) =>
			setup.query(`CREATE TRIGGER foreign_trigger AFTER INSERT ON coordinator_team_member_removals
			 BEGIN SELECT 1; END`),
	],
];

/** Each happens after the invitation was issued, and removes nothing of this person's. */
const ALLOWED: [string, Change][] = [
	["nothing", async () => {}],
	["another person's Team removal", removeFrom(TEAM, OTHER)],
	["a removal of the person in another group", removeFrom("team-open", PERSON, "open")],
	["another person's ended access", all(bind("device-other", OTHER), endAccess("device-other"))],
	["the person's ended access in another group", ended(DEVICE, "open")],
	["a grant", ended(DEVICE, "adopted", "grant")],
	["a device removal well before the invitation", tombstone({ age: 360 })],
	[
		"an active removal of another readable key with no key ID",
		tombstone({ deviceId: "d", publicKey: anotherKey, lifted: false }),
	],
	[
		"a removal since of another readable key with no key ID",
		tombstone({ deviceId: "d", publicKey: anotherKey, age: -1 }),
	],
	[
		"an active removal of another readable key with an invalid key ID",
		tombstone({ deviceId: "d", publicKey: anotherKey, keyId: () => "old", lifted: false }),
	],
	["a removal well before that may be the same key", tombstone({ deviceId: "d", age: 360 })],
	[
		"an active removal of a known different key",
		tombstone({ deviceId: "d", keyId: () => OTHER_KEY_ID, lifted: false }),
	],
];

const nothing = async () => {};
const TEXT = [undefined, null, "", "  ", 7];
const COUNTER = [undefined, null, -1, 1.5, "0"];

/** Values that would otherwise make a removal or block comparison match nothing. */
const MALFORMED: [keyof RemovalClaimValues | "removal_key_ids", unknown[], Change][] = [
	["removal_key_ids", [...TEXT, "x", "[]", "1"], tombstone({ lifted: false })],
	["group_id", TEXT, removeFrom("team-unrostered", PERSON)],
	["destination_id", TEXT, removeFrom(TEAM, PERSON)],
	["coordinator_id", TEXT, nothing],
	["claim_identity_id", TEXT, removeFrom(TEAM, PERSON)],
	["claim_device_id", TEXT, block("device_id")],
	["claim_public_key", TEXT, nothing],
	["key_id", [...TEXT, "a".repeat(63), "A".repeat(64), "g".repeat(64)], block("ed25519_key")],
	[
		"created_at",
		[...TEXT, "then", "2026-02-30T00:00:00.000Z", "2026-01-01T00:00:00Z"],
		tombstone({ age: -1 }),
	],
	["issued_after_removal_seq", COUNTER, removeFrom("team-unrostered", PERSON)],
	["issued_after_membership_event_id", COUNTER, endAccess(DEVICE)],
];

/** Removals of other devices with no canonical key ID unless given, active unless lifted. */
async function manyRemovals(
	setup: Setup,
	{ name = "d", count = 1, text = "", keyId = "NULL", lifted = false },
) {
	await setup.query(`WITH RECURSIVE n(i) AS
	 (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
	 INSERT INTO coordinator_device_removals
	 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
	 SELECT '${name}' || i, 'open', '${name}' || i, ${text}, 'f', ${keyId}, '${LONG_AGO}' FROM n`);
	if (lifted)
		await setup.query(`UPDATE coordinator_device_removals SET lifted_at = '${LONG_AGO}',
		 lifted_by_invite_id = 'invite' WHERE removal_id LIKE '${name}%'`);
}

function registerKeyLookupTests(run: Run) {
	it("refuses a removal made after the key IDs were looked up", () =>
		run(async (setup) => {
			const values = await issue(setup);
			await manyRemovals(setup, { name: "earlier", text: `'${anotherKey()}'` });
			const removal_key_ids = await lookUp(setup, values);
			// The claimed key's own text is a known match, looked up or not.
			const own = (claim: RemovalClaimValues) => claim.claim_public_key;
			await tombstone({ deviceId: "e", publicKey: own, age: 3600, lifted: false })(setup, values);
			expect(await refusal(setup, values, { removal_key_ids })).toEqual({ reason: BLOCKED });
			await setup.query(`UPDATE coordinator_device_removals SET lifted_at = '${LONG_AGO}',
			 lifted_by_invite_id = 'invite' WHERE removal_id = 'r-e'`);
			await tombstone({ deviceId: "d", publicKey: anotherKey, lifted: false })(setup, values);
			expect(await refusal(setup, values, { removal_key_ids })).toMatchObject({
				reason: UNVERIFIED,
			});
			// A new lookup includes it.
			expect(await refusal(setup, values)).toBeNull();
		}));

	it("uses only a canonical ID from the lookup", () =>
		run(async (setup) => {
			const values = await issue(setup);
			const text = anotherKey();
			await manyRemovals(setup, { text: `'${text}'` });
			const removal_key_ids = JSON.stringify({ [text]: "another" });
			expect(await refusal(setup, values, { removal_key_ids })).toMatchObject({
				reason: UNVERIFIED,
			});
		}));

	it.each([
		["isn't text", "X'FF'"],
		["holds a NUL", `'${anotherKey()} ' || char(0) || 'tail'`],
	])("refuses a removal whose stored key text %s", (_name, text) =>
		run(async (setup) => {
			const values = await issue(setup);
			await manyRemovals(setup, { text });
			expect(await refusal(setup, values)).toMatchObject({ reason: UNVERIFIED });
		}),
	);

	it("computes key IDs up to its limit, and past it refuses", () =>
		run(async (setup) => {
			const values = await issue(setup);
			// One key, written in as many texts as there are rows.
			const text = `'${anotherKey()} ' || i`;
			await manyRemovals(setup, { count: REMOVAL_KEY_LIMIT, text });
			expect(await refusal(setup, values)).toBeNull();
			await manyRemovals(setup, { name: "over", text: `'${anotherKey()}'` });
			expect(await refusal(setup, values)).toMatchObject({ reason: UNVERIFIED });
		}));

	it("counts neither repeated text nor removals that need no lookup toward the limit", () =>
		run(async (setup) => {
			const values = await issue(setup);
			const count = REMOVAL_KEY_LIMIT + 1;
			const rows = { count, text: "'earlier ' || i" };
			await manyRemovals(setup, { ...rows, name: "old", lifted: true });
			await manyRemovals(setup, { ...rows, name: "known", keyId: `'${OTHER_KEY_ID}'` });
			await manyRemovals(setup, { name: "same", count, text: `'${anotherKey()}'` });
			await manyRemovals(setup, { text: `'${anotherKey()}'` });
			expect(await refusal(setup, values)).toBeNull();
		}));
}

export function registerPersonRemovalCheckTests(run: Run) {
	registerKeyLookupTests(run);

	it.each(REFUSED)("refuses %s", (_name, reason, change) =>
		run(async (setup) => {
			const values = await issue(setup);
			await change(setup, values);
			const message = MESSAGES[reason];
			expect(await refusal(setup, values)).toEqual(message ? { reason, message } : { reason });
		}),
	);

	it.each(ALLOWED)("allows %s", (_name, change) =>
		run(async (setup) => {
			const values = await issue(setup);
			await change(setup, values);
			expect(await refusal(setup, values)).toBeNull();
		}),
	);

	it("reads the respelled text as the same key", () =>
		run(async (setup) => {
			const values = await issue(setup);
			expect(respelled(values)).not.toBe(values.claim_public_key);
			expect(await ed25519KeyId(respelled(values))).toBe(values.key_id);
		}));

	it("refuses an older removal from the Team without saying it happened since", () =>
		run(async (setup) => {
			const values = await issue(setup, removeFrom(TEAM, PERSON));
			expect(await refusal(setup, values)).toEqual({ reason: "member_removed" });
		}));

	it("ignores older removals elsewhere, and revoking access that had already ended", () =>
		run(async (setup) => {
			const values = await issue(setup, async () => {
				await removeFrom("team-unrostered", PERSON)(setup);
				await endAccess(DEVICE)(setup);
			});
			await revoke(DEVICE, "end-again")(setup);
			expect(await refusal(setup, values)).toBeNull();
		}));

	it.each(MALFORMED)("refuses a claim with a missing or malformed %s", (name, bad, change) =>
		run(async (setup) => {
			const values = await issue(setup);
			await change(setup, values);
			for (const value of bad)
				expect(await refusal(setup, values, { [name]: value }), String(value)).toEqual({
					reason: "claim_not_approvable",
				});
		}),
	);
}
