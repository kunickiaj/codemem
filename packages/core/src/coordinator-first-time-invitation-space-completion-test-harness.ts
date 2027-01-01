/**
 * Finishing a first-time Space invitation, on both coordinator stores. Each case runs on an empty
 * database: `run` gives it one.
 */
import { expect, it } from "vitest";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	block,
	removePerson,
	returned,
	toProvider,
	webFor,
} from "./coordinator-first-time-invitation-browser-test-harness.js";
import {
	completionFor,
	database,
	growth,
	hashOf,
	secret,
	signed,
	touched,
	WRITE,
} from "./coordinator-first-time-invitation-completion-test-harness.js";
import type { Context } from "./coordinator-first-time-invitation-plan-test-harness.js";
import { firstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import { cancel } from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	claimedSpace,
	spaceRequest,
} from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { firstTimeSignInStorage } from "./coordinator-first-time-invitation-start.js";
import {
	ATTEMPTS,
	attempts,
	begun,
	ORIGIN,
	type Run,
	type Session,
	STORE_CONFIG,
	withStart,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { newDevice, type Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { personInvitationStatus } from "./coordinator-person-invitation-status.js";
import { lostEarlier } from "./coordinator-person-invitation-team-approval-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { planSpaceAudience, readSpaceAudience } from "./coordinator-space-audience-plan.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const SPACE = "space-active";
const CLAIMANT = "device-claimant";
const AT = "2026-01-01T00:00:00.000Z";

/** What the admin review will do, which no route does yet. */
async function approveSpace({ context, backend, storage: [invitations, options] }: Session) {
	const reviews = firstTimeInvitationReviewOperations(backend, invitations, {
		...options,
		enabled: true,
	});
	const shown = await reviews.previewSpace(spaceRequest(context));
	if (shown.kind !== "planned") throw new Error(`refused: ${shown.reason}`);
	const { digest, replaces } = shown;
	const request = { ...spaceRequest(context), digest, replaces, adminDevicesUpgraded: true };
	expect(await reviews.stageSpace(request)).toMatchObject({ kind: "staged" });
	return shown;
}

/** The second sign-in up to the verified account. The browser pages refuse to go further. */
async function signedIn(s: Session) {
	const web = await webFor(s);
	const { client, started } = await begun(s);
	const pending = await toProvider(web, started.attemptId, client);
	const consent = await returned(web, pending);
	return { web, client, started, consent };
}

/** Confirms through the store, in place of the pages that a Space invitation doesn't have yet. */
async function confirmedSpace(s: Session) {
	const { web, client, started } = await signedIn(s);
	const { attemptId } = started;
	const [row] = await s.context.sql(
		`SELECT browser_transaction_hash AS hash FROM ${ATTEMPTS} WHERE attempt_id = '${attemptId}'`,
	);
	const completionSecret = secret();
	const proof = {
		attemptId,
		browserTransactionHash: String(row?.hash),
		completionSecretHash: String(await hashOf(completionSecret)),
	};
	expect(await web.store.confirmAuthLinkAttempt(proof, STORE_CONFIG)).toMatchObject({
		kind: "applied",
	});
	const { runtimeVerifier } = client;
	const unsigned = { invitationId: s.context.id, attemptId, runtimeVerifier, completionSecret };
	const request = await signed(s.context, { ...unsigned, timestampMs: Date.now() });
	return { ...s, request, ...completionFor(s) };
}
type Confirmed = Awaited<ReturnType<typeof confirmedSpace>>;

const approved = (
	run: Run,
	use: (s: Session) => Promise<void>,
	before?: Parameters<typeof claimedSpace>[1],
) =>
	run(async (setup) => {
		const context = await claimedSpace(setup, before);
		const review = async (s: Session) => {
			await approveSpace(s);
			await use(s);
		};
		await withStart(context, review, { approve: false });
	});

const finishing = (run: Run, use: (c: Confirmed) => Promise<void>) =>
	approved(run, async (s) => use(await confirmedSpace(s)));

/** The first answer names the Space. The name is gone when a retry asks. */
const AGAIN = { kind: "joined", teamName: null, access: "all" };
const JOINED = { ...AGAIN, spaceName: "Field notes" };

const ADDED = {
	enrolled_devices: 1,
	coordinator_auth_device_claims: 1,
	coordinator_auth_account_links: 1,
	coordinator_auth_link_audit_log: 1,
	coordinator_device_ownership_bindings: 1,
	coordinator_device_rebind_audit_log: 1,
	coordinator_space_audience_entries: 1,
	coordinator_access_commits: 1,
	coordinator_scope_memberships: 1,
	coordinator_scope_membership_effect_receipts: 1,
	coordinator_scope_membership_audit_log: 1,
	coordinator_person_invitation_sign_ins: -1,
	reviews: -1,
	names: -1,
};
const CHANGED = [
	ATTEMPTS,
	"coordinator_auth_link_profiles",
	"coordinator_managed_scopes",
	"coordinator_person_invitations",
	"coordinator_person_invitation_sign_ins",
	"reviews",
	"names",
];

const identityOf = async (context: Context) =>
	String(
		(await context.sql("SELECT approved_identity_id AS id FROM coordinator_person_invitations"))[0]
			?.id,
	);

async function expectPlanWritten(context: Context) {
	const identityId = await identityOf(context);
	expect(
		await context.sql(`SELECT subject_id FROM coordinator_space_audience_entries
		 WHERE scope_id = '${SPACE}' AND kind = 'identity'`),
	).toEqual([{ subject_id: identityId }]);
	expect(
		await context.sql(`SELECT device_id FROM coordinator_scope_memberships
		 WHERE status = 'active' ORDER BY device_id`),
	).toEqual([{ device_id: CLAIMANT }, { device_id: "device-other" }]);
	expect(
		await context.sql(`SELECT c.kind, c.subject_id, c.signed_by_device_id
		 FROM coordinator_person_invitations p JOIN coordinator_access_commits c
		  ON c.commit_id = p.approval_commit_id`),
	).toEqual([{ kind: "audience_edit", subject_id: SPACE, signed_by_device_id: "device-admin" }]);
}

function registerFinish(run: Run) {
	it("writes the enrollment, the account link and exactly the reviewed Space plan", () =>
		finishing(run, async ({ context, complete, request }) => {
			const before = await database(context);
			expect(await complete(request)).toEqual(JOINED);
			const after = await database(context);
			const tables = [before, after] as Parameters<typeof growth>;
			expect(growth(...tables)).toEqual(ADDED);
			expect(touched(...tables).sort()).toEqual([...CHANGED].sort());
			await expectPlanWritten(context);
		}));

	it("gives the result again after a lost answer, and only reads", () =>
		finishing(run, async (c) => {
			const losing = {
				...c.backend,
				batch: async (statements: AuthLinkStatement[]) => {
					await c.backend.batch(statements);
					throw new Error("connection_lost");
				},
			};
			await expect(completionFor(c, losing).complete(c.request)).rejects.toThrow("connection_lost");
			const after = await database(c.context);
			const refuse = () => Promise.reject(new Error("a retry wrote"));
			const readOnly = { ...c.backend, batch: refuse, run: refuse };
			expect(await completionFor(c, readOnly).complete(c.request)).toEqual(AGAIN);
			expect(await database(c.context)).toEqual(after);
		}));

	it("moves an admin's kept entry on to the Space's new revision", () => {
		const kept = (setup: Setup) =>
			setup.query(`INSERT INTO coordinator_space_audience_entries
			 SELECT '${SPACE}', 'device', device_id, fingerprint, NULL FROM enrolled_devices
			 WHERE device_id = 'device-other'`);
		return approved(
			run,
			async (s) => {
				const c = await confirmedSpace(s);
				await c.context.sql(`INSERT INTO coordinator_kept_access
				 SELECT scope_id, subject_id, 'adopted', 'identity-other', 1, key_fingerprint, NULL, 1,
				  (SELECT revision FROM coordinator_managed_scopes WHERE scope_id = '${SPACE}'),
				  'device-admin', '${AT}' FROM coordinator_space_audience_entries WHERE kind = 'device'`);
				const revisions = () =>
					c.context.sql(`SELECT k.audience_revision - g.revision AS behind
					 FROM coordinator_kept_access k JOIN coordinator_managed_scopes g USING (scope_id)`);
				expect(await revisions()).toEqual([{ behind: 0 }]);
				expect(await c.complete(c.request)).toEqual(JOINED);
				expect(await revisions()).toEqual([{ behind: 0 }]);
			},
			kept,
		);
	});
}

const pages = (run: Run) =>
	it("can't be confirmed in the browser, whose pages say Team", () =>
		approved(run, async (s) => {
			const { consent } = await signedIn(s);
			expect(consent.status).toBe(403);
			expect(consent.body).not.toContain("Team");
			expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
		}));

const sql =
	(statement: string) =>
	({ context }: Session) =>
		context.sql(statement);

type Change = (s: Session) => Promise<unknown>;

/** The approving device is enrolled again under the same ID, with another key. */
async function newAdminKey({ context }: Session) {
	const { publicKey } = newDevice("device-admin");
	const fingerprint = fingerprintPublicKey(publicKey);
	const store = context.setup.storeFactory();
	await store.enrollDevice("adopted", { deviceId: "device-admin", publicKey, fingerprint });
	await store.close();
	expect(
		await context.sql("SELECT public_key FROM enrolled_devices WHERE device_id = 'device-admin'"),
	).toEqual([{ public_key: publicKey }]);
}
const CHANGES: [string, Change, string][] = [
	["the invitation is cancelled", ({ context }) => cancel(context), "unavailable"],
	["the person is removed", ({ context }) => removePerson(context), "unavailable"],
	["the device is blocked", ({ context }) => block(context), "approval_needed"],
	[
		"the Space excludes the device",
		sql(`INSERT INTO coordinator_space_device_denials
		 (scope_id, device_id, source, recorded_by_device_id, recorded_at)
		 VALUES ('${SPACE}', '${CLAIMANT}', 'team_taken_out', 'device-admin', '${AT}')`),
		"approval_needed",
	],
	[
		"the device lost the Space",
		({ context }) => lostEarlier(CLAIMANT)(context.setup),
		"approval_needed",
	],
	[
		"the audience changes",
		sql(`INSERT INTO coordinator_space_audience_entries
		 VALUES ('${SPACE}', 'identity', 'identity-other', NULL, NULL)`),
		"approval_needed",
	],
	[
		"a Project is filed into the Space",
		sql(`INSERT INTO coordinator_project_spaces VALUES
		 ('adopted', 'garden', '${SPACE}', '[]', 1, '${AT}')`),
		"approval_needed",
	],
	[
		"the approving device is turned off",
		sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-admin'"),
		"approval_needed",
	],
	["an admin approves again", (s) => approveSpace(s), "sign_in_again"],
	["the approving device's signing key changes", newAdminKey, "approval_needed"],
];

function registerRaces(run: Run) {
	it.each(CHANGES)("writes nothing when %s just before the write", (_name, change, kind) =>
		finishing(run, async (c) => {
			let changed: unknown;
			c.hooks.before = [
				WRITE,
				async () => {
					await change(c);
					changed = await database(c.context);
				},
			];
			expect(await c.complete(c.request)).toEqual({ kind });
			expect(changed).toBeDefined();
			expect(await database(c.context)).toEqual(changed);
		}),
	);

	it.each(CHANGES)("writes nothing when %s before the request", (_name, change, kind) =>
		finishing(run, async (c) => {
			await change(c);
			const changed = await database(c.context);
			expect(await c.complete(c.request)).toEqual({ kind });
			expect(await database(c.context)).toEqual(changed);
		}),
	);

	it("writes nothing once the sign-in settings have changed", () =>
		finishing(run, async (c) => {
			const before = await database(c.context);
			const config = { ...STORE_CONFIG, revision: "b".repeat(64) };
			const { complete } = completionFor(c, c.backend, config);
			expect(await complete(c.request)).toEqual({ kind: "approval_needed" });
			expect(await database(c.context)).toEqual(before);
		}));
}

/** A real save of the Space's access that takes the person out again. */
async function takeOut({ context, backend, storage: [, options] }: Session) {
	const identityId = await identityOf(context);
	const target = { groupId: "adopted", scopeId: SPACE };
	const atomic = backend as Parameters<typeof commitSpaceAudience>[0];
	const stored = await readSpaceAudience(atomic, target, options);
	if (stored.kind === "refused") throw new Error(stored.reason);
	const entries = stored.entries.filter(
		(entry) => entry.kind !== "identity" || entry.identityId !== identityId,
	);
	const edit = { ...target, revision: stored.revision, entries, returning: [] };
	const planned = await planSpaceAudience(atomic, edit, options);
	if ("kind" in planned) throw new Error(planned.reason);
	const { id: deviceId, publicKey } = context.admin;
	const commit = { ...edit, digest: planned.plan.digest, adminDevicesUpgraded: true };
	const signedBy = { deviceId, publicKey };
	expect(await commitSpaceAudience(atomic, { ...commit, signedBy }, options)).toMatchObject({
		kind: "committed",
	});
}

async function statusOf(s: Session) {
	const [invitations, options] = s.storage;
	const storage = firstTimeSignInStorage(s.backend, invitations, options);
	const { token, claimant } = s.context;
	const proof = { token, deviceId: claimant.id, publicKey: claimant.publicKey };
	const config = { ...STORE_CONFIG, redirectUri: `${ORIGIN}/auth/callback` };
	const request = { ...proof, timestampMs: Date.now() };
	return (await personInvitationStatus(invitations, storage, config, request)).kind;
}

const membership = (assignment: string) =>
	sql(`UPDATE coordinator_scope_memberships SET ${assignment} WHERE device_id = '${CLAIMANT}'`);
const ARCHIVED = sql(
	`UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = '${SPACE}'`,
);
const blockKey: Change = async ({ context }) =>
	context.sql(`INSERT INTO coordinator_device_revocations VALUES ('ed25519_key',
	 '${await ed25519KeyId(context.claimant.publicKey)}', 'r', 'adopted', 'elsewhere', 'k', 'f',
	 NULL, '${AT}')`);
const removal = (device: string, keyId: string | null) =>
	sql(`INSERT INTO coordinator_device_removals
	 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
	 VALUES ('removal', 'elsewhere', '${device}', 'k', 'f', ${keyId ? `'${keyId}'` : "NULL"}, '${AT}')`);
const removeKey: Change = async (s) =>
	removal("elsewhere", await ed25519KeyId(s.context.claimant.publicKey))(s);

/** What ends the asking device's access after it joined. */
const ENDED: [string, Change][] = [
	["the person was taken out of the Space", takeOut],
	["the Space was archived", ARCHIVED],
	[
		"someone else has their place on the Space, though the membership is still there",
		sql(`UPDATE coordinator_space_audience_entries SET subject_id = 'identity-other'
		 WHERE scope_id = '${SPACE}' AND kind = 'identity'`),
	],
	[
		"the Space and the membership moved to another group",
		async (s) => {
			await sql(`UPDATE coordinator_scopes SET group_id = 'elsewhere' WHERE scope_id = '${SPACE}'`)(
				s,
			);
			await membership("group_id = 'elsewhere'")(s);
		},
	],
	[
		"the group was archived",
		sql(`UPDATE "groups" SET archived_at = '${AT}' WHERE group_id = 'adopted'`),
	],
	["the device was blocked", ({ context }) => block(context)],
	["the device's key was blocked", blockKey],
	["the device was removed", removal(CLAIMANT, null)],
	["the device's key was removed", removeKey],
	[
		"the device was turned off",
		sql(`UPDATE enrolled_devices SET enabled = 0 WHERE device_id = '${CLAIMANT}'`),
	],
	["the membership was revoked", membership("status = 'revoked'")],
	["the membership is from before a reset", membership("membership_epoch = -1")],
	["the membership names another source", membership("manifest_hash = 'elsewhere'")],
];

function registerEndedSince(run: Run) {
	it.each(ENDED)("reports no access to a retry or the status check after %s", (_name, end) =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			expect(await statusOf(c)).toBe("joined");
			await end(c);
			expect(await c.complete(c.request)).toEqual({ kind: "joined_but_ended" });
			expect(await statusOf(c)).toBe("unavailable");
		}),
	);
}

export function registerFirstTimeSpaceCompletionTests(run: Run) {
	registerFinish(run);
	pages(run);
	registerRaces(run);
	registerEndedSince(run);
}
