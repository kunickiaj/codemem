import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	claimedInvitation,
	giveOwner,
	offerEmailInvitations,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";
import {
	commitTeamMemberRemoval,
	previewTeamMemberRemoval,
	type TeamMemberRemovalContext,
} from "./team-member-removal-review.js";
import { teamWithAda } from "./team-with-ada-test-fixture.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const OTHER_TEAM = "other-team";
const LAPTOP = { deviceId: "laptop", displayName: "laptop" };
let directory: string;
let db: InstanceType<typeof Database>;
let coordinator: AdoptedCoordinator;
let context: TeamMemberRemovalContext;
let team: string;

const share = (scopeId: string, kind: "team" | "identity", subjectId: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, ?, ?, NULL, NULL)")
		.run(scopeId, kind, subjectId);

/**
 * Ada's laptop has access only through her Team in `work`, through two Teams in `both`, and
 * because of herself in `direct`. Her phone has its own entry in `listed`, which names the Team.
 * The Team hasn't reviewed the phone.
 */
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-team-access-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["laptop", "phone", "other"],
		spaces: {
			both: ["laptop"],
			direct: ["laptop", "other"],
			listed: ["phone", "other"],
			work: ["laptop", "other"],
		},
	});
	db = new Database(":memory:");
	initTestSchema(db);
	const { remoteUrl, adminSecret, device } = coordinator.target;
	team = teamWithAda(db, { coordinatorId: remoteUrl, groupId: GROUP });
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "other", "bob");
	for (const teamId of [team, OTHER_TEAM]) {
		coordinator.db
			.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')")
			.run(teamId, GROUP);
		await storeRoster(
			coordinator,
			{ groupId: GROUP, teamId },
			{
				deviceMode: "reviewed_allowlist",
				people: ["ada", "bob"],
				choices: { laptop: "included", other: "included" },
			},
		);
	}
	coordinator.db.exec(
		"DELETE FROM coordinator_space_audience_entries WHERE subject_id IN ('laptop', 'other')",
	);
	for (const scopeId of ["work", "both", "listed"]) share(scopeId, "team", team);
	share("both", "team", OTHER_TEAM);
	share("direct", "identity", "ada");
	giveOwner(coordinator, "phone", "ada");
	const { deviceId, ...signer } = device;
	context = {
		coordinator: { remoteUrl, adminSecret, groupIds: [GROUP] },
		localIdentityId: "me",
		localDeviceId: deviceId,
		signer,
	};
});

afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

const ada = () => ({ teamId: team, identityId: "ada" });
async function ready() {
	const preview = await previewTeamMemberRemoval(db, ada(), context);
	if (preview.state !== "ready") throw new Error(`The preview was refused: ${preview.error}`);
	return preview;
}
const commit = (
	{ expectedDigest }: { expectedDigest: string },
	ownEntryDecisions = [{ scopeId: "listed", deviceId: "phone", decision: "keep" as const }],
) =>
	commitTeamMemberRemoval(
		db,
		{ ...ada(), expectedDigest, revokeInvitationIds: [], ownEntryDecisions },
		context,
	);
const lost = { scopeId: "listed", deviceId: "phone", problems: ["device_not_reviewed"] };

it("names what the coordinator ends by itself, and nobody else's access", async () => {
	const preview = await ready();

	expect(preview.teamAccess).toEqual({
		ended: 2,
		spaces: [
			{ scopeId: "both", label: "both", ends: [], throughOthers: [LAPTOP] },
			{ scopeId: "work", label: "work", ends: [LAPTOP], throughOthers: [] },
		],
		otherTeamsKeep: true,
		lost: [{ ...lost, displayName: "phone", label: "listed" }],
		isTruncated: false,
		sharedDirectly: [{ scopeId: "direct", label: "direct" }],
	});

	expect(await commit(preview)).toMatchObject({
		state: "removed",
		ownEntries: { kept: [{ scopeId: "listed", deviceId: "phone" }] },
		teamAccess: { ended: 2, lost: [lost], isTruncated: false },
	});
	expect(["work", "both", "direct", "listed"].map(coordinator.membersOf)).toEqual([
		["other"],
		["laptop"],
		["laptop", "other"],
		["other"],
	]);
});

