/**
 * The read-only plan for a first-time Team invitation, on both coordinator stores. Each case runs
 * on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	type FirstTimeTeamRequest,
	firstTimeInvitationPlanner,
} from "./coordinator-first-time-invitation-plan.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import {
	finish,
	linkAccountForSignIn,
	toProvider,
	WAITING,
} from "./coordinator-person-invitation-claim-test-harness.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	invite,
	newDevice,
	removeWithoutCancelling,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import type { PersonTeamApprovalRequest } from "./coordinator-person-invitation-team-approval.js";
import {
	lostEarlier,
	WRITTEN,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

const TEAM = "team-adopted";
export const TEAM_NAME = "Book Club";
const SPACE = "space-active";
const AT = "2026-01-01T00:00:00.000Z";
const CLAIMANT = "device-claimant";

async function withStore<T>(
	setup: Setup,
	use: (store: ReturnType<Setup["storeFactory"]>) => Promise<T>,
) {
	const store = setup.storeFactory();
	try {
		return await use(store);
	} finally {
		await store.close();
	}
}

async function enroll(setup: Setup, device: ReturnType<typeof newDevice>, owner?: string) {
	const { id: deviceId, publicKey } = device;
	const fingerprint = fingerprintPublicKey(publicKey);
	await withStore(setup, (store) =>
		store.enrollDevice("adopted", { deviceId, publicKey, fingerprint }),
	);
	if (!owner) return;
	await setup.query(
		`UPDATE enrolled_devices SET identity_id = '${owner}' WHERE device_id = '${deviceId}'`,
	);
	await bind(setup, device, owner);
}

const bind = async (setup: Setup, { id, publicKey }: ReturnType<typeof newDevice>, owner: string) =>
	setup.query(`INSERT INTO coordinator_device_ownership_bindings
	 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
	 VALUES ('${id}', '${await ed25519KeyId(publicKey)}', '${owner}', 'coordinator', 'binding-${id}',
	 'owner_enrollment', 'source', '${AT}')`);

/** Somebody who is already on the Team, and a claim by an account that nobody has connected. */
export async function prepare(
	setup: Setup,
	before?: (setup: Setup) => Promise<unknown>,
	lifetimeMs?: number,
	deviceName?: string,
	destination: { kind: "team" | "space"; id: string } = { kind: "team", id: TEAM },
) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	await linkAccountForSignIn(setup);
	const admin = newDevice("device-admin");
	const other = newDevice("device-other");
	const claimant = newDevice(CLAIMANT);
	await enroll(setup, admin);
	await enroll(setup, other, "identity-other");
	await setup.query(`INSERT INTO coordinator_team_members VALUES ('${TEAM}', 'identity-other')`);
	await setup.query(
		`INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', '${TEAM}', NULL, NULL)`,
	);
	await setup.query(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 VALUES ('${SPACE}', 'device-other', 'active', 1, 'coordinator', 'adopted', '${AT}')`);
	await before?.(setup);
	const t = await personSignInApp(setup.storeFactory);
	const { id, token } = await invite(t, lifetimeMs, destination);
	const pending = await toProvider(t, token, claimant, undefined, deviceName);
	expect(await finish(t, pending, { sub: "subject-new" })).toMatchObject(WAITING);
	const request: FirstTimeTeamRequest = {
		groupId: "adopted",
		invitationId: id,
		destinationKind: "team",
		destinationId: TEAM,
		teamName: TEAM_NAME,
		signedBy: { deviceId: admin.id, publicKey: admin.publicKey },
		config: {
			coordinatorId: "coordinator",
			issuer: "https://accounts.google.com",
			revision: "a".repeat(64),
		},
	};
	return {
		setup,
		t,
		id,
		token,
		admin,
		claimant,
		request,
		sql: (statement: string) => setup.query(statement),
	};
}

export type Context = Awaited<ReturnType<typeof prepare>>;

/** Runs `use` with the store's private backend and invitation operations. */
export function withPrivateStorage<T>(
	{ setup }: Context,
	use: (
		backend: AuthLinkBackend,
		invitations: PersonInvitationOperations,
		options: { checkTemp?: true },
	) => Promise<T>,
) {
	return withStore(setup, (store) => {
		const invitations = store.personInvitations;
		if (!invitations) throw new Error("The store has no person invitations");
		const { backend: ledger } = invitations.storage();
		const readBatch = async <Row>(statements: Parameters<typeof ledger.batch>[0]) => {
			const results = await ledger.batch(statements.map((s) => ({ ...s, read: true })));
			return results.map((result) => (result as { results: Row[] }).results);
		};
		const backend = {
			first: async <Row>(statement: Parameters<typeof ledger.batch>[0][number]) =>
				(await readBatch<Row>([statement]))[0]?.[0] ?? null,
			all: async () => ({ results: [] }),
			readBatch,
			batch: ledger.batch.bind(ledger),
		};
		const checkTemp = store.constructor.name.startsWith("BetterSqlite") ? (true as const) : null;
		return use(backend as never, invitations, checkTemp ? { checkTemp } : {});
	});
}

/** Runs `use` with the planner and a way to run a write batch that holds only its guards. */
function planning<T>(
	context: Context,
	use: (
		planner: ReturnType<typeof firstTimeInvitationPlanner>,
		write: (guards: readonly { sql: string; values: unknown[] }[]) => Promise<unknown>,
	) => Promise<T>,
) {
	return withPrivateStorage(context, (backend, invitations, options) =>
		use(
			firstTimeInvitationPlanner(backend, invitations, options),
			(guards) => backend.batch?.(guards as never) as Promise<unknown>,
		),
	);
}

const plan = (context: Context, changes: Partial<PersonTeamApprovalRequest> = {}) =>
	planning(context, (planner) => planner.plan({ ...context.request, ...changes }));

async function planned(context: Context) {
	const result = await plan(context);
	if (result.kind !== "planned") throw new Error(`refused: ${result.reason}`);
	return result;
}

const EVIDENCE = [
	"enrolled_devices",
	"coordinator_device_ownership_bindings",
	"coordinator_auth_account_links",
	"coordinator_auth_link_attempts",
];
const everything = (context: Context) =>
	Promise.all(
		[...WRITTEN, ...EVIDENCE].map((table) => context.sql(`SELECT * FROM ${table} ORDER BY rowid`)),
	);

type Change = (context: Context) => Promise<unknown>;

const sql =
	(statement: string): Change =>
	(context) =>
		context.sql(statement);

/** Stores what the table's own triggers would refuse, such as history without its ceremony. */
const forced =
	(table: string, statement: (context: Context) => string | Promise<string>): Change =>
	async (context) => {
		const triggers = await context.sql(
			`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = '${table}'`,
		);
		for (const { name } of triggers) await context.sql(`DROP TRIGGER ${name}`);
		try {
			await context.sql(await statement(context));
		} finally {
			for (const trigger of triggers) await context.sql(String(trigger.sql));
		}
	};

const claimedAs = (subject: string) =>
	forced(
		"coordinator_person_invitations",
		() => `UPDATE coordinator_person_invitations SET claim_subject = '${subject}'`,
	);
export const linked = claimedAs("subject-linked-normal");
const disconnected: Change = async (context) => {
	await linked(context);
	await forced(
		"coordinator_auth_account_links",
		() => "UPDATE coordinator_auth_account_links SET revoked_at_ms = 2",
	)(context);
};
const removedPerson: Change = async (context) => {
	await linked(context);
	await removeWithoutCancelling(context.setup, {
		groupId: "adopted",
		teamId: "team-unrostered",
		identityId: "identity-normal",
	});
};

/** A removal that was lifted long before the invitation. */
const liftedRemoval = (group: string, deviceId: string, key: (context: Context) => string) =>
	forced(
		"coordinator_device_removals",
		(context) => `INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, removed_at, lifted_at)
		 VALUES ('old', '${group}', '${deviceId}', '${key(context)}', 'f', '2000-01-01T00:00:00.000Z',
		 '2000-01-02T00:00:00.000Z')`,
	);
const otherText = ({ claimant }: Context) => `${claimant.publicKey} old-laptop`;

const joinRequest = (deviceId: string): Change =>
	forced(
		"coordinator_join_requests",
		(context) => `INSERT INTO coordinator_join_requests
		 (request_id, group_id, device_id, public_key, fingerprint, token, status, created_at)
		 VALUES ('request', 'open', '${deviceId}', '${otherText(context)}', 'f', 't', 'pending', '${AT}')`,
	);

const enrollClaimant =
	(owner?: string): Change =>
	(context) =>
		enroll(context.setup, context.claimant, owner);

interface Attempt {
	readonly attemptId: string;
	readonly identity?: string;
	readonly device?: string;
	readonly finalized?: boolean;
}

/** A link attempt with the claimed key, pending unless finalized. */
const linkAttempt = ({
	attemptId,
	identity = "identity-other",
	device = CLAIMANT,
	finalized = false,
}: Attempt) => {
	const hash = `'${"e".repeat(64)}'`;
	const ended = finalized
		? `'finalized', ${hash}, 'subject-else', ${hash}, 'link', 1`
		: "'pending', NULL, NULL, NULL, NULL, NULL";
	return forced(
		"coordinator_auth_link_attempts",
		(context) => `INSERT INTO coordinator_auth_link_attempts
		 (coordinator_id, attempt_id, identity_id, group_id, device_id, public_key, fingerprint, issuer,
		  auth_config_revision, runtime_verifier_hash, loopback_redirect, state, browser_transaction_hash,
		  account_subject, completion_secret_hash, link_id, finalized_at_ms, created_at_ms,
		  expires_at_ms, authority_kind)
		 VALUES ('coordinator', '${attemptId}', '${identity}', 'adopted', '${device}',
		  '${context.claimant.publicKey}', '${"b".repeat(64)}', 'https://accounts.google.com',
		  '${"a".repeat(64)}', '${"c".repeat(64)}', 'http://127.0.0.1/', ${ended}, 0, 600000,
		  'device_claim')`,
	);
};
const INVITE_ATTEMPT = `invite-link:${"d".repeat(64)}`;

/** The claimed key as another device recorded it, in other text that nothing else covers. */
const elsewhere = (table: string, columns: string, values: (context: Context) => string) =>
	forced(table, (context) => `INSERT INTO ${table} (${columns}) VALUES (${values(context)})`);
const inventory = elsewhere(
	"coordinator_project_inventory",
	"group_id, device_id, enrollment_created_at, public_key, projects_json",
	(context) => `'open', 'device-old', '${AT}', '${otherText(context)}', '[]'`,
);
const acknowledged: Change = async (context) => {
	const keyId = await ed25519KeyId(context.claimant.publicKey);
	// An acknowledgement needs its attachment attempt, which needs an assignment.
	await elsewhere(
		"coordinator_source_attachment_assignments",
		"assignment_id, group_id, source_scope_id, destination_scope_id",
		() => "'assignment', 'open', 'source', 'destination'",
	)(context);
	await elsewhere(
		"coordinator_source_attachment_attempts",
		`attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id,
		 initiator_device_id, approval_json, expires_at_ms, source_generation, state`,
		() =>
			"'attempt', 'assignment', 'open', 'source', 'destination', 'device-old', '{}', 1, 1, 'cancelled'",
	)(context);
	await elsewhere(
		"coordinator_source_attachment_acks",
		"attempt_id, device_id, key_id",
		() => `'attempt', 'device-old', '${keyId}'`,
	)(context);
};
const revokedElsewhere = elsewhere(
	"coordinator_device_revocations",
	`subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
	 evidence_public_key, evidence_fingerprint, created_at`,
	(context) =>
		`'device_id', 'device-old', 'r', 'open', 'device-old', '${otherText(context)}', 'f', '${AT}'`,
);
const signedIn = elsewhere(
	"coordinator_person_invitation_sign_ins",
	`sign_in_id, invitation_id, device_id, public_key, key_fingerprint, device_display_name,
	 browser_start_hash, state, issuer, auth_config_revision, redirect_uri, created_at_ms,
	 expires_at_ms`,
	(context) => `'other-sign-in', '${context.id}', 'device-old', '${otherText(context)}',
	 '${"b".repeat(64)}', 'Old', '${"f".repeat(64)}', 'started', 'https://accounts.google.com',
	 '${"a".repeat(64)}', 'https://example.test/callback', 0, 600000`,
);

/** More key texts than one plan looks up, each on a join request and, if covered, an enrollment. */
const manyKeys =
	({ covered }: { covered: boolean }): Change =>
	async (context) => {
		const numbers = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501)";
		await forced(
			"coordinator_join_requests",
			() => `${numbers}
			 INSERT INTO coordinator_join_requests
			 (request_id, group_id, device_id, public_key, fingerprint, token, status, created_at)
			 SELECT 'many-' || i, 'open', 'many-' || i, 'key-' || i, 'f', 't', 'denied', '${AT}' FROM n`,
		)(context);
		if (!covered) return;
		await forced(
			"enrolled_devices",
			() => `${numbers}
			 INSERT INTO enrolled_devices
			 (group_id, device_id, public_key, fingerprint, key_id, enabled, created_at)
			 SELECT 'open', 'many-' || i, 'key-' || i, 'f', printf('%064d', i), 1, '${AT}' FROM n`,
		)(context);
	};

/** An active Space of the group, or of another one, that the claimed device is a member of. */
async function membershipOf(context: Context, scopeId: string, group = "adopted") {
	await context.sql(`INSERT INTO coordinator_scopes (scope_id, label, group_id, coordinator_id,
	 created_at, updated_at) VALUES ('${scopeId}', 'Own', '${group}', 'coordinator', '${AT}', '${AT}')`);
	await context.sql(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 VALUES ('${scopeId}', '${CLAIMANT}', 'active', 1, 'coordinator', '${group}', '${AT}')`);
}

