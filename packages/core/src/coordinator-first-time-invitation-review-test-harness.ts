/**
 * The private staged review of a first-time Team invitation, on both coordinator stores. Each case
 * runs on an empty database: `run` gives it one.
 */
import { expect, it, vi } from "vitest";
import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import {
	type Context,
	prepare,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	type FirstTimeInvitationReviewOperations,
	type FirstTimeReviewClaimant,
	firstTimeInvitationReviewOperations,
} from "./coordinator-first-time-invitation-review.js";
import { INVITATION_TEAM_NAME_TABLE } from "./coordinator-invitation-team-name.js";
import { newDevice, type Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { ENDED } from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Statements = Parameters<NonNullable<AuthLinkBackend["batch"]>>[0];

const TABLE = "coordinator_invitation_link_reviews";
const ATTEMPT = `invite-link:${"d".repeat(64)}`;

interface Hooks {
	/** Runs once, just before the batch that would save a review. */
	beforeSave?: () => Promise<unknown>;
	/** Runs once, just before a read review's final check. */
	beforeFinalCheck?: () => Promise<unknown>;
	/** Runs once, just before the cleanup's write. */
	beforeClear?: () => Promise<unknown>;
	/** Loses the answer of a save that went through. */
	loseAnswer?: true;
}

export function hooked(backend: AuthLinkBackend, hooks: Hooks): AuthLinkBackend {
	const once = async (name: "beforeSave" | "beforeFinalCheck" | "beforeClear") => {
		const change = hooks[name];
		delete hooks[name];
		await change?.();
	};
	return {
		...backend,
		batch: async (statements: Statements) => {
			const saves = statements.some(({ sql }) => sql.startsWith("INSERT INTO main."));
			if (saves) await once("beforeSave");
			if (statements.some(({ sql }) => sql.includes(`${TABLE} AS r`))) await once("beforeClear");
			const result = await backend.batch?.(statements);
			if (saves && hooks.loseAnswer) throw new Error("connection_lost");
			return result as unknown[];
		},
		readBatch: async <Row>(statements: Statements) => {
			// The final check of a read holds the review's row guard and the plan's guards.
			const final =
				statements.length > 3 && statements.some(({ sql }) => sql.includes("'approvalId'"));
			if (final) await once("beforeFinalCheck");
			return (await backend.readBatch?.<Row>(statements)) as Row[][];
		},
	};
}

export const reviewing = <T>(
	context: Context,
	use: (operations: FirstTimeInvitationReviewOperations) => Promise<T>,
	hooks: Hooks = {},
) =>
	withPrivateStorage(context, (backend, invitations, options) =>
		use(
			firstTimeInvitationReviewOperations(hooked(backend, hooks), invitations, {
				...options,
				enabled: true,
			}),
		),
	);

export const preview = (context: Context) =>
	reviewing(context, (operations) => operations.preview(context.request));

export async function previewed(context: Context) {
	const result = await preview(context);
	if (result.kind !== "planned") throw new Error(`refused: ${result.reason}`);
	return result;
}

/** Stages what the admin was just shown, unless `seen` says what an admin saw earlier. */
export async function stage(
	context: Context,
	seen?: { digest: string; replaces: string | null; adminDevicesUpgraded?: boolean },
	hooks: Hooks = {},
) {
	const { digest, replaces } = seen ?? (await previewed(context));
	const adminDevicesUpgraded = seen?.adminDevicesUpgraded ?? true;
	return reviewing(
		context,
		(operations) =>
			operations.stage({ ...context.request, digest, replaces, adminDevicesUpgraded }),
		hooks,
	);
}

export async function staged(context: Context) {
	const result = await stage(context);
	if (result.kind !== "staged") throw new Error(`refused: ${result.reason}`);
	return result;
}

async function claimantOf(context: Context): Promise<FirstTimeReviewClaimant> {
	const { groupId, invitationId, config } = context.request;
	const claimant = {
		issuer: "https://accounts.google.com",
		subject: "subject-new",
		deviceId: context.claimant.id,
		publicKey: context.claimant.publicKey,
	};
	return { groupId, invitationId, config, claimant };
}

export async function read(context: Context, wanted?: FirstTimeReviewClaimant, hooks: Hooks = {}) {
	const claim = wanted ?? (await claimantOf(context));
	return reviewing(context, (operations) => operations.read(claim), hooks);
}

export const clearDead = (context: Context, hooks: Hooks = {}) =>
	reviewing(context, (operations) => operations.clearDead(), hooks);
/** All that a claimant learns about a review that no longer matches. */
const STALE = { kind: "stale" };
const rows = (context: Context) => context.sql(`SELECT * FROM ${TABLE}`);

/** Every row of every table that an approval doesn't write. */
export async function everythingElse(context: Context) {
	const tables = await context.sql(`SELECT name FROM sqlite_schema WHERE type = 'table'
	 AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('${TABLE}', '${INVITATION_TEAM_NAME_TABLE}')
	 ORDER BY name`);
	const found: Record<string, unknown> = {};
	for (const { name } of tables) found[String(name)] = await context.sql(`SELECT * FROM "${name}"`);
	return found;
}

export async function listed(context: Context) {
	const response = await context.t.app.request(
		"/v1/admin/person-invitations?version=1&group_id=adopted",
		{ headers: { "X-Codemem-Coordinator-Admin": context.t.secret } },
	);
	const body = (await response.json()) as { items: Record<string, unknown>[] };
	return body.items.find((item) => item.invitation_id === context.id);
}

/** The admin's existing cancel route, which knows nothing about reviews. */
export async function cancel(context: Context) {
	const response = await context.t.app.request("/v1/admin/person-invitations/cancel", {
		method: "POST",
		headers: {
			"X-Codemem-Coordinator-Admin": context.t.secret,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ version: 1, group_id: "adopted", invitation_id: context.id }),
	});
	expect(response.status).toBe(200);
}