it("doesn't say that another Team keeps the access when it doesn't", async () => {
	coordinator.db.exec(`DELETE FROM coordinator_team_members WHERE team_id = '${OTHER_TEAM}'`);
	expect((await ready()).teamAccess).toMatchObject({ ended: 3, otherTeamsKeep: false });
});

it("removes nobody when the coordinator would now end something else", async () => {
	const preview = await ready();
	coordinator.db.exec(
		`DELETE FROM coordinator_space_audience_entries WHERE subject_id = '${OTHER_TEAM}'`,
	);
	expect(await commit(preview)).toEqual({ state: "rejected", error: "removal_preview_stale" });
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(false);
	expect(coordinator.membersOf("work")).toEqual(["laptop", "other"]);
});

/** A coordinator that names the preview, and checks that name when it records the removal. */
function withDigests(digestNow: () => string) {
	const send = coordinator.fetch.getMockImplementation();
	const recorded: unknown[] = [];
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (url.endsWith("/team-member-removals/preview")) {
			const answer = (await send?.(url, init)) as Response;
			return Response.json({ ...(await answer.json()), digest: digestNow() });
		}
		if (!url.endsWith("/team-member-removals")) return (await send?.(url, init)) as Response;
		const { digest, ...body } = await new Response(init?.body).json();
		recorded.push(digest);
		if (digest !== digestNow())
			return Response.json({ error: "team_member_removal_changed" }, { status: 409 });
		return (await send?.(url, { ...init, body: JSON.stringify(body) })) as Response;
	});
	return recorded;
}

it("sends the coordinator's digest with the removal, and only when there is one", async () => {
	const recorded = withDigests(() => "digest-1");
	expect(await commit(await ready())).toMatchObject({ state: "removed" });
	expect(recorded).toEqual(["digest-1"]);
});

it("asks for another review when the coordinator's digest changed, before or in the save", async () => {
	let digests = ["shown"];
	const recorded = withDigests(() => (digests.length > 1 ? digests.shift() : digests[0]) ?? "");
	const preview = await ready();
	const stale = { state: "rejected", error: "removal_preview_stale" };

	digests = ["another"];
	expect(await commit(preview)).toEqual(stale);
	expect(recorded).toEqual([]);

	digests = ["shown", "another"];
	expect(await commit(preview)).toEqual(stale);
	expect(recorded).toEqual(["shown"]);
	expect(isTeamMemberRemoved(db, team, "ada")).toBe(false);
	expect(coordinator.membersOf("work")).toEqual(["laptop", "other"]);
});

it("shows no preview when the coordinator doesn't say what the removal ends", async () => {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) =>
		url.endsWith("/team-member-removals/preview")
			? Response.json({ version: 1, access: { ended: 2 } })
			: ((await send?.(url, init)) as Response),
	);
	expect(await previewTeamMemberRemoval(db, ada(), context)).toEqual({
		state: "rejected",
		error: "coordinator_unavailable",
	});
});

it("still shows a Space that is shared with the removed person directly", async () => {
	await commit(await ready(), [
		{ scopeId: "listed", deviceId: "phone", decision: "take_out" as never },
	]);
	expect(await ready()).toMatchObject({
		alreadyRemoved: true,
		ownEntries: { spaces: [] },
		teamAccess: { ended: 0, otherTeamsKeep: true, sharedDirectly: [{ scopeId: "direct" }] },
	});
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'identity'");
	expect(await previewTeamMemberRemoval(db, ada(), context)).toMatchObject({
		error: "member_already_removed",
		accessChecked: true,
	});
});

const invite = (id: string, kind?: "team" | "space") =>
	claimedInvitation(coordinator, { groupId: GROUP, identityId: "ada" }, { id, kind });

