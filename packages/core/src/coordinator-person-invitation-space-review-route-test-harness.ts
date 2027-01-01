/**
 * The admin's review and approval routes for a Space invitation, on both coordinator stores, with
 * really signed requests. Each case runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { everythingElse } from "./coordinator-first-time-invitation-review-test-harness.js";
import { claimedSpace } from "./coordinator-first-time-invitation-space-plan-test-harness.js";
import { statusOf } from "./coordinator-person-invitation-join-route-test-harness.js";
import { SPACE_INVITATION_REFUSAL_MESSAGES } from "./coordinator-person-invitation-review.js";
import { adminOf } from "./coordinator-person-invitation-review-test-harness.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	lostEarlier,
	prepare,
	withStore,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Known = Awaited<ReturnType<typeof prepare>>;

const PERSON = "identity-normal";
const TARGET = { groupId: "adopted", scopeId: "space-active" };
export const SPACE_DESTINATION = {
	version: 1,
	space_id: TARGET.scopeId,
	space_name: "Field notes",
};

const invited = (setup: Setup, before?: (setup: Setup) => Promise<unknown>) =>
	prepare(setup, before, { kind: "space", id: TARGET.scopeId });

const reviewing = (context: Parameters<typeof adminOf>[0]) =>
	adminOf(context, undefined, SPACE_DESTINATION);

const memberships = async ({ sql }: Pick<Known, "sql">) =>
	Object.fromEntries(
		(
			await sql(`SELECT device_id, status FROM coordinator_scope_memberships
			 WHERE scope_id = '${TARGET.scopeId}' ORDER BY device_id`)
		).map((found) => [found.device_id, found.status]),
	);

const error = (reason: string) => ({
	status: 409,
	body: { error: reason, message: SPACE_INVITATION_REFUSAL_MESSAGES[reason] },
});

const named = (deviceId: string, access: string, name: string | null = null) => ({
	device_id: deviceId,
	name,
	access,
});

/** Every row that a review could write. A signed request leaves its nonce. */
const written = async (context: Known) => ({
	...(await everythingElse(context as never)),
	request_nonces: null,
});

const nameSecond = (setup: Setup) =>
	setup.query(
		"UPDATE enrolled_devices SET display_name = 'Desk' WHERE device_id = 'device-second'",
	);

async function checkKnown(setup: Setup) {
	const context = await invited(setup, nameSecond);
	const { shown, approve } = await reviewing(context);
	const before = await written(context);
	const seen = await shown();
	expect(seen).toMatchObject({
		person: "known",
		identity_id: PERSON,
		space_id: TARGET.scopeId,
		space_name: "Field notes",
		email: expect.stringContaining("@"),
		device: { name: "Laptop", short_key: expect.any(String) },
		scopes: [
			{
				scope_id: TARGET.scopeId,
				gains: ["device-claimant", "device-second"],
				loses: [],
				unchanged: ["device-other"],
				returning: [],
				can_return: [],
			},
		],
		projects: [{ scope_id: TARGET.scopeId, projects: [] }],
		devices: [named("device-claimant", "gains"), named("device-second", "gains", "Desk")],
		team_removals: [],
		needs_upgrade_confirmation: true,
		approval: null,
	});
	expect(seen).not.toHaveProperty("team_id");
	expect(seen.account_name).toEqual(expect.any(String));
	expect(await written(context)).toEqual(before);

	expect(await approve(seen, { admin_devices_upgraded: false })).toMatchObject({
		status: 409,
		body: { error: "upgrade_confirmation_required" },
	});
	expect(await approve(seen)).toMatchObject({
		status: 200,
		body: { result: "added", identity_id: PERSON, commit_id: expect.any(String) },
	});
	expect(await memberships(context)).toEqual({
		"device-claimant": "active",
		"device-other": "active",
		"device-second": "active",
	});
	expect(await approve(seen)).toMatchObject({
		status: 409,
		body: { error: "invitation_approved" },
	});
	const status = await statusOf(context.t, context.token, context.claimant);
	expect(status).toMatchObject({ status: 200, body: { status: "joined" } });
	expect(JSON.stringify(status)).not.toMatch(/Desk|device-second/u);
}

