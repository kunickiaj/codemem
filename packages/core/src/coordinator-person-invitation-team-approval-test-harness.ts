/**
 * An admin's approval of a linked person's Team invitation, on both coordinator stores. Each case
 * runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import {
	finish,
	linkAccountForSignIn,
	toProvider,
	WAITING,
} from "./coordinator-person-invitation-claim-test-harness.js";
import { PERSON_INVITATION_SEED } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type App,
	invite,
	newDevice,
	removeWithoutCancelling,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	type PersonTeamApprovalCommit,
	type PersonTeamApprovalOperations,
	type PersonTeamApprovalRequest,
	personTeamApprovalOperations,
} from "./coordinator-person-invitation-team-approval.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

/** The Identity that the harness's account link ceremony links "subject-linked-normal" to. */
const PERSON = "identity-normal";
const OTHER = "identity-other";
const TEAM = "team-adopted";
const SPACE = "space-active";
/** A Space of the group that the Team doesn't reach. */
const ELSEWHERE = "space-unmanaged";
const AT = "2026-01-01T00:00:00.000Z";

export interface Context {
	readonly token: string;
	readonly setup: Setup;
	readonly t: App;
	readonly admin: ReturnType<typeof newDevice>;
	readonly claimant: ReturnType<typeof newDevice>;
	readonly id: string;
	readonly request: PersonTeamApprovalRequest;
	sql(statement: string): Promise<Record<string, unknown>[]>;
	approvals<T>(use: (operations: PersonTeamApprovalOperations) => Promise<T>): Promise<T>;
}

export async function withStore<T>(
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

export async function enroll(setup: Setup, deviceId: string, identityId: string | null) {
	const device = newDevice(deviceId);
	const { publicKey } = device;
	await withStore(setup, (store) =>
		store.enrollDevice("adopted", {
			deviceId,
			publicKey,
			fingerprint: fingerprintPublicKey(publicKey),
		}),
	);
	if (!identityId) return device;
	await setup.query(
		`UPDATE enrolled_devices SET identity_id = '${identityId}' WHERE device_id = '${deviceId}'`,
	);
	await setup.query(`INSERT INTO coordinator_device_ownership_bindings
	 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
	 VALUES ('${deviceId}', '${await ed25519KeyId(publicKey)}', '${identityId}', 'coordinator',
	 'binding-${deviceId}', 'owner_enrollment', 'source', '${AT}')`);
	return device;
}

export const membership = (setup: Setup, scopeId: string, deviceId: string) =>
	setup.query(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 VALUES ('${scopeId}', '${deviceId}', 'active', 1, 'coordinator', 'adopted', '${AT}')`);

/** A linked person on a known device, and another person who is already on the Team. */
export async function prepare(
	setup: Setup,
	beforeInvitation?: (setup: Setup) => Promise<unknown>,
	destination: { kind: "team" | "space"; id: string } = { kind: "team", id: TEAM },
) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	await linkAccountForSignIn(setup);
	const admin = await enroll(setup, "device-admin", null);
	const claimant = await enroll(setup, "device-claimant", PERSON);
	await enroll(setup, "device-second", PERSON);
	await enroll(setup, "device-other", OTHER);
	await setup.query(`INSERT INTO coordinator_team_members VALUES ('${TEAM}', '${OTHER}')`);
	await setup.query(
		`INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', '${TEAM}', NULL, NULL)`,
	);
	await membership(setup, SPACE, "device-other");
	await beforeInvitation?.(setup);
	const t = await personSignInApp(setup.storeFactory);
	const { id, token } = await invite(t, 3_600_000, destination);
	const pending = await toProvider(t, token, claimant);
	expect(await finish(t, pending, { sub: "subject-linked-normal" })).toMatchObject(WAITING);
	const request: PersonTeamApprovalRequest = {
		groupId: "adopted",
		invitationId: id,
		destinationKind: destination.kind,
		destinationId: destination.id,
		signedBy: { deviceId: admin.id, publicKey: admin.publicKey },
		config: {
			coordinatorId: "coordinator",
			issuer: "https://accounts.google.com",
			revision: "a".repeat(64),
		},
	};
	const context: Context = {
		setup,
		t,
		admin,
		claimant,
		id,
		token,
		request,
		sql: (statement) => setup.query(statement),
		approvals: (use) =>
			withStore(setup, (store) => {
				if (!store.personTeamApprovals) throw new Error("The store has no Team approvals");
				return use(store.personTeamApprovals);
			}),
	};
	return context;
}