const select = (context: Context) => context.sql(`UPDATE ${TABLE} SET attempt_id = '${ATTEMPT}'`);
export const shrink = (context: Context) =>
	context.sql("DELETE FROM coordinator_space_audience_entries");
/** An admin's edit added a device in this group, so the admin devices were confirmed then. */
async function firstGrant(context: Context) {
	await context.sql(`INSERT INTO coordinator_access_commits
	 (commit_id, group_id, kind, subject_id, revision, plan_digest, signed_by_device_id, created_at)
	 VALUES ('earlier', 'adopted', 'team_edit', 'team-other', 1, '${"a".repeat(64)}', 'device-admin',
	 '2026-01-01T00:00:00.000Z')`);
	await context.sql(`INSERT INTO coordinator_scope_membership_audit_log
	 (effect_id, action, scope_id, device_id, role, status, membership_epoch, group_id, actor_type,
	  created_at) VALUES ('audience:earlier:0', 'grant', 'space-other', 'device-elsewhere', 'member',
	  'active', 1, 'adopted', 'space_audience', '2026-01-01T00:00:00.000Z')`);
}
const disableAdmin = (context: Context) =>
	context.sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-admin'");

function registerStaging(run: Run) {
	it("saves who reviewed which plan until the invitation expires, and gives nothing", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const invitation = await listed(context);
			const before = await everythingElse(context);
			const shown = await previewed(context);
			const result = await staged(context);

			expect(result).toMatchObject({
				digest: shown.digest,
				identityId: shown.identityId,
				approvedByDeviceId: "device-admin",
				expiresAt: invitation?.expires_at,
			});
			const [admin] = await context.sql(
				"SELECT key_id FROM enrolled_devices WHERE device_id = 'device-admin'",
			);
			expect(await rows(context)).toMatchObject([
				{
					invitation_id: context.id,
					approval_id: result.approvalId,
					review_digest: shown.digest,
					approved_by_key_id: admin?.key_id,
					expires_at: invitation?.expires_at,
					attempt_id: null,
				},
			]);
			const current = await read(context);
			expect(current).toMatchObject({ kind: "current", approvalId: result.approvalId });
			expect(shown).toMatchObject({ replaces: null, needsApprovalAgain: false });
			expect(await preview(context)).toMatchObject({ needsApprovalAgain: false });
			expect(await everythingElse(context)).toEqual(before);
			expect(await listed(context)).toEqual(invitation);
			expect(invitation).toMatchObject({ state: "claimed" });
		}));
}