const revokeDevice = sql(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint,
 created_at) VALUES ('device_id', '${CLAIMANT}', 'r', 'adopted', '${CLAIMANT}', 'k', 'f', '${AT}')`);

/** An ended connection with no current link left behind. */
const onlyHistory = forced(
	"coordinator_auth_account_connection_history",
	() => `INSERT INTO coordinator_auth_account_connection_history
	 (${CONNECTION_BIRTH_COLUMNS.join(",")}, original_rowid, ended_at_ms, end_attempt_id, signin_floor)
	 SELECT ${CONNECTION_BIRTH_COLUMNS.map((column) => (column === "subject" ? "'subject-new'" : column))},
	 99, created_at_ms, 'earlier', 0 FROM coordinator_auth_account_links`,
);

/**
 * An enrollment from before key IDs, of another device, with the same key in other text. SQLite
 * fills the key ID when it next opens, so it opens here, before anything is compared.
 */
const legacyEnrollment: Change = async (context) => {
	await forced(
		"enrolled_devices",
		() => `INSERT INTO enrolled_devices
		 (group_id, device_id, public_key, fingerprint, enabled, created_at)
		 VALUES ('open', 'device-old', '${otherText(context)}', 'f', 1, '${AT}')`,
	)(context);
	await planning(context, async () => null);
};

/** A device that the connected person removed long ago. The person stays. */
const linkedWithOldDevice: Change = async (context) => {
	await linked(context);
	await forced(
		"coordinator_device_removals",
		() => `INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, identity_id, removed_at)
		 VALUES ('old', 'open', 'device-old', '${newDevice("device-old").publicKey}', 'f',
		 'identity-normal', '2000-01-01T00:00:00.000Z')`,
	)(context);
};

/**
 * A second invitation claimed by another account, as that claim leaves it once its short-lived
 * sign-in row is gone.
 */
const secondClaim =
	(device: (context: Context) => ReturnType<typeof newDevice>): Change =>
	async (context) => {
		const { id, token } = await invite(context.t);
		const pending = await toProvider(context.t, token, device(context));
		expect(await finish(context.t, pending, { sub: "subject-second" })).toMatchObject(WAITING);
		await context.sql(
			`DELETE FROM coordinator_person_invitation_sign_ins WHERE invitation_id = '${id}'`,
		);
	};
const sameKeyElsewhere = secondClaim(({ claimant }) => ({ ...claimant, id: "device-elsewhere" }));

/** What an admin decided about a device when an older Team was set up. */
export const legacyDecision =
	(decision: (context: Context) => object): Change =>
	async (context) => {
		const mine = { device_id: CLAIMANT, identity_id: null, decision: "included", enabled: true };
		const manifest = {
			coordinator_id: "coordinator",
			device_decisions: [{ ...mine, ...decision(context) }],
		};
		await context.sql(`INSERT INTO coordinator_legacy_team_completions
		 (group_id, candidate_ref, manifest_version, manifest_json, completed_at, created_at)
		 VALUES ('open', 'older-team', 1, '${JSON.stringify(manifest)}', '${AT}', '${AT}')`);
	};
const OTHER_PERSON = { identity_id: "identity-other", identity_evidence: "self" };

/** Another device's decision names the Identity that the invited person would get. */
export const legacyIdentity: Change = async (context) => {
	const { identityId } = await planned(context);
	const other = { device_id: "device-old", identity_id: identityId, identity_evidence: "self" };
	await legacyDecision(() => other)(context);
};

const REFUSALS: [string, string, Change][] = [
	[
		"an older Team's review gave another device to the new Identity",
		"device_previously_recorded",
		legacyIdentity,
	],
	[
		"an older Team's review excluded the device",
		"device_previously_recorded",
		legacyDecision(() => ({ decision: "excluded" })),
	],
	[
		"an older Team's review gave the device to somebody",
		"device_previously_recorded",
		legacyDecision(() => OTHER_PERSON),
	],
	[
		"an older Team's review gave the key to somebody under another device ID",
		"device_previously_recorded",
		legacyDecision(({ claimant }) => ({
			...OTHER_PERSON,
			device_id: "device-old",
			key_fingerprint: fingerprintPublicKey(claimant.publicKey),
		})),
	],
	["a connected person removed an old device", "account_already_linked", linkedWithOldDevice],
	[
		"another claim holds the key for another device",
		"device_previously_recorded",
		sameKeyElsewhere,
	],
	[
		"another device left an unfinished invitation attempt with the key",
		"device_previously_recorded",
		linkAttempt({ attemptId: INVITE_ATTEMPT, device: "device-old" }),
	],
	[
		"an invitation attempt on this device finished",
		"device_previously_recorded",
		linkAttempt({ attemptId: INVITE_ATTEMPT, finalized: true }),
	],
	["another device's inventory has the key", "device_previously_recorded", inventory],
	["another device acknowledged with the key", "device_previously_recorded", acknowledged],
	["a block of another device shows the key", "device_previously_recorded", revokedElsewhere],
	["another device signed in with the key", "device_previously_recorded", signedIn],
	["too many old keys can't be checked", "device_history_unverified", manyKeys({ covered: false })],
	["only history names the account", "account_previously_linked", onlyHistory],
	["a legacy enrollment has the key", "device_not_eligible", legacyEnrollment],
	[
		"an old removal's key can't be read",
		"device_history_unverified",
		liftedRemoval("open", "device-old", () => "ssh-ed25519 AAAA"),
	],
	["the account is connected", "account_already_linked", linked],
	["the account was connected", "account_previously_linked", disconnected],
	["the account's person was removed", "account_belongs_to_removed_person", removedPerson],
	[
		"a removal was lifted",
		"device_previously_removed",
		liftedRemoval("adopted", CLAIMANT, () => "k"),
	],
	[
		"another group removed the same key in other text",
		"device_previously_removed",
		liftedRemoval("open", "device-old", otherText),
	],
	[
		"another device asked to join with the key",
		"device_previously_recorded",
		joinRequest("device-old"),
	],
	[
		"an attempt named an owner",
		"device_previously_recorded",
		linkAttempt({ attemptId: "earlier" }),
	],
	[
		"a device that isn't enrolled is still a member of a Space",
		"device_previously_recorded",
		(context) => membershipOf(context, "space-other"),
	],
	...["group_id = 'open'", "coordinator_id = 'other'", "manifest_hash = 'other'"].map(
		(source): [string, string, Change] => [
			`the enrolled device has a membership with ${source}, unlike its Space`,
			"device_previously_recorded",
			async (context) => {
				await enrollClaimant()(context);
				await membershipOf(context, "space-other");
				await context.sql(`UPDATE coordinator_scope_memberships SET ${source}
				 WHERE device_id = '${CLAIMANT}'`);
			},
		],
	),
	[
		"the enrolled device's membership is older than its Space's current one",
		"device_previously_recorded",
		async (context) => {
			await enrollClaimant()(context);
			await membershipOf(context, "space-other");
			await context.sql(
				"UPDATE coordinator_scopes SET membership_epoch = 2 WHERE scope_id = 'space-other'",
			);
		},
	],
	[
		"the enrolled device is a member of another group's Space",
		"device_previously_recorded",
		async (context) => {
			await enrollClaimant()(context);
			await membershipOf(context, "space-other", "open");
		},
	],
	["the device has an owner", "device_not_eligible", enrollClaimant("identity-other")],
	["the device is blocked", "device_removed_or_blocked", revokeDevice],
	[
		"the admin is disabled",
		"signer_not_current",
		sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-admin'"),
	],
	[
		"saving would give another person access",
		"approval_would_change_others",
		sql("DELETE FROM coordinator_scope_memberships"),
	],
];

/** Each lands after the plan, and has to stop the write that would use it. */
const DRIFT: [string, Change][] = [
	["an older Team's review", legacyDecision(() => ({ decision: "excluded" }))],
	["another claim holding the key", (context) => sameKeyElsewhere(context)],
	["the Team's revision", sql("UPDATE coordinator_teams SET revision = revision + 1")],
	["the device mode", sql("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'")],
	[
		"a Space's audience",
		sql(`INSERT INTO coordinator_space_audience_entries
		 VALUES ('${SPACE}', 'identity', 'identity-other', NULL, NULL)`),
	],
	["a membership", sql("UPDATE coordinator_scope_memberships SET status = 'revoked'")],
	[
		"a filed Project",
		sql(`INSERT INTO coordinator_project_spaces
		 VALUES ('adopted', 'project', '${SPACE}', '[]', 1, '${AT}')`),
	],
	["a block", revokeDevice],
	["a lifted removal", liftedRemoval("adopted", CLAIMANT, () => "k")],
	["the account gaining a connection", linked],
	["the key gaining an owner", (context) => bind(context.setup, context.claimant, "identity-new")],
	["another device recording the key", joinRequest("device-old")],
	["an active membership of the device", (context) => membershipOf(context, "space-other")],
];

function registerPlan(run: Run) {
	it("shows only the claimed device gaining, names one Identity, and writes nothing", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const before = await everything(context);
			const first = await planned(context);
			expect(first).toMatchObject({
				destinationKind: "team",
				device: { deviceName: "Laptop" },
				plan: {
					addedIdentityIds: [first.identityId],
					contents: { deviceChoices: [], deviceMode: "person_all_devices" },
					spaces: [{ scopeId: SPACE, gains: [CLAIMANT], loses: [], unchanged: ["device-other"] }],
				},
				reviewedProjects: [{ scopeId: SPACE, projects: [] }],
			});
			const again = await planned(context);
			expect([again.identityId, again.digest]).toEqual([first.identityId, first.digest]);
			await planning(context, (_planner, write) => write(first.guards));
			expect(await everything(context)).toEqual(before);
		}));

	it("keeps Reviewed devices only, with no review of its own", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await context.sql("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
			await context.sql(`INSERT INTO coordinator_team_device_choices
			 SELECT '${TEAM}', device_id, 'binding-device-other', fingerprint, 'included'
			 FROM enrolled_devices WHERE device_id = 'device-other'`);
			const result = await planned(context);
			expect(result.plan.spaces).toMatchObject([{ gains: [], loses: [] }]);
			expect(result.plan.contents.deviceChoices.map(({ deviceId }) => deviceId)).toEqual([
				"device-other",
			]);
		}));
}

function registerEnrolledDevice(run: Run) {
	it("doesn't count an owner that another device only guessed, or another coordinator's review", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { digest } = await planned(context);
			await legacyDecision(() => ({ ...OTHER_PERSON, identity_evidence: "label" }))(context);
			expect((await planned(context)).digest).toBe(digest);
			await context.sql(`UPDATE coordinator_legacy_team_completions SET manifest_json =
			 '{"coordinator_id":"other","device_decisions":[{"device_id":"${CLAIMANT}","decision":"excluded"}]}'`);
			expect((await planned(context)).digest).toBe(digest);
		}));

	it("shows the Spaces that an enrolled device without an owner already uses", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			expect(await planned(context)).toMatchObject({ currentSpaces: [] });
			await enrollClaimant()(context);
			const before = await planned(context);
			await membershipOf(context, "space-other");
			const shown = await planned(context);
			expect(shown.currentSpaces).toEqual([{ scopeId: "space-other", archived: false }]);
			// The Team's own change stays the same, so only the review of the device's access differs.
			expect(shown.plan.digest).toBe(before.plan.digest);
			expect(shown.digest).not.toBe(before.digest);
			await context.sql(
				"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = 'space-other'",
			);
			const archived = await planned(context);
			expect(archived.currentSpaces).toEqual([{ scopeId: "space-other", archived: true }]);
			expect(archived.digest).not.toBe(shown.digest);
			await expect(planning(context, (_planner, write) => write(shown.guards))).rejects.toThrow(
				"auth_snapshot_changed",
			);
		}));

	it("shows an older membership that names no source", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await enrollClaimant()(context);
			await membershipOf(context, "space-other");
			await context.sql(`UPDATE coordinator_scope_memberships
			 SET group_id = NULL, coordinator_id = NULL WHERE device_id = '${CLAIMANT}'`);
			expect((await planned(context)).currentSpaces).toMatchObject([{ scopeId: "space-other" }]);
		}));

	it("accepts the claimed device's exact unowned enrollment, and this completion's attempt", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await enrollClaimant()(context);
			const result = await planned(context);
			expect(result.plan.spaces).toMatchObject([{ gains: [CLAIMANT] }]);
			const own = { attemptId: INVITE_ATTEMPT, identity: result.identityId };
			await linkAttempt(own)(context);
			expect((await planned(context)).digest).toBe(result.digest);
		}));
}

/** The changes in `DRIFT` that leave something to approve, which then needs approving again. */
const REPLANNED = DRIFT.filter(([name]) =>
	["the Team's revision", "a Space's audience", "a membership", "a filed Project"].includes(name),
);

function registerStaleDigest(run: Run) {
	it.each(REPLANNED)("gives another digest after a change to %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { digest } = await planned(context);
			await change(context);
			expect((await planned(context)).digest).not.toBe(digest);
		}),
	);
}

/** Each leaves the claim as approvable as before. */
const HARMLESS: [string, Change][] = [
	["another claim with its own key", secondClaim(() => newDevice("device-unrelated"))],
	["another claim by this same device", secondClaim(({ claimant }) => claimant)],
	[
		"an earlier invitation left an unfinished attempt on this device",
		linkAttempt({ attemptId: INVITE_ATTEMPT, identity: "identity-invited-earlier" }),
	],
	["canonical records cover many old keys", manyKeys({ covered: true })],
];

function registerHarmless(run: Run) {
	it.each(HARMLESS)("still plans after %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await change(context);
			await planned(context);
		}),
	);
}

function registerRefusals(run: Run) {
	it.each(REFUSALS)("refuses when %s", (_name, reason, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await change(context);
			const before = await everything(context);
			expect(await plan(context)).toMatchObject({ kind: "refused", reason });
			expect(await everything(context)).toEqual(before);
		}),
	);

	it("refuses a Space invitation, and a Space lost earlier without naming it", () =>
		run(async (setup) => {
			const context = await prepare(setup, lostEarlier(CLAIMANT));
			const space = await plan(context, { destinationKind: "space", destinationId: SPACE });
			expect(space).toMatchObject({ reason: "space_approval_unsupported" });
			const lost = await plan(context);
			expect(lost).toMatchObject({ reason: "space_access_not_restored" });
			expect(Object.keys(lost).sort()).toEqual(["kind", "message", "reason"]);
			expect(JSON.stringify(lost)).not.toContain(SPACE);
		}));
}

function registerDrift(run: Run) {
	it.each(DRIFT)("aborts a write after a change to %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { guards } = await planned(context);
			await change(context);
			await expect(planning(context, (_planner, write) => write(guards))).rejects.toThrow(
				"auth_snapshot_changed",
			);
		}),
	);
}

function registerTooLarge(run: Run) {
	it("refuses a plan with more Projects in one Space than D1 can check", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const file = (from: number, to: number) =>
				context.sql(`INSERT INTO coordinator_project_spaces (group_id, project_name, scope_id,
				 approved_remotes_json, revision, updated_at)
				 WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
				 SELECT 'adopted', printf('%0250d', i), '${SPACE}', '[]', 1, '${AT}' FROM n`);
			await file(1, 5_000);
			expect(await plan(context)).toMatchObject({ kind: "planned" });
			await file(5_001, 5_600);
			expect(await plan(context)).toMatchObject({
				reason: "approval_too_large",
				message: expect.stringContaining("Take Projects or devices out of the Team's Spaces"),
			});
		}));
}

export function registerFirstTimeInvitationPlanTests(run: Run) {
	registerTooLarge(run);
	registerPlan(run);
	registerEnrolledDevice(run);
	registerStaleDigest(run);
	registerHarmless(run);
	registerRefusals(run);
	registerDrift(run);
}