export async function reviewed({ approvals, request }: Context): Promise<PersonTeamApprovalCommit> {
	const preview = await approvals((operations) => operations.preview(request));
	if (preview.kind !== "preview") throw new Error(`refused: ${preview.reason}`);
	const { digest, reviewedProjects } = preview;
	return { ...request, digest, reviewedProjects, adminDevicesUpgraded: true };
}

export const WRITTEN = [
	"coordinator_teams",
	"coordinator_team_members",
	"coordinator_team_device_choices",
	"coordinator_team_membership_events",
	"coordinator_team_member_removals",
	"coordinator_scope_memberships",
	"coordinator_scope_membership_effect_receipts",
	"coordinator_scope_membership_audit_log",
	"coordinator_access_commits",
	"coordinator_person_invitations",
	"coordinator_person_invitation_sign_ins",
	"coordinator_space_audience_entries",
];
export const stored = ({ sql }: Context) =>
	Promise.all(WRITTEN.map((table) => sql(`SELECT * FROM ${table} ORDER BY rowid`)));

/** Commits what was reviewed, expects this refusal, and expects nothing written. */
async function expectRefused(context: Context, commit: PersonTeamApprovalCommit, reason: string) {
	const before = await stored(context);
	expect(await context.approvals((operations) => operations.commit(commit))).toMatchObject({
		kind: "refused",
		reason,
	});
	expect(await stored(context)).toEqual(before);
}

const memberships = async ({ sql }: Context) =>
	(
		await sql(
			"SELECT scope_id, device_id, status FROM coordinator_scope_memberships ORDER BY scope_id, device_id",
		)
	).map((found) => Object.values(found).join(" "));

async function checkApproval(context: Context) {
	const { approvals, request, sql, id, setup } = context;
	const links = () => sql("SELECT * FROM coordinator_auth_account_links");
	const owned = () => sql("SELECT * FROM coordinator_device_ownership_bindings");
	const enrolled = () => sql("SELECT * FROM enrolled_devices ORDER BY device_id");
	const before = await Promise.all([links(), owned(), enrolled(), stored(context)]);
	const preview = await approvals((operations) => operations.preview(request));
	expect(preview).toMatchObject({
		kind: "preview",
		identityId: PERSON,
		device: { deviceName: "Laptop" },
		plan: {
			contents: { memberIdentityIds: [PERSON, OTHER], deviceMode: "person_all_devices" },
			spaces: [
				{
					scopeId: SPACE,
					gains: ["device-claimant", "device-second"],
					loses: [],
					unchanged: ["device-other"],
				},
			],
		},
		reviewedProjects: [{ scopeId: SPACE, projects: [] }],
	});
	expect(await stored(context)).toEqual(before[3]);
	const commit = await reviewed(context);
	const result = await approvals((operations) => operations.commit(commit));
	expect(result).toMatchObject({ kind: "approved", identityId: PERSON });
	if (result.kind !== "approved") return;
	expect(await memberships(context)).toEqual(
		["device-claimant", "device-other", "device-second"].map((d) => `${SPACE} ${d} active`),
	);
	const approved = await row(setup.query, id);
	expect(approved).toMatchObject({
		state: "approved",
		approval_commit_id: result.commitId,
		approved_identity_id: PERSON,
		intended_email: null,
		token_ciphertext: null,
		claim_email: null,
		claim_subject: null,
		claim_public_key: null,
		claim_identity_id: null,
	});
	expect(await sql("SELECT * FROM coordinator_person_invitation_sign_ins")).toEqual([]);
	expect(await Promise.all([links(), owned(), enrolled()])).toEqual(before.slice(0, 3));
	await expectRefused(context, commit, "claim_not_approvable");
}

