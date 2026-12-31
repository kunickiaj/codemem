/**
 * An admin's approval of a linked person's Space invitation, on both coordinator stores. Each case
 * runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import {
	removeWithoutCancelling,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	type PersonSpaceApprovalCommit,
	type PersonSpaceApprovalOperations,
	type PersonSpaceApprovalRequest,
	personSpaceApprovalOperations,
} from "./coordinator-person-invitation-space-approval.js";
import {
	type Context,
	cancel,
	ENDED,
	enroll,
	forced,
	lostEarlier,
	prepare,
	racing,
	stored,
	withStore,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Before = (setup: Setup) => Promise<unknown>;
type Change = (setup: Setup, context: Context) => Promise<unknown>;

const PERSON = "identity-normal";
const OTHER = "identity-other";
const TEAM = "team-adopted";
const SPACE = "space-active";
const REMOVED = "access_removed_after_invitation";

const invited = (setup: Setup, before?: Before) =>
	prepare(setup, before, { kind: "space", id: SPACE });

const operations = <T>(
	{ setup }: Context,
	use: (operations: PersonSpaceApprovalOperations) => Promise<T>,
) =>
	withStore(setup, (store) => {
		if (!store.personSpaceApprovals) throw new Error("The store has no Space approvals");
		return use(store.personSpaceApprovals);
	});

const preview = (context: Context, change: Partial<PersonSpaceApprovalRequest> = {}) =>
	operations(context, (ops) => ops.preview({ ...context.request, ...change }));

async function reviewed(context: Context, returning?: string[]) {
	const found = await preview(context, returning && { returning });
	if (found.kind !== "preview") throw new Error(`refused: ${found.reason}`);
	const { digest, reviewedProjects } = found;
	return {
		...context.request,
		digest,
		reviewedProjects,
		returning: found.returning,
		adminDevicesUpgraded: true,
	} satisfies PersonSpaceApprovalCommit;
}

const commit = (context: Context, reviewedCommit: PersonSpaceApprovalCommit) =>
	operations(context, (ops) => ops.commit(reviewedCommit));

async function expectRefused(
	context: Context,
	attempted: PersonSpaceApprovalCommit,
	reason: string,
) {
	const before = await stored(context);
	expect(await commit(context, attempted)).toMatchObject({ kind: "refused", reason });
	expect(await stored(context)).toEqual(before);
}

const memberships = async ({ sql }: Context) =>
	Object.fromEntries(
		(
			await sql(`SELECT device_id, status FROM coordinator_scope_memberships
			 WHERE scope_id = '${SPACE}' ORDER BY device_id`)
		).map((found) => [found.device_id, found.status]),
	);

const teamRemoval = (teamId: string) => (setup: Setup) =>
	removeWithoutCancelling(setup, { groupId: "adopted", teamId, identityId: PERSON });

/** The device was removed from the group and let back in, both now. It never had the Space. */
const removedAndLetBack =
	(deviceId: string): Change =>
	(setup, context) =>
		forced(
			"coordinator_device_removals",
			`INSERT INTO coordinator_device_removals
		 (removal_id, group_id, device_id, public_key, fingerprint, removed_at, lifted_at)
		 SELECT 'r', group_id, device_id, public_key, fingerprint, '${new Date().toISOString()}',
		  '${new Date().toISOString()}' FROM enrolled_devices WHERE device_id = '${deviceId}'`,
		)(setup, context);

async function checkApproval(context: Context) {
	const { sql, id, setup } = context;
	const before = await stored(context);
	expect(await preview(context)).toMatchObject({
		kind: "preview",
		identityId: PERSON,
		device: { deviceName: "Laptop" },
		plan: {
			gains: ["device-claimant", "device-second"],
			loses: [],
			unchanged: ["device-other"],
		},
		returning: [],
		reviewedProjects: [],
		teamRemovals: [],
	});
	expect(await stored(context)).toEqual(before);
	const attempted = await reviewed(context);
	const result = await commit(context, attempted);
	expect(result).toMatchObject({ kind: "approved", identityId: PERSON });
	if (result.kind !== "approved") return;
	expect(await memberships(context)).toEqual({
		"device-claimant": "active",
		"device-other": "active",
		"device-second": "active",
	});
	expect(
		await sql(`SELECT subject_id FROM coordinator_space_audience_entries
		 WHERE scope_id = '${SPACE}' AND kind = 'identity'`),
	).toEqual([{ subject_id: PERSON }]);
	expect(await row(setup.query, id)).toMatchObject({
		state: "approved",
		approval_commit_id: result.commitId,
		approved_identity_id: PERSON,
		claim_email: null,
		claim_public_key: null,
	});
	await expectRefused(context, attempted, "claim_not_approvable");
}

const bothLost = async (setup: Setup) => {
	await lostEarlier("device-claimant")(setup);
	await lostEarlier("device-second")(setup);
};

