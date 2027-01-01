/**
 * The read-only plan for a first-time Space invitation, on both coordinator stores. Each case runs
 * on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import {
	type Context,
	prepare,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	type FirstTimeSpaceRequest,
	firstTimeSpaceInvitationPlanner,
} from "./coordinator-first-time-invitation-space-plan.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	lostEarlier,
	WRITTEN,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

const SPACE = "space-active";
const SPACE_NAME = "Field notes";
const CLAIMANT = "device-claimant";

export const claimedSpace = (setup: Setup, before?: (setup: Setup) => Promise<unknown>) =>
	prepare(setup, before, undefined, undefined, { kind: "space", id: SPACE });

function planning<T>(
	context: Context,
	use: (
		planner: ReturnType<typeof firstTimeSpaceInvitationPlanner>,
		write: (guards: readonly { sql: string; values: unknown[] }[]) => Promise<unknown>,
	) => Promise<T>,
) {
	return withPrivateStorage(context, (backend, invitations, options) =>
		use(
			firstTimeSpaceInvitationPlanner(backend, invitations, options),
			(guards) => backend.batch?.(guards as never) as Promise<unknown>,
		),
	);
}

export const spaceRequest = (
	{ request }: Context,
	changes: Partial<FirstTimeSpaceRequest> = {},
): FirstTimeSpaceRequest => {
	const { teamName: _team, ...approval } = request;
	return {
		...approval,
		destinationKind: "space",
		destinationId: SPACE,
		spaceName: SPACE_NAME,
		...changes,
	};
};

const plan = (context: Context, changes: Partial<FirstTimeSpaceRequest> = {}) =>
	planning(context, (planner) => planner.plan(spaceRequest(context, changes)));

async function planned(context: Context) {
	const result = await plan(context);
	if (result.kind !== "planned") throw new Error(`refused: ${result.reason}`);
	return result;
}

const everything = (context: Context) =>
	Promise.all(
		[...WRITTEN, "enrolled_devices", "coordinator_auth_account_links"].map((table) =>
			context.sql(`SELECT * FROM ${table} ORDER BY rowid`),
		),
	);

function registerPlan(run: Run) {
	it("shows only the claimed device gaining, names one Identity, and writes nothing", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const before = await everything(context);
			const first = await planned(context);
			expect(first).toMatchObject({
				destinationKind: "space",
				spaceName: SPACE_NAME,
				device: { deviceName: "Laptop" },
				plan: { scopeId: SPACE, gains: [CLAIMANT], loses: [], unchanged: ["device-other"] },
				reviewedProjects: [],
				currentSpaces: [],
			});
			expect(first.plan.entries).toContainEqual({
				kind: "identity",
				identityId: first.identityId,
			});
			const again = await planned(context);
			expect([again.identityId, again.digest]).toEqual([first.identityId, first.digest]);
			await planning(context, (_planner, write) => write(first.guards));
			expect(await everything(context)).toEqual(before);
		}));

	it("keeps the Identity when the Space's name changes, with another digest", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const { identityId, digest } = await planned(context);
			expect(identityId).toMatch(/^identity-invited-[0-9a-f]{32}$/u);
			const renamed = await plan(context, { spaceName: "Other notes" });
			expect(renamed).toMatchObject({ identityId });
			expect(renamed).not.toMatchObject({ digest });
		}));
}

const REFUSALS: [string, Partial<FirstTimeSpaceRequest>, string][] = [
	["no name for the Space", { spaceName: null }, "space_name_missing"],
	["a name that can't be shown", { spaceName: "a\nb" }, "space_name_invalid"],
	["a Team destination", { destinationKind: "team" }, "claim_not_approvable"],
	["another Space than the claim's", { destinationId: "space-other" }, "claim_not_approvable"],
];

function registerRefusals(run: Run) {
	it.each(REFUSALS)("refuses %s", (_name, changes, reason) =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			expect(await plan(context, changes)).toMatchObject({ kind: "refused", reason });
		}),
	);

	it("refuses when saving the Space would also change another person's access", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			await context.sql("DELETE FROM coordinator_scope_memberships");
			expect(await plan(context)).toMatchObject({ reason: "approval_would_change_others" });
		}));

	it("refuses a device that lost the Space earlier, without naming the Space", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup, lostEarlier(CLAIMANT));
			const lost = await plan(context);
			expect(lost).toMatchObject({ reason: "space_access_not_restored" });
			expect(JSON.stringify(lost)).not.toContain(SPACE);
		}));

	it("refuses an Identity that an older Team review already uses", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const { identityId } = await planned(context);
			await context.sql(
				`INSERT INTO coordinator_team_members VALUES ('team-adopted', '${identityId}')`,
			);
			expect(await plan(context)).toMatchObject({ reason: "identity_unavailable" });
		}));
}

const DRIFT: [string, string][] = [
	[
		"the Space's audience",
		`INSERT INTO coordinator_space_audience_entries
		 VALUES ('${SPACE}', 'identity', 'identity-other', NULL, NULL)`,
	],
	["the Space's members", "UPDATE coordinator_scope_memberships SET membership_epoch = 2"],
	[
		"the filed Projects",
		`INSERT INTO coordinator_project_spaces VALUES
		 ('adopted', 'garden', '${SPACE}', '[]', 1, '2026-01-01T00:00:00.000Z')`,
	],
];

function registerDrift(run: Run) {
	it.each(DRIFT)("aborts a write after a change to %s", (_name, change) =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			const { guards } = await planned(context);
			await context.sql(change);
			await expect(planning(context, (_planner, write) => write(guards))).rejects.toThrow(
				"auth_snapshot_changed",
			);
		}),
	);
}

export function registerFirstTimeSpacePlanTests(run: Run) {
	registerPlan(run);
	registerRefusals(run);
	registerDrift(run);
}