function registerUpgradeConfirmation(run: Run) {
	it("saves nothing until the admin confirms that the other admin devices are updated", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const shown = await previewed(context);
			expect(shown.plan.needsUpgradeConfirmation).toBe(true);
			const { digest, replaces } = shown;
			const unconfirmed = { digest, replaces, adminDevicesUpgraded: false };
			expect(await stage(context, unconfirmed)).toEqual({
				kind: "refused",
				reason: "upgrade_confirmation_required",
			});
			expect(await rows(context)).toEqual([]);
			// A plan that gives no Space needs no confirmation.
			await shrink(context);
			const smaller = await previewed(context);
			expect(smaller.plan.needsUpgradeConfirmation).toBe(false);
			expect(await stage(context, { ...unconfirmed, digest: smaller.digest })).toMatchObject({
				kind: "staged",
			});
		}));

	it("needs approval again once the confirmation is no longer the one that was asked for", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const before = await previewed(context);
			await firstGrant(context);
			const after = await previewed(context);
			expect(after.plan).toMatchObject({
				digest: before.plan.digest,
				needsUpgradeConfirmation: false,
			});
			expect(after.needsApprovalAgain).toBe(true);
			expect(await read(context)).toEqual(STALE);
		}));
}

function registerSwitch(run: Run) {
	it("touches nothing unless it is turned on", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { digest } = await previewed(context);
			const untouchable = new Proxy({} as AuthLinkBackend, {
				get: () => {
					throw new Error("touched");
				},
			});
			await withPrivateStorage(context, async (_backend, invitations) => {
				const off = firstTimeInvitationReviewOperations(untouchable, invitations);
				const request = { ...context.request, digest, replaces: null };
				const disabled = { kind: "refused", reason: "invitation_review_disabled" };
				expect(await off.preview(context.request)).toEqual(disabled);
				expect(await off.stage(request)).toEqual(disabled);
				expect(await off.read(await claimantOf(context))).toBeNull();
				expect(await off.clearDead()).toBe(false);
			});
			expect(await rows(context)).toEqual([]);
		}));
}

function registerReplacement(run: Run) {
	it("replaces only the review that the admin saw", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const unseen = await previewed(context);
			const first = await staged(context);
			const changed = { kind: "refused", reason: "review_changed" };
			expect(await stage(context, unseen)).toEqual(changed);
			expect(await stage(context, { ...unseen, replaces: "another" })).toEqual(changed);
			expect(await rows(context)).toMatchObject([{ approval_id: first.approvalId }]);

			const second = await staged(context);
			expect(second.approvalId).not.toBe(first.approvalId);
			expect(await rows(context)).toMatchObject([{ approval_id: second.approvalId }]);
		}));

	it("keeps a review that an attempt has selected when its claim ends or expires", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const first = await staged(context);
			const seen = { digest: first.digest, replaces: first.approvalId };
			await select(context);
			await cancel(context);
			expect(await clearDead(context)).toBe(true);
			vi.useFakeTimers({ toFake: ["Date"], now: new Date(first.expiresAt) });
			try {
				expect(await clearDead(context)).toBe(true);
				expect(await stage(context, seen)).toMatchObject({ reason: "claim_not_approvable" });
			} finally {
				vi.useRealTimers();
			}
			expect(await rows(context)).toMatchObject([{ approval_id: first.approvalId }]);
		}));
}

type Change = (context: Context) => Promise<unknown>;

/** The table pins a saved review, so a test that needs other values saves a copy again. */
async function resave(context: Context, change: string) {
	await context.sql(`CREATE TABLE saved_reviews AS SELECT * FROM ${TABLE}`);
	await context.sql(`DELETE FROM ${TABLE}`);
	await context.sql(`UPDATE saved_reviews SET ${change}`);
	await context.sql(`INSERT INTO ${TABLE} SELECT * FROM saved_reviews`);
	await context.sql("DROP TABLE saved_reviews");
}

/** Native D1 resets a database by its stored triggers, so a dropped one is put back. */
async function reviewTrigger(context: Context) {
	const name = `${TABLE}_no_replace`;
	const [found] = await context.sql(`SELECT sql FROM sqlite_schema WHERE name = '${name}'`);
	return {
		drop: () => context.sql(`DROP TRIGGER ${name}`),
		restore: () => context.sql(String(found?.sql)),
	};
}