async function checkReturns(context: Context) {
	const shown = await preview(context);
	expect(shown).toMatchObject({
		kind: "preview",
		returning: ["device-claimant"],
		plan: {
			gains: ["device-claimant"],
			staysRemoved: ["device-second"],
			canReturn: [{ deviceId: "device-second", endedAt: expect.any(String) }],
		},
	});
	expect(await preview(context, { returning: [] })).toMatchObject({
		returning: [],
		plan: { gains: [] },
	});
	expect(await preview(context, { returning: ["device-other"] })).toMatchObject({
		kind: "refused",
		reason: "device_not_returnable",
	});
	expect(await commit(context, await reviewed(context))).toMatchObject({ kind: "approved" });
	expect(await memberships(context)).toMatchObject({
		"device-claimant": "active",
		"device-second": "revoked",
	});
}

/** A second device of the other person, which the Team's entry would now add. */
const otherPersonGains: Before = (setup) => enroll(setup, "device-other-new", OTHER);

const excludesSecond: Before = async (setup) => {
	await setup.query("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
	await setup.query(`INSERT INTO coordinator_team_members VALUES ('${TEAM}', '${PERSON}')`);
	await setup.query(`INSERT INTO coordinator_team_device_choices
	 SELECT '${TEAM}', device_id, 'binding-' || device_id, fingerprint,
	  CASE device_id WHEN 'device-second' THEN 'excluded' ELSE 'included' END
	 FROM enrolled_devices WHERE device_id IN ('device-claimant', 'device-second', 'device-other')`);
};

/** Each lands after the plan was made, inside the write, just before its batch. */
const RACES: [string, string, Change][] = [
	["a removal from a Team", REMOVED, teamRemoval("team-unrostered")],
	[
		"a block of the claimed device",
		"device_removed_or_blocked",
		(setup) =>
			setup.query(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
			 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
			 evidence_fingerprint, created_at)
			 VALUES ('device_id', 'device-claimant', 'r', 'adopted', 'device-claimant', 'k', 'f', 'now')`),
	],
	[
		"a removal and return of the person's other device",
		REMOVED,
		removedAndLetBack("device-second"),
	],
	["a cancellation", "claim_not_approvable", cancel],
	[
		"another edit of the Space",
		"approval_plan_changed",
		(setup) =>
			setup.query(
				`UPDATE coordinator_managed_scopes SET revision = revision + 1 WHERE scope_id = '${SPACE}'`,
			),
	],
];

function registerRaces(run: Run) {
	it.each(RACES)("writes nothing when %s lands inside the write", (_name, reason, change) =>
		run(async (setup) => {
			const context = await invited(setup);
			const attempted = await reviewed(context);
			let after: unknown;
			const result = await racing(
				context,
				async () => {
					await change(setup, context);
					after = await stored(context);
				},
				attempted,
				personSpaceApprovalOperations,
			);
			expect(result).toMatchObject({ kind: "refused", reason });
			expect(await stored(context)).toEqual(after);
		}),
	);
}

function registerRefusals(run: Run) {
	it.each<[string, Change]>([
		["ended access of the claimed device", lostEarlier("device-claimant")],
		["ended access of the person's other device", lostEarlier("device-second")],
		["a removal from a Team", teamRemoval("team-unrostered")],
		["a removal and return of the other device", removedAndLetBack("device-second")],
	])("refuses an invitation sent before %s", (_name, change) =>
		run(async (setup) => {
			const context = await invited(setup);
			await change(setup, context);
			expect(await preview(context)).toMatchObject({ kind: "refused", reason: REMOVED });
		}),
	);

	it("says that a cancelled invitation ended", () =>
		run(async (setup) => {
			const context = await invited(setup);
			await cancel(setup, context);
			expect(await preview(context)).toEqual({ kind: "refused", ...ENDED });
		}));

	it("refuses when the same save would change another person's access", () =>
		run(async (setup) => {
			const context = await invited(setup, otherPersonGains);
			expect(await preview(context)).toMatchObject({
				kind: "refused",
				reason: "approval_would_change_others",
			});
		}));
}

export function registerPersonSpaceApprovalTests(run: Run) {
	it("approves a linked person and gives their devices the Space", () =>
		run(async (setup) => checkApproval(await invited(setup))));

	it("brings back only the claiming device unless the admin names more", () =>
		run(async (setup) => checkReturns(await invited(setup, bothLost))));

	it("keeps a Team's exclusion of one of the person's devices", () =>
		run(async (setup) => {
			const context = await invited(setup, excludesSecond);
			expect(await preview(context)).toMatchObject({ plan: { gains: ["device-claimant"] } });
			expect(await commit(context, await reviewed(context))).toMatchObject({ kind: "approved" });
			expect(await memberships(context)).not.toHaveProperty("device-second");
		}));

	it("shows an earlier removal from a Team and still approves a later invitation", () =>
		run(async (setup) => {
			const context = await invited(setup, teamRemoval("team-unrostered"));
			expect(await preview(context)).toMatchObject({
				kind: "preview",
				teamRemovals: [{ teamId: "team-unrostered", removedAt: expect.any(String) }],
			});
			expect(await commit(context, await reviewed(context))).toMatchObject({ kind: "approved" });
		}));

	registerRefusals(run);
	registerRaces(run);
}
