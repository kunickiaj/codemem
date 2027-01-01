/**
 * The staged review of a first-time Space invitation, on both coordinator stores. Each case runs on
 * an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { type Context, linked } from "./coordinator-first-time-invitation-plan-test-harness.js";
import type { FirstTimeInvitationReviewOperations } from "./coordinator-first-time-invitation-review.js";
import {
	everythingElse,
	read,
	reviewing,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	claimedSpace,
	spaceRequest,
} from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { without0074 } from "./coordinator-invitation-space-migration-test-harness.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { lostEarlier } from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Hooks = Parameters<typeof reviewing>[2];

const TABLE = "coordinator_invitation_link_reviews";
const CLAIMANT = "device-claimant";

const using = <T>(
	context: Context,
	use: (operations: FirstTimeInvitationReviewOperations) => Promise<T>,
	hooks?: Hooks,
) => reviewing(context, use, hooks);

const preview = (context: Context) =>
	using(context, (operations) => operations.previewSpace(spaceRequest(context)));

async function previewed(context: Context) {
	const result = await preview(context);
	if (result.kind !== "planned") throw new Error(`refused: ${result.reason}`);
	return result;
}

/** Stages what the admin was just shown, unless `seen` says what they saw earlier. */
async function stage(
	context: Context,
	hooks: Hooks = {},
	seen?: { digest: string; replaces: string | null; adminDevicesUpgraded?: boolean },
) {
	const { digest, replaces } = seen ?? (await previewed(context));
	const adminDevicesUpgraded = seen?.adminDevicesUpgraded ?? true;
	const request = { ...spaceRequest(context), digest, replaces, adminDevicesUpgraded };
	return using(context, (operations) => operations.stageSpace(request), hooks);
}

const rows = (context: Context) => context.sql(`SELECT * FROM ${TABLE}`);
const names = (context: Context) =>
	context.sql("SELECT invitation_id, team_name FROM coordinator_invitation_team_names");

function registerStaging(run: Run) {
	it("saves who reviewed which plan and the Space's name, and gives nothing", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const before = await everythingElse(context);
			const shown = await previewed(context);
			expect(shown).toMatchObject({ replaces: null, needsApprovalAgain: false });

			const result = await stage(context);

			expect(result).toMatchObject({
				kind: "staged",
				digest: shown.digest,
				identityId: shown.identityId,
				approvedByDeviceId: "device-admin",
			});
			expect(await rows(context)).toMatchObject([
				{ invitation_id: context.id, review_digest: shown.digest, attempt_id: null },
			]);
			expect(await names(context)).toEqual([
				{ invitation_id: context.id, team_name: "Field notes" },
			]);
			expect(await everythingElse(context)).toEqual(before);
			const waiting = await using(context, (operations) => operations.waiting("adopted"));
			expect(waiting).toMatchObject([{ invitationId: context.id, digest: shown.digest }]);
		}));

	it("says when the review needs approval again, and replaces only the one seen", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const unseen = await previewed(context);
			const first = await stage(context);
			if (first.kind !== "staged") throw new Error(first.reason);
			expect(await previewed(context)).toMatchObject({
				replaces: first.approvalId,
				needsApprovalAgain: false,
			});
			expect(await stage(context, {}, unseen)).toMatchObject({ reason: "review_changed" });
			await context.sql(`INSERT INTO coordinator_project_spaces VALUES
			 ('adopted', 'garden', 'space-active', '[]', 1, '2026-01-01T00:00:00.000Z')`);
			expect(await previewed(context)).toMatchObject({ needsApprovalAgain: true });
			const second = await stage(context);
			expect(second).toMatchObject({ kind: "staged" });
			expect(await rows(context)).toHaveLength(1);
		}));

	it("saves nothing until the admin confirms that the other admin devices are updated", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const shown = await previewed(context);
			expect(shown.plan.needsUpgradeConfirmation).toBe(true);
			const { digest, replaces } = shown;
			const seen = { digest, replaces, adminDevicesUpgraded: false };
			expect(await stage(context, {}, seen)).toMatchObject({
				reason: "upgrade_confirmation_required",
			});
			expect(await rows(context)).toEqual([]);
		}));
}

/** Each lands after the plan was read and just before the write, so only the write can refuse. */
const RACES: [string, (context: Context) => Promise<unknown>, string][] = [
	[
		"another person would lose access",
		(context) =>
			context.sql(
				"DELETE FROM coordinator_space_audience_entries WHERE subject_id <> 'space-active'",
			),
		"approval_would_change_others",
	],
	[
		"another person would gain access",
		(context) => context.sql("DELETE FROM coordinator_scope_memberships"),
		"approval_would_change_others",
	],
	[
		"the device lost the Space earlier",
		(context) => lostEarlier(CLAIMANT)(context.setup),
		"access_removed_after_invitation",
	],
	[
		"the Space's Projects changed",
		(context) =>
			context.sql(`INSERT INTO coordinator_project_spaces VALUES
			 ('adopted', 'garden', 'space-active', '[]', 1, '2026-01-01T00:00:00.000Z')`),
		"approval_plan_changed",
	],
	[
		"the Space's review storage changed",
		(context) => without0074(context.sql),
		"space_review_storage_unavailable",
	],
];

function registerRaces(run: Run) {
	it.each(RACES)("the write itself saves nothing when %s", (_name, change, reason) =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const result = await stage(context, { beforeSave: () => change(context) });
			expect(result).toMatchObject({ kind: "refused", reason });
			expect(await rows(context)).toEqual([]);
			expect(await names(context)).toEqual([]);
		}),
	);
}

function registerRefusals(run: Run) {
	it("is read as current by its person, only with the storage that 0074 changed", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			expect(await stage(context)).toMatchObject({ kind: "staged" });
			expect(await read(context)).toMatchObject({
				kind: "current",
				plan: { destinationKind: "space", spaceName: "Field notes" },
			});
			await without0074(context.sql, "reviewsOnly");
			expect(await read(context)).toEqual({ kind: "stale" });
		}));

	it("refuses with a reason on a coordinator without 0074", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const { digest, replaces } = await previewed(context);
			await without0074(context.sql, "reviewsOnly");
			const refused = {
				kind: "refused",
				reason: "space_review_storage_unavailable",
				message: expect.stringContaining("update the coordinator"),
			};
			expect(await preview(context)).toEqual(refused);
			expect(await stage(context, {}, { digest, replaces })).toEqual(refused);
		}));

	it("says to add an already connected account to the Space", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			await linked(context);
			expect(await preview(context)).toMatchObject({
				reason: "account_already_linked",
				message:
					"This account is already connected to a person. Ask them to use Add a device on a device they already use, and to sign in with Google on this one. Then add them to the Space by name.",
			});
		}));
}

export function registerFirstTimeSpaceReviewTests(run: Run) {
	registerStaging(run);
	registerRaces(run);
	registerRefusals(run);
}