it("cancels the person's email invitations, also one that arrives after the preview", async () => {
	const states = [invite("first"), invite("to-a-space", "space")];
	const preview = await ready();
	expect(preview.emailInvitations).toEqual({ checked: true, cancelled: 2, spacesOpen: 0 });
	expect(states.map((state) => state())).toEqual(["claimed", "claimed"]);

	states.push(invite("second"));
	expect(await commit(preview)).toMatchObject({
		state: "removed",
		emailInvitations: { checked: true, cancelled: 3, spacesOpen: 0 },
	});
	expect(states.map((state) => state())).toEqual(["cancelled", "cancelled", "cancelled"]);
});

it("cancels an email invitation that an earlier removal left open", async () => {
	await commit(await ready(), [
		{ scopeId: "listed", deviceId: "phone", decision: "take_out" as never },
	]);
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'identity'");
	const state = invite("left-open");

	const preview = await ready();
	expect(preview).toMatchObject({ alreadyRemoved: true, emailInvitations: { cancelled: 1 } });
	expect(await commit(preview, [])).toMatchObject({ emailInvitations: { cancelled: 1 } });
	expect(state()).toBe("cancelled");
});

it("can be run again when the coordinator couldn't check what an earlier removal left open", async () => {
	await commit(await ready(), [
		{ scopeId: "listed", deviceId: "phone", decision: "take_out" as never },
	]);
	coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'identity'");
	const state = invite("left-open");
	const send = coordinator.fetch.getMockImplementation();
	sayAboutInvitations({ checked: false });

	const preview = await ready();
	expect(preview).toMatchObject({ alreadyRemoved: true, emailInvitations: { checked: false } });
	coordinator.fetch.mockImplementation(send as never);
	expect(await commit(preview, [])).toMatchObject({
		state: "removed",
		emailInvitations: { checked: true, cancelled: 1 },
	});
	expect(state()).toBe("cancelled");
});

it("says whether the coordinator offers email invitations, and asks only for the review", async () => {
	expect("canInviteByEmail" in (await ready())).toBe(false);
	const asked = offerEmailInvitations(coordinator);
	const preview = await ready();
	expect(preview.canInviteByEmail).toBe(true);
	expect(await commit(preview)).toMatchObject({ state: "removed" });
	expect(asked()).toBe(1);
});

it("removes the person when the coordinator can't say whether it offers email invitations", async () => {
	const asked = offerEmailInvitations(coordinator, 500);
	const preview = await ready();
	expect("canInviteByEmail" in preview).toBe(false);
	expect(asked()).toBe(1);
	expect(await commit(preview)).toMatchObject({ state: "removed" });
});

/** Changes what the coordinator says about invitations, in the preview and in the answer. */
function sayAboutInvitations(invitations: unknown) {
	const send = coordinator.fetch.getMockImplementation();
	coordinator.fetch.mockImplementation(async (url, init) => {
		const answer = (await send?.(url, init)) as Response;
		if (init.method !== "POST" || !/\/team-member-removals(\/preview)?$/u.test(url)) return answer;
		return Response.json({ ...(await answer.json()), invitations }, { status: answer.status });
	});
}

it.each([
	["an older coordinator says nothing", undefined, undefined],
	["the coordinator couldn't check", { checked: false }, { checked: false }],
	[
		"the numbers can't be read",
		{ checked: true, cancelled: -1, spaces_open: 0 },
		{ checked: false },
	],
	["a number is missing", { checked: true, cancelled: 1 }, { checked: false }],
])("removes the person when %s about email invitations", async (_name, said, shown) => {
	sayAboutInvitations(said);
	const preview = await ready();
	expect(preview.emailInvitations).toEqual(shown);
	const result = await commit(preview);
	expect(result.state).toBe("removed");
	expect(result).toMatchObject(shown ? { emailInvitations: shown } : {});
	expect("emailInvitations" in result).toBe(shown !== undefined);
});