const bothLost = async (setup: Setup) => {
	await lostEarlier("device-claimant")(setup);
	await lostEarlier("device-second")(setup);
};

async function checkReturns(setup: Setup) {
	const context = await invited(setup, bothLost);
	const { shown, review, approve } = await reviewing(context);
	const seen = await shown();
	expect(seen).toMatchObject({
		scopes: [
			{
				gains: ["device-claimant"],
				stays_removed: ["device-second"],
				returning: [{ device_id: "device-claimant", ended_at: expect.any(String) }],
				can_return: [{ device_id: "device-second", ended_at: expect.any(String) }],
			},
		],
		devices: [named("device-claimant", "gains"), named("device-second", "lost_earlier")],
	});
	expect((await review({ returning: [] })).body).toMatchObject({
		scopes: [{ gains: [], returning: [] }],
	});
	expect(await review({ returning: ["device-other"] })).toMatchObject({
		status: 409,
		body: { error: "device_not_returnable" },
	});
	for (const returning of ["device-second", [1], null])
		expect((await review({ returning })).body.error).toBe("invalid_input");

	const both = ["device-claimant", "device-second"];
	expect(await approve(seen, { returning: both })).toMatchObject(error("approval_plan_changed"));
	const picked = (await review({ returning: both })).body;
	expect(await approve(picked, { returning: both })).toMatchObject({
		status: 200,
		body: { result: "added" },
	});
	expect(await memberships(context)).toMatchObject({ "device-second": "active" });
}

async function checkFirstTime(setup: Setup) {
	// Someone else's ended access is not this person's to bring back.
	const context = await claimedSpace(setup);
	await setup.query(
		"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = 'device-other'",
	);
	const { shown, review, approve, waiting } = await reviewing(context);
	const seen = await shown();
	expect(seen).toMatchObject({
		person: "first_time",
		space_name: "Field notes",
		email: expect.stringContaining("@"),
		scopes: [{ gains: ["device-claimant"], returning: [], can_return: [] }],
		devices: [named("device-claimant", "gains", "Laptop")],
		team_removals: [],
	});
	expect((await review({ returning: ["device-other"] })).body.error).toBe("device_not_returnable");
	expect((await approve(seen, { returning: ["device-other"] })).body.error).toBe(
		"device_not_returnable",
	);
	const first = await approve(seen);
	const { approval_id, expires_at } = first.body;
	expect(first).toMatchObject({ status: 200, body: { result: "waiting_for_sign_in" } });
	expect((await approve(seen)).body).toMatchObject({ approval_id });
	expect(await memberships(context)).toEqual({ "device-other": "revoked" });
	// IDs and times only: the list names no Space, Project, person or device of theirs.
	const approval = { approval_id, approved_by_device_id: "device-admin" };
	expect(await waiting()).toEqual([
		{ invitation_id: context.id, ...approval, approved_at: expect.any(String), expires_at },
	]);
	expect((await shown()).approval).toMatchObject({ ...approval, needs_approval_again: false });
}