/** Each leaves the claim waiting with a staged review that has to be approved again. */
const INVALIDATIONS: [string, Change][] = [
	["the plan shrinks", shrink],
	["the admin is disabled", disableAdmin],
	[
		"the admin's key is blocked",
		(context) =>
			context.sql(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
			 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
			 evidence_fingerprint, created_at) SELECT 'ed25519_key', key_id, 'r', group_id, device_id,
			 public_key, fingerprint, created_at FROM enrolled_devices WHERE device_id = 'device-admin'`),
	],
	[
		"the admin has no key on record",
		(context) =>
			context.sql(`UPDATE enrolled_devices SET public_key = 'unreadable', key_id = NULL
			 WHERE device_id = 'device-admin'`),
	],
	[
		"the admin's key is replaced",
		(context) =>
			context.sql(`UPDATE enrolled_devices SET public_key = '${newDevice("device-new").publicKey}',
			 key_id = '${"f".repeat(64)}' WHERE device_id = 'device-admin'`),
	],
	[
		"the claimed device is blocked",
		(context) =>
			context.sql(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
			 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
			 evidence_fingerprint, created_at) VALUES ('device_id', '${context.claimant.id}', 'r',
			 'adopted', '${context.claimant.id}', 'k', 'f', '2026-01-01T00:00:00.000Z')`),
	],
	[
		"the stored digest is another",
		(context) => resave(context, `review_digest = '${"e".repeat(64)}'`),
	],
];

function registerCurrent(run: Run) {
	it.each(INVALIDATIONS)("says only that approval is stale after %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			await change(context);
			expect(await read(context)).toEqual(STALE);
			expect(await rows(context)).toHaveLength(1);
		}),
	);

	it("tells the admin that a shrunk plan needs approval again, until it is staged", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const first = await staged(context);
			await shrink(context);
			const shown = await previewed(context);
			expect(shown).toMatchObject({ replaces: first.approvalId, needsApprovalAgain: true });
			await staged(context);
			expect(await read(context)).toMatchObject({ kind: "current", digest: shown.digest });
		}));

	it("answers nothing to another claimant, and stale under other settings", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const claim = await claimantOf(context);
			const config = { ...claim.config, revision: "b".repeat(64) };
			expect(await read(context, { ...claim, config })).toEqual(STALE);
			for (const field of ["issuer", "subject", "deviceId", "publicKey"] as const) {
				const claimant = { ...claim.claimant, [field]: "other" };
				expect(await read(context, { ...claim, claimant })).toBeNull();
				expect(await read(context, { ...claim, claimant, config })).toBeNull();
			}
			await cancel(context);
			expect(await read(context, { ...claim, config })).toBeNull();
		}));

	it.each<[string, Change]>([
		["cancelled", cancel],
		["replaced", staged],
	])("answers nothing for a review that is %s while it is being read", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const hooks = { beforeFinalCheck: () => change(context) };
			expect(await read(context, undefined, hooks)).toBeNull();
			expect(hooks.beforeFinalCheck).toBeUndefined();
		}),
	);
}

function registerExpiry(run: Run) {
	it("gives no review past its own expiry, while the invitation is still open", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const first = await staged(context);
			const earlier = new Date(Date.parse(first.expiresAt) - 60_000);
			await resave(context, `expires_at = '${earlier.toISOString()}'`);
			// The stored row no longer matches its staging, but nothing that it pins has changed.
			expect(await read(context)).toMatchObject({ kind: "current" });
			vi.useFakeTimers({ toFake: ["Date"], now: earlier });
			try {
				expect(await read(context)).toBeNull();
				expect(await preview(context)).toMatchObject({ kind: "planned" });
			} finally {
				vi.useRealTimers();
			}
		}));

	it("answers nothing for a review that expires while it is being read", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { expiresAt } = await staged(context);
			const expiry = Date.parse(expiresAt);
			vi.useFakeTimers({ toFake: ["Date"], now: expiry - 1 });
			try {
				const hooks = { beforeFinalCheck: async () => vi.setSystemTime(expiry) };
				expect(await read(context, undefined, hooks)).toBeNull();
				expect(hooks.beforeFinalCheck).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		}));
}