const removeFrom = (teamId: string, identityId: string, groupId = "adopted") => {
	return (setup: Setup) => removeWithoutCancelling(setup, { groupId, teamId, identityId });
};

/** A real direct revoke of a membership in a Space that the Team doesn't reach. */
const revoke =
	(deviceId: string, scopeId = ELSEWHERE) =>
	(setup: Setup) =>
		withStore(setup, (store) =>
			store.revokeScopeMembership({ effectId: `end-${deviceId}`, scopeId, deviceId }),
		);
const endAccess = (deviceId: string) => async (setup: Setup) => {
	await membership(setup, ELSEWHERE, deviceId);
	await revoke(deviceId)(setup);
};

type Change = (setup: Setup, context: Context) => Promise<unknown>;

/** A device removal of another device ID, with no canonical key ID, made now and still active. */
const removal =
	(publicKey: (context: Context) => string): Change =>
	(setup, context) =>
		setup.query(`INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, removed_at)
		 VALUES ('r', 'open', 'd', '${publicKey(context)}', 'f', '${new Date().toISOString()}')`);
const anotherKey = () => newDevice("another").publicKey;
const unreadableKey = () => "ssh-ed25519 AAAA";

const sql =
	(statement: string): Change =>
	(setup) =>
		setup.query(statement);

/** Stores what the table's own triggers would refuse. */
export const forced = (table: string, statement: string): Change => {
	return async (setup) => {
		const triggers = await setup.query(
			`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = '${table}'`,
		);
		for (const { name } of triggers) await setup.query(`DROP TRIGGER ${name}`);
		try {
			await setup.query(statement);
		} finally {
			for (const trigger of triggers) await setup.query(String(trigger.sql));
		}
	};
};
const pinned = (assignment: string) =>
	forced(
		"coordinator_person_invitations",
		`UPDATE coordinator_person_invitations SET ${assignment}`,
	);
/** The link's own record of its creation is gone. */
const unproven = forced(
	"coordinator_auth_link_audit_log",
	"DELETE FROM coordinator_auth_link_audit_log",
);
const AS_ANOTHER: Record<string, string> = { identity_id: `'${OTHER}'`, link_id: "'earlier'" };
const linkedElsewhereBefore = forced(
	"coordinator_auth_account_connection_history",
	`INSERT INTO coordinator_auth_account_connection_history (${CONNECTION_BIRTH_COLUMNS.join(",")},
	 original_rowid, ended_at_ms, end_attempt_id, signin_floor)
	 SELECT ${CONNECTION_BIRTH_COLUMNS.map((column) => AS_ANOTHER[column] ?? column).join(",")},
	 99, created_at_ms, 'earlier', 0 FROM coordinator_auth_account_links`,
);

export const cancel: Change = async (_setup, { t, id }) =>
	t.app.request(`${SIGN_IN_ORIGIN}/v1/admin/person-invitations/cancel`, {
		method: "POST",
		headers: { "X-Codemem-Coordinator-Admin": t.secret },
		body: JSON.stringify({ version: 1, group_id: "adopted", invitation_id: id }),
	});

const REMOVED = "access_removed_after_invitation";
const UNVERIFIED = "coordinator_removal_key_unverified";
const UNLINKED = "account_not_linked";
const STALE = "claim_not_approvable";
export const ENDED = {
	reason: STALE,
	message: "This invitation was cancelled or has expired. Send a new invitation.",
};
const removeAndCancel: Change = (setup) =>
	withStore(setup, (store) =>
		store.recordTeamMemberRemoval({ groupId: "adopted", teamId: TEAM, identityId: PERSON }),
	);
const INELIGIBLE = "device_not_eligible";
const DEVICE = "WHERE device_id = 'device-claimant'";