/** What the review says of the person's second device, which the claim wasn't made on. */
const SECOND_DEVICE: [string, (setup: Setup) => Promise<unknown>][] = [
	[
		"has",
		(setup) =>
			setup.query(`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
			 VALUES ('${TARGET.scopeId}', 'device-second', 'active', 1, 'coordinator', 'adopted',
			  '2026-01-01T00:00:00.000Z')`),
	],
	[
		"turned_off",
		(setup) =>
			setup.query("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-second'"),
	],
	[
		"removed_or_blocked",
		(setup) =>
			setup.query(`INSERT INTO coordinator_device_revocations (subject_kind, subject_value,
			 revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
			 evidence_fingerprint, created_at)
			 VALUES ('device_id', 'device-second', 'r', 'adopted', 'device-second', 'k', 'f', 'now')`),
	],
	[
		"kept_out",
		async (setup) => {
			await setup.query("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
			await setup.query(
				"INSERT INTO coordinator_team_members VALUES ('team-adopted', 'identity-normal')",
			);
			await setup.query(`INSERT INTO coordinator_team_device_choices
			 SELECT 'team-adopted', device_id, 'binding-' || device_id, fingerprint,
			  CASE device_id WHEN 'device-second' THEN 'excluded' ELSE 'included' END
			 FROM enrolled_devices WHERE device_id IN ('device-claimant', 'device-second', 'device-other')`);
		},
	],
];

/** A save in the Viewer that adds the person to the Space: its preview now, its write later. */
async function personSave(context: Known) {
	const audiences = <T>(
		use: (operations: NonNullable<ReturnType<Setup["storeFactory"]>["spaceAudiences"]>) => T,
	) =>
		withStore(context.setup, async (store) => {
			if (!store.spaceAudiences) throw new Error("The store has no Space audiences");
			return use(store.spaceAudiences);
		});
	const now = await audiences((operations) => operations.read(TARGET));
	if (now.kind !== "audience") throw new Error(`refused: ${now.reason}`);
	const entries = [...now.entries, { kind: "identity" as const, identityId: PERSON }];
	const request = { ...TARGET, revision: now.revision, entries };
	const preview = await audiences((operations) => operations.preview(request));
	if (preview.kind !== "plan") throw new Error(`refused: ${preview.reason}`);
	const { signedBy } = context.request;
	const commit = { ...request, digest: preview.digest, signedBy, adminDevicesUpgraded: true };
	return () => audiences((operations) => operations.commit(commit));
}

async function saveWritesFirst(setup: Setup) {
	const context = await invited(setup);
	const { shown, approve } = await reviewing(context);
	const seen = await shown();
	const save = await personSave(context);
	expect(await save()).toMatchObject({ kind: "committed" });
	expect(await approve(seen)).toMatchObject(error("approval_plan_changed"));
}

async function approvalWritesFirst(setup: Setup) {
	const context = await invited(setup);
	const { shown, approve } = await reviewing(context);
	const seen = await shown();
	const save = await personSave(context);
	expect((await approve(seen)).body).toMatchObject({ result: "added" });
	expect(await save()).toMatchObject({ kind: "refused" });
}

/** Each makes the review stale or impossible, and the text says Space where it names one. */
const REFUSED: [string, (context: Known) => Promise<unknown>][] = [
	[
		"approval_plan_changed",
		({ sql }) =>
			sql(`INSERT INTO coordinator_project_spaces
			 VALUES ('adopted', 'project', '${TARGET.scopeId}', '[]', 1, '2026-01-01T00:00:00.000Z')`),
	],
	[
		"approval_would_change_others",
		async ({ setup }) => {
			await setup.query(`UPDATE coordinator_scope_memberships SET status = 'revoked'
			 WHERE device_id = 'device-other'`);
			await setup.query(`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
			 VALUES ('${TARGET.scopeId}', 'device-admin', 'active', 1, 'coordinator', 'adopted',
			  '2026-01-01T00:00:00.000Z')`);
		},
	],
];

export function registerSpaceInvitationReviewTests(run: Run) {
	it("reviews a linked person for a Space and gives their devices access", () => run(checkKnown));
	it.each(SECOND_DEVICE)("says that the other device %s", (access, before) =>
		run(async (setup) => {
			const { shown } = await reviewing(await invited(setup, before));
			expect((await shown()).devices).toEqual([
				named("device-claimant", "gains"),
				named("device-second", access),
			]);
		}),
	);
	it("brings back the devices that the admin picks", () => run(checkReturns));
	it("saves a first-time person's approval, which gives nothing yet", () => run(checkFirstTime));
	it("refuses an approval that a save of the Space got ahead of", () => run(saveWritesFirst));
	it("refuses a save of the Space that an approval got ahead of", () => run(approvalWritesFirst));
	it.each(REFUSED)("says %s in words about the Space", (reason, change) =>
		run(async (setup) => {
			const context = await invited(setup);
			const { shown, approve } = await reviewing(context);
			const seen = await shown();
			await change(context);
			expect(await approve(seen)).toMatchObject(error(reason));
		}),
	);
}