function registerRaces(run: Run) {
	it("refuses a plan that shrank since the admin saw it", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const seen = await previewed(context);
			await shrink(context);
			expect((await previewed(context)).plan.spaces).toEqual([]);
			expect(await stage(context, seen)).toMatchObject({ reason: "approval_plan_changed" });
			expect(await rows(context)).toEqual([]);
		}));

	it.each<[string, string, Change]>([
		["the plan shrinks", "approval_plan_changed", shrink],
		["the admin is disabled", "signer_not_current", disableAdmin],
		["the invitation is cancelled", "claim_not_approvable", cancel],
	])("saves nothing when %s just before the write", (_name, reason, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const seen = await previewed(context);
			// A shrunk plan is still approvable, so the refusal is about the plan itself.
			const hooks = { beforeSave: () => change(context) };
			const refused = await stage(context, seen, hooks);
			expect(refused).toMatchObject(reason === ENDED.reason ? ENDED : { reason });
			expect(await rows(context)).toEqual([]);
		}),
	);

	it("leaves a review that is replaced just before the write", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const seen = await previewed(context);
			let winner: unknown;
			const beforeSave = async () => {
				await staged(context);
				winner = await rows(context);
			};
			const refused = await stage(context, seen, { beforeSave });
			expect(refused).toMatchObject({ reason: "review_changed" });
			expect(await rows(context)).toEqual(winner);
		}));
}

function registerWriteOutcomes(run: Run) {
	it("saves nothing when the review table changes just before the write", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const seen = await previewed(context);
			const trigger = await reviewTrigger(context);
			try {
				const result = await stage(context, seen, { beforeSave: trigger.drop });
				expect(result).toMatchObject({ reason: "review_storage_unavailable" });
				expect(await rows(context)).toEqual([]);
			} finally {
				await trigger.restore();
			}
		}));

	it("reports that nothing was cleared when its write is stopped", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			await cancel(context);
			const trigger = await reviewTrigger(context);
			try {
				expect(await clearDead(context, { beforeClear: trigger.drop })).toBe(false);
				expect(await rows(context)).toHaveLength(1);
			} finally {
				await trigger.restore();
			}
		}));

	it("reports a lost answer as an error, never as a refusal", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await expect(stage(context, undefined, { loseAnswer: true })).rejects.toThrow(
				"connection_lost",
			);
			expect(await rows(context)).toHaveLength(1);
		}));
}

function registerStorage(run: Run) {
	it("clears an unstarted review only once its claim ends or it expires", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const first = await staged(context);
			expect(await clearDead(context)).toBe(true);
			expect(await rows(context)).toHaveLength(1);

			vi.useFakeTimers({ toFake: ["Date"], now: new Date(first.expiresAt) });
			try {
				expect(await read(context)).toBeNull();
				expect(await clearDead(context)).toBe(true);
			} finally {
				vi.useRealTimers();
			}
			expect(await rows(context)).toEqual([]);

			await staged(context);
			await cancel(context);
			expect(await listed(context)).toMatchObject({ state: "cancelled" });
			expect(await preview(context)).toMatchObject(ENDED);
			expect(await clearDead(context)).toBe(true);
			expect(await rows(context)).toEqual([]);
		}));

	it("refuses while the review table isn't exactly as shipped", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const seen = await previewed(context);
			const trigger = await reviewTrigger(context);
			await trigger.drop();
			try {
				const unready = { kind: "refused", reason: "review_storage_unavailable" };
				expect(await preview(context)).toMatchObject(unready);
				expect(await stage(context, seen)).toMatchObject(unready);
				expect(await read(context)).toBeNull();
				expect(await clearDead(context)).toBe(false);
				expect(await rows(context)).toEqual([]);
			} finally {
				await trigger.restore();
			}
		}));
}

export function registerFirstTimeInvitationReviewTests(run: Run) {
	registerStaging(run);
	registerUpgradeConfirmation(run);
	registerSwitch(run);
	registerReplacement(run);
	registerCurrent(run);
	registerExpiry(run);
	registerRaces(run);
	registerWriteOutcomes(run);
	registerStorage(run);
}