/** Each lands after the plan was made, inside the write, just before its batch. */
const RACES: [string, string, Change][] = [
	["a removal from the Team", REMOVED, removeFrom(TEAM, PERSON)],
	["a removal from another Team", REMOVED, removeFrom("team-unrostered", PERSON)],
	["ended access of the claimed device", REMOVED, endAccess("device-claimant")],
	[
		"a removal of the same key in other text",
		"device_removed_or_blocked",
		removal(({ claimant }) => `${claimant.publicKey} laptop`),
	],
	["a removal whose key can't be read", UNVERIFIED, removal(unreadableKey)],
	// Refused because it wasn't looked up. A retry, which looks it up, would pass.
	["a removal of another key", "approval_plan_changed", removal(anotherKey)],
	[
		"a block of the claimed device",
		"device_removed_or_blocked",
		sql(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
		 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
		 evidence_fingerprint, created_at)
		 VALUES ('device_id', 'device-claimant', 'r', 'adopted', 'device-claimant', 'k', 'f', '${AT}')`),
	],
	[
		"a disconnected account",
		UNLINKED,
		sql("UPDATE coordinator_auth_account_links SET revoked_at_ms = 2"),
	],
	["a link losing its proof", UNLINKED, unproven],
	["an earlier link to another Identity", UNLINKED, linkedElsewhereBefore],
	["a disabled device", INELIGIBLE, sql(`UPDATE enrolled_devices SET enabled = 0 ${DEVICE}`)],
	[
		"a device that names another owner",
		INELIGIBLE,
		sql(`UPDATE enrolled_devices SET identity_id = '${OTHER}' ${DEVICE}`),
	],
	[
		"a disabled admin",
		"signer_not_current",
		sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-admin'"),
	],
	["a cancellation", STALE, cancel],
	["a removal that cancels the invitation", STALE, removeAndCancel],
	["an archived group", STALE, sql("UPDATE groups SET archived_at = 'then'")],
	["another claimant name", STALE, pinned("claim_display_name = 'Another'")],
	["an unconfirmed claim", STALE, pinned("claim_key_fingerprint = 'plain'")],
	["a claim of the earlier storage version", STALE, pinned("version = 1")],
	[
		"an untrusted history",
		"membership_history_untrusted",
		sql(`CREATE TRIGGER foreign_trigger AFTER INSERT ON coordinator_team_member_removals
		 BEGIN SELECT 1; END`),
	],
];

/** Each happens after the invitation was sent, and concerns somebody or something else. */
const ALLOWED: [string, Change][] = [
	["another person's Team removal", removeFrom(TEAM, "identity-gone")],
	["another person's ended access", endAccess("device-other")],
	["a removal of another readable key with no key ID", removal(anotherKey)],
];

/**
 * Commits with `change` landing inside the write: after the commit's own key lookup, just before
 * its batch. `alone` tells whether the batch's first statement, the authorization, still holds by
 * itself after the change. `events` records the lookups and the write in order.
 */
export function racing<
	Commit extends PersonTeamApprovalRequest = PersonTeamApprovalCommit,
	Result = Awaited<ReturnType<PersonTeamApprovalOperations["commit"]>>,
>(
	{ setup, request }: Context,
	change: () => Promise<unknown>,
	commit: Commit,
	operationsFrom = personTeamApprovalOperations as unknown as (
		backend: never,
		invitations: never,
	) => { commit(commit: Commit): Promise<Result> },
) {
	return withStore(setup, async (store) => {
		const invitations = store.personInvitations;
		if (!invitations) throw new Error("The store has no person invitations");
		const ledger = invitations.storage().backend;
		const readBatch = async <T>(statements: AuthLinkStatement[]) => {
			const results = await ledger.batch(statements.map((s) => ({ ...s, read: true })));
			return results.map((result) => (result as { results: T[] }).results);
		};
		let alone: "held" | "aborted" | undefined;
		const events: string[] = [];
		const watched = {
			storage: () => {
				const storage = invitations.storage();
				const batch: typeof ledger.batch = (statements) => {
					if (statements.some(({ sql }) => sql.includes("json_group_array(public_key)")))
						events.push("lookup");
					return ledger.batch(statements);
				};
				return { ...storage, backend: { ...ledger, batch } };
			},
		};
		const backend = {
			first: async <T>(statement: AuthLinkStatement) =>
				(await readBatch<T>([statement]))[0]?.[0] ?? null,
			all: async () => ({ results: [] }),
			readBatch,
			batch: async (statements: AuthLinkStatement[]) => {
				await change();
				events.push("changed", "write");
				alone = await ledger.batch(statements.slice(0, 1)).then(
					() => "held" as const,
					() => "aborted" as const,
				);
				return ledger.batch(statements) as Promise<never>;
			},
		};
		const result = await operationsFrom(backend as never, watched as never).commit({
			...commit,
			...request,
		});
		return { ...result, alone, events };
	});
}

const approve = async (context: Context) => {
	const commit = await reviewed(context);
	return context.approvals((operations) => operations.commit(commit));
};

function registerRefusals(run: Run) {
	it.each(RACES)("writes nothing when %s lands inside the write", (_name, reason, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			let after: unknown;
			const result = await racing(
				context,
				async () => {
					await change(setup, context);
					after = await stored(context);
				},
				commit,
			);
			expect(result).toMatchObject({ kind: "refused", reason, alone: "aborted" });
			expect(await stored(context)).toEqual(after);
		}),
	);

	it.each(ALLOWED)("still approves after %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await change(setup, context);
			expect(await approve(context)).toMatchObject({ kind: "approved" });
		}),
	);

	it.each<[string, string, Change]>([
		[
			"saving the roster would give another person access",
			"approval_would_change_others",
			sql("DELETE FROM coordinator_scope_memberships"),
		],
		[
			"what was reviewed has changed",
			"approval_plan_changed",
			sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-second'"),
		],
	])("writes nothing when %s", (_name, reason, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			await change(setup, context);
			await expectRefused(context, commit, reason);
		}),
	);
}

function registerEligibility(run: Run) {
	it("adds the linked person to the Team once, keeping only the receipt", () =>
		run(async (setup) => checkApproval(await prepare(setup))));

	it("ignores older removals elsewhere, and needs the reviewed Projects", () =>
		run(async (setup) => {
			const context = await prepare(setup, async () => {
				await removeFrom("team-unrostered", PERSON)(setup);
				await endAccess("device-claimant")(setup);
			});
			const commit = await reviewed(context);
			const unreviewed = { ...commit, reviewedProjects: [] };
			await expectRefused(context, unreviewed, "audience_projects_changed");
			expect(await approve(context)).toMatchObject({ kind: "approved" });
		}));
}

function registerRefusalReasons(run: Run) {
	it("looks up keys at commit, and a removal made after that lookup changes nothing", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			const before = await stored(context);
			const late = () => removal(anotherKey)(setup, context);
			expect(await racing(context, late, commit)).toMatchObject({
				kind: "refused",
				reason: "approval_plan_changed",
				alone: "aborted",
				events: ["lookup", "changed", "write", "lookup"],
			});
			expect(await stored(context)).toEqual(before);
			expect(await row(setup.query, context.id)).toMatchObject({
				state: "claimed",
				claim_public_key: context.claimant.publicKey,
			});
			// The preview never saw this removal, so the retry passes on the commit's own lookup.
			expect(await context.approvals((operations) => operations.commit(commit))).toMatchObject({
				kind: "approved",
			});
		}));

	it("blames the coordinator, not this device, for a removal key it can't verify", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await removal(unreadableKey)(setup, context);
			// Access that ended since would ask for a new invitation, which can't clear this.
			await endAccess("device-claimant")(setup);
			const { approvals, request } = context;
			expect(await approvals((operations) => operations.preview(request))).toEqual({
				kind: "refused",
				reason: UNVERIFIED,
				message:
					"Approval is unavailable because the coordinator could not verify a key on an active device removal. Contact the coordinator operator. A new invitation will not clear the removal.",
			});
		}));
}

function registerRemovalReasons(run: Run) {
	it("refuses anyone removed from the Team before the invitation", () =>
		run(async (setup) => {
			const context = await prepare(setup, removeFrom(TEAM, PERSON));
			const { approvals, request } = context;
			expect(await approvals((operations) => operations.preview(request))).toEqual({
				kind: "refused",
				reason: "member_removed",
			});
		}));

	it("says why a Space, new settings, a removal or a claim with no Identity refuses", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const preview = (change: Partial<PersonTeamApprovalRequest> = {}) =>
				context.approvals((operations) => operations.preview({ ...context.request, ...change }));
			expect(await preview({ destinationKind: "space", destinationId: SPACE })).toEqual({
				kind: "refused",
				reason: "space_approval_unsupported",
				message: "Space invitations can't be approved yet.",
			});
			const config = { ...context.request.config, revision: "b".repeat(64) };
			expect(await preview({ config })).toMatchObject({ reason: "sign_in_settings_changed" });
			await removeFrom(TEAM, PERSON)(setup);
			expect(await preview()).toEqual({
				kind: "refused",
				reason: REMOVED,
				message: "Access was removed after this invitation was sent. Send a new invitation.",
			});
			// The missing Identity is reported before anything about removals.
			await pinned("claim_identity_id = NULL")(setup, context);
			expect(await preview()).toMatchObject({ reason: UNLINKED });
		}));
}

/** Each is made after the invitation, stays active, and ends Space access as it goes. */
const ACTIVE_REMOVALS: [string, Change][] = [
	[
		"device",
		(setup) => withStore(setup, (store) => store.removeDevice("adopted", "device-claimant")),
	],
	[
		"key",
		async (setup, context) => {
			await removal(({ claimant }) => claimant.publicKey)(setup, context);
			await revoke("device-claimant")(setup);
		},
	],
];

function registerActiveRemovals(run: Run) {
	it.each(ACTIVE_REMOVALS)(
		"reports an active removal of the claimed %s, and asks for no new invitation",
		(_subject, remove) =>
			run(async (setup) => {
				const context = await prepare(setup, () => membership(setup, ELSEWHERE, "device-claimant"));
				const commit = await reviewed(context);
				await remove(setup, context);
				expect(
					await context.sql(`SELECT 1 FROM coordinator_scope_membership_audit_log
					 WHERE device_id = 'device-claimant' AND action IS NOT 'grant'`),
				).not.toEqual([]);
				const before = await stored(context);
				const refusal = { kind: "refused", reason: "device_removed_or_blocked" };
				const { approvals, request } = context;
				expect(await approvals((operations) => operations.preview(request))).toEqual(refusal);
				expect(await approvals((operations) => operations.commit(commit))).toEqual(refusal);
				expect(await stored(context)).toEqual(before);
			}),
	);
}

/** The device had direct access to the Team's Space, and lost it before the invitation. */
export const lostEarlier = (deviceId: string) => async (setup: Setup) => {
	await membership(setup, SPACE, deviceId);
	await revoke(deviceId, SPACE)(setup);
};

export const NOT_RESTORED = {
	kind: "refused",
	reason: "space_access_not_restored",
	message:
		"A device previously lost access to a Space this Team shares. Cancel this invitation, then add the person from the Team roster and review the Space access to restore.",
};

/** Previews, then commits what the preview gave, or a made-up review when it refused. */
export async function attempt({ approvals, request }: Context) {
	const preview = await approvals((operations) => operations.preview(request));
	const { digest, reviewedProjects } =
		preview.kind === "preview" ? preview : { digest: "0".repeat(64), reviewedProjects: [] };
	const commit = { ...request, digest, reviewedProjects, adminDevicesUpgraded: true };
	return { preview, commit: await approvals((operations) => operations.commit(commit)) };
}

/** An admin's reviewed save of the Team roster, adding the person and giving the Space back. */
async function restoreFromRoster({ setup, request }: Context, deviceId: string) {
	return withStore(setup, async (store) => {
		const rosters = store.teamRosters;
		if (!rosters) throw new Error("The store has no Team rosters");
		const target = { groupId: request.groupId, teamId: TEAM };
		const view = await rosters.read(target);
		if (view.kind !== "roster" || !view.contents) throw new Error("The Team has no roster");
		const memberIdentityIds = [...view.contents.memberIdentityIds, PERSON];
		const edit = {
			...target,
			revision: view.revision,
			contents: { ...view.contents, memberIdentityIds },
			returning: [{ scopeId: SPACE, deviceId }],
		};
		const plan = await rosters.preview(edit);
		if (plan.kind !== "plan") throw new Error(`refused: ${plan.reason}`);
		const scopeIds = plan.spaces.map(({ scopeId }) => scopeId);
		const reviewedProjects = await rosters.filedProjects(request.groupId, scopeIds);
		const { digest } = plan;
		const { signedBy } = request;
		const review = { digest, signedBy, reviewedProjects, adminDevicesUpgraded: true };
		expect(await rosters.commit({ ...edit, ...review })).toMatchObject({ kind: "committed" });
		return plan.spaces;
	});
}

const spaceMembership = async ({ sql }: Context, deviceId: string) =>
	(
		await sql(`SELECT status, membership_epoch FROM coordinator_scope_memberships
		 WHERE scope_id = '${SPACE}' AND device_id = '${deviceId}'`)
	)[0] as { status: string; membership_epoch: number };

/** The admin ends the invitation first, so that it can't stay open after the roster save. */
async function cancelThenRestore(context: Context, deviceId: string) {
	const { setup, id, claimant } = context;
	const response = await cancel(setup, context);
	expect((response as Response).status).toBe(200);
	expect(await row(setup.query, id)).toMatchObject({
		state: "cancelled",
		claim_subject: null,
		claim_email: null,
		claim_public_key: null,
		claim_identity_id: null,
		claim_device_id: null,
	});
	const ended = await spaceMembership(context, deviceId);
	const spaces = await restoreFromRoster(context, deviceId);
	expect(spaces).toMatchObject([{ gains: expect.arrayContaining([claimant.id, deviceId]) }]);
	expect(spaces[0]?.returning).toMatchObject([
		{ deviceId, identityId: PERSON, endedAt: expect.any(String), removal: null, teamRemovals: [] },
	]);
	const restored = await spaceMembership(context, deviceId);
	expect(restored.status).toBe("active");
	expect(restored.membership_epoch).toBeGreaterThan(ended.membership_epoch);
	expect(
		await context.sql(`SELECT action, previous_status FROM coordinator_scope_membership_audit_log
		 WHERE scope_id = '${SPACE}' AND device_id = '${deviceId}' ORDER BY event_id DESC LIMIT 1`),
	).toEqual([{ action: "grant", previous_status: "revoked" }]);
}

const reviewedOnly = async (setup: Setup) => {
	await setup.query("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
	await choose("device-other", "included")(setup);
};
const choose = (deviceId: string, decision: string) => (setup: Setup) =>
	setup.query(`INSERT INTO coordinator_team_device_choices
	 SELECT '${TEAM}', device_id, 'binding-${deviceId}', fingerprint, '${decision}'
	 FROM enrolled_devices WHERE device_id = '${deviceId}'`);

/** Each lost the Space before the invitation, and the Team wouldn't give it to the person. */
const NOT_OWED: [string, string, (setup: Setup) => Promise<unknown>][] = [
	["another person's device", "device-other", async () => {}],
	["a device the Team excludes", "device-second", choose("device-second", "excluded")],
	["a device the Team hasn't reviewed", "device-second", reviewedOnly],
	[
		"a disabled device",
		"device-second",
		(setup) =>
			setup.query("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-second'"),
	],
];

const LONG_AGO = `created_at = '2001-01-01T00:00:00.000Z', expires_at = '2001-01-02T00:00:00.000Z'`;

/** Whether a new invitation helps, for refusals with the same reason. */
const STALE_CLAIMS: [string, boolean, Change][] = [
	["an admin cancelled it", true, cancel],
	["a removal cancelled it", true, removeAndCancel],
	["it has expired", true, pinned(LONG_AGO)],
	["it is already approved", false, (_setup, context) => approve(context)],
	["its claim isn't confirmed", false, pinned("claim_key_fingerprint = 'plain'")],
];

function registerStaleClaims(run: Run) {
	it.each(STALE_CLAIMS)("when %s, says to send a new invitation: %s", (_name, isEnded, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await change(setup, context);
			const refusal = { kind: "refused", ...(isEnded ? ENDED : { reason: STALE }) };
			expect(await attempt(context)).toEqual({ preview: refusal, commit: refusal });
		}),
	);
}

function registerEarlierAccess(run: Run) {
	it.each(["device-claimant", "device-second"])(
		"refuses while %s would stay without a Space it lost, and recovers by cancelling first",
		(deviceId) =>
			run(async (setup) => {
				const context = await prepare(setup, lostEarlier(deviceId));
				const before = await stored(context);
				const results = await attempt(context);
				expect(await memberships(context)).toContain(`${SPACE} ${deviceId} revoked`);
				expect(results).toEqual({ preview: NOT_RESTORED, commit: NOT_RESTORED });
				expect(await stored(context)).toEqual(before);

				await cancelThenRestore(context, deviceId);
				const gone = { kind: "refused", ...ENDED };
				expect(await attempt(context)).toEqual({ preview: gone, commit: gone });
			}),
	);

	it.each(NOT_OWED)("approves although %s lost the Space earlier", (_name, deviceId, decide) =>
		run(async (setup) => {
			const context = await prepare(setup, async () => {
				if (deviceId !== "device-other") return lostEarlier(deviceId)(setup);
				await revoke(deviceId, SPACE)(setup);
			});
			await decide(setup);
			expect(await approve(context)).toMatchObject({ kind: "approved" });
			expect(await memberships(context)).toContain(`${SPACE} ${deviceId} revoked`);
		}),
	);
}

function registerEffects(run: Run) {
	it("keeps reviewed-devices-only mode, Space denials and choices", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await context.sql("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
			await context.sql(`INSERT INTO coordinator_space_device_denials
			 VALUES ('${SPACE}', 'device-claimant', 'review', 'device-admin', '${AT}')`);
			// The other person's device was reviewed, so the save takes nothing from them.
			const [pin] = await context.sql(
				"SELECT fingerprint FROM enrolled_devices WHERE device_id = 'device-other'",
			);
			await context.sql(`INSERT INTO coordinator_team_device_choices VALUES
			 ('${TEAM}', 'device-other', 'binding-device-other', '${pin?.fingerprint}', 'included')`);
			const choices = () => context.sql("SELECT * FROM coordinator_team_device_choices");
			const before = await choices();
			const commit = await reviewed(context);
			expect(await context.approvals((operations) => operations.commit(commit))).toMatchObject({
				kind: "approved",
			});
			expect(await memberships(context)).toEqual([`${SPACE} device-other active`]);
			expect(await choices()).toEqual(before);
			expect(await context.sql("SELECT device_mode FROM coordinator_teams")).toContainEqual({
				device_mode: "reviewed_allowlist",
			});
		}));

	it("lets a later Team removal win, and can't be replayed over it", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			expect(await context.approvals((operations) => operations.commit(commit))).toMatchObject({
				kind: "approved",
			});
			await removeFrom(TEAM, PERSON)(setup);
			await expectRefused(context, commit, "claim_not_approvable");
			expect(await memberships(context)).toEqual([
				`${SPACE} device-claimant revoked`,
				`${SPACE} device-other active`,
				`${SPACE} device-second revoked`,
			]);
		}));

	it("writes nothing when a part of the batch is lost", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			const before = await stored(context);
			const ignore = (when: string) => () =>
				context.sql(`CREATE TRIGGER lost BEFORE ${when} BEGIN SELECT RAISE(IGNORE); END`);
			expect(
				await racing(context, ignore("UPDATE ON coordinator_person_invitations"), commit),
			).toMatchObject({ kind: "refused" });
			await context.sql("DROP TRIGGER lost");
			expect(await stored(context)).toEqual(before);
			await expect(
				racing(context, ignore("INSERT ON coordinator_scope_memberships"), commit),
			).rejects.toThrow("space_audience_commit_incomplete");
			await context.sql("DROP TRIGGER lost");
			expect(await stored(context)).toEqual(before);
		}));
}

export function registerPersonTeamApprovalTests(run: Run) {
	registerEligibility(run);
	registerRefusalReasons(run);
	registerRemovalReasons(run);
	registerActiveRemovals(run);
	registerStaleClaims(run);
	registerEarlierAccess(run);
	registerEffects(run);
	registerRefusals(run);
}
