import { resolve } from "node:path";
import { assert } from "../lib/assert.js";
import { COORDINATOR_HTTPS_URL, serveCoordinatorOverHttps, TLS_ENV } from "../lib/coordinator-https.js";
import { listInventoryProjects } from "../lib/project-share.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import {
	assertHoldsNone,
	createTeamWithProject,
	type FixtureProject,
	OWNER,
	ownerTitlesWith,
	remember,
	setUpFirstDevice,
	titlesOn,
	waitForTitles,
} from "../lib/team-devices.js";
import {
	ACCOUNT_SERVER,
	type Account,
	adoptGroup,
	approve,
	assertNotLogged,
	confirmOwner,
	invitationView,
	invite,
	listedStatus,
	openLink,
	personOn,
	refresh,
	review,
	settledInvitation,
	shareSpaceWithTeam,
	signIn,
} from "../lib/team-invitation.js";
import { readConfig, restartServer, startServer, waitForServer } from "../lib/viewer.js";
import {
	addKnownPersonByName,
	approveKnownPerson,
	addUnlinkedPersonByName,
	assertNoAccessYet,
	deviceState,
	endWithoutAccess,
	GUEST,
	type InvitedTeam,
	invitedMachine,
	joinWithOlderLink,
	NEWCOMER_DESKTOP,
	removePerson,
	TEAMMATE,
} from "./team-invitation-outcomes.js";

/*
 * Email invitations to a Team, in a group whose access the coordinator manages. The admin invites
 * someone who has never used codemem. The person opens the link on a new machine, signs in, and
 * waits. The admin compares the device and approves. The person signs in once more and is on the
 * Team, and memories sync in both directions. What else can become of an invitation follows, in
 * team-invitation-outcomes.ts.
 *
 * Google is made up, and links are turned on only in the containers. Everything else is the code
 * that ships, and every step goes through the Viewer's routes or the CLI.
 */

export const TEAM_INVITATION_COMPOSE = resolve("docker-compose.e2e-team-invitation.yml");
/** Runs the same scenario on the Worker with D1. */
export const TEAM_INVITATION_WORKER_COMPOSE = resolve("docker-compose.e2e-team-invitation-worker.yml");

const SHARED: FixtureProject = {
	cwd: "/workspace/invitation-research",
	project: "invitation-research",
	gitRemote: "https://git.example.invalid/e2e/invitation-research.git",
};
const SECOND: FixtureProject = {
	cwd: "/workspace/invitation-design",
	project: "invitation-design",
	gitRemote: "https://git.example.invalid/e2e/invitation-design.git",
};
const THIRD: FixtureProject = {
	cwd: "/workspace/invitation-planning",
	project: "invitation-planning",
	gitRemote: "https://git.example.invalid/e2e/invitation-planning.git",
};
const KEPT: FixtureProject = { cwd: "/workspace/e2e-fixture-1", project: "e2e-project-beta" };
const TEAM_NAME = "Research";
const SECOND_TEAM_NAME = "Design";
const THIRD_TEAM_NAME = "Planning";

export const NEWCOMER = "peer-b";
const OWNER_ACCOUNT: Account = { sub: "google-owner", email: "owner@example.test" };
const NEWCOMER_ACCOUNT = { sub: "google-newcomer", email: "newcomer@example.test" };

/** The coordinator, the admin's device and every device that somebody is invited on. */
export async function startFleet(ctx: ScenarioContext): Promise<void> {
	ctx.compose.down("00-compose-down-pre", true);
	const devices = [OWNER, NEWCOMER, NEWCOMER_DESKTOP, GUEST, TEAMMATE];
	ctx.compose.up(["coordinator", ...devices], "01-compose-up");
	ctx.compose.ps("02-compose-ps");
	await serveCoordinatorOverHttps(ctx, devices, "02");
}

/** The admin's device, with three Teams that have one Project each, in a group that it then adopts. */
export async function setUpTeams(ctx: ScenarioContext) {
	setUpFirstDevice(ctx, { coordinatorUrl: COORDINATOR_HTTPS_URL, env: TLS_ENV });
	startServer(ctx, OWNER, "10-start-admin", ACCOUNT_SERVER);
	await waitForServer(ctx, OWNER, "11-admin-ready");
	await confirmOwner(ctx, OWNER_ACCOUNT, "11-admin-account");
	const marker = ({ project }: FixtureProject) => `${project} before anyone joins`;
	for (const project of [SHARED, SECOND, THIRD, KEPT])
		remember(ctx, project, marker(project), `12-admin-${project.project}`);
	const projects = await listInventoryProjects(ctx, OWNER, "14-admin-projects");
	const teamWith = async (project: FixtureProject, displayName: string): Promise<InvitedTeam> => {
		const listed = projects.find((item) => item.workspace_identity === project.gitRemote);
		assert(listed, `fixture Projects: ${JSON.stringify(projects)}`);
		const teamId = await createTeamWithProject(ctx, listed, displayName, { waitForOwnDevice: true });
		const titles = await ownerTitlesWith(ctx, marker(project), "project", `23-titles-${project.project}`);
		return { teamId, project, titles };
	};
	const research = await teamWith(SHARED, TEAM_NAME);
	const design = await teamWith(SECOND, SECOND_TEAM_NAME);
	const planning = await teamWith(THIRD, THIRD_TEAM_NAME);
	const teams = [research, design, planning];
	const kept = await ownerTitlesWith(ctx, marker(KEPT), "local", "24-admin-kept-titles");
	await joinWithOlderLink(ctx, research.teamId);
	await adoptGroup(ctx, teams.map(({ teamId }) => teamId), "25-adopt-group");
	for (const { teamId, project } of teams)
		await shareSpaceWithTeam(ctx, { teamId, project: project.project, artifact: `26-share-${project.project}` });
	return { research, design, planning, kept };
}

/** A person without an account, from the invitation to the Team. */
async function joinAsNewcomer(ctx: ScenarioContext, teamId: string) {
	const service = NEWCOMER;
	const account = NEWCOMER_ACCOUNT;
	await invitedMachine(ctx, service, "Newcomer Laptop", "30-newcomer");
	const { invitationId, link } = await invite(ctx, teamId, account.email, "34-invite");
	assert(link.startsWith(`${COORDINATOR_HTTPS_URL}/person-invitations/v1#`), "the link has another address");
	const opened = openLink(ctx, service, link, "35-open-link");
	assert(opened.invitation?.state === "sign_in_needed", `after opening: ${JSON.stringify(opened)}`);
	const before = deviceState(ctx, service, "36-newcomer");

	const first = await signIn(ctx, service, { view: opened, account, artifact: "38-first-sign-in" });
	const { device } = opened;
	assert(
		device && first[0]?.includes(device.name) && first[0].includes(device.shortKey),
		`the browser doesn't show the device: ${first[0]}`,
	);
	assert(first.at(-1)?.startsWith("Waiting for approval"), `first sign-in: ${first.join("\n")}`);
	assert(!first.join("\n").includes(TEAM_NAME), "the browser names the Team before the approval");
	const waiting = await refresh(ctx, service, opened, "39-check-again");
	assert(waiting.invitation?.state === "waiting", `after the sign-in: ${JSON.stringify(waiting)}`);

	restartServer(ctx, service, "40-restart-while-waiting", ACCOUNT_SERVER);
	await waitForServer(ctx, service, "41-newcomer-ready-again");
	const resumed = invitationView(ctx, service, "42-after-restart");
	assert(
		resumed.invitation?.state === "waiting" && resumed.invitation.key === waiting.invitation.key,
		`after the restart: ${JSON.stringify(resumed)}`,
	);
	assertNoAccessYet(ctx, service, before, "43-before-approval");

	assert((await listedStatus(ctx, teamId, invitationId, "44-list")) === "needs_approval", "not listed for approval");
	const reviewed = await review(ctx, teamId, invitationId, "45-review");
	assert(
		JSON.stringify(reviewed.device) === JSON.stringify(device),
		`the admin sees another device than the person: ${JSON.stringify(reviewed.device)}`,
	);
	assert(
		reviewed.person === "first_time" && reviewed.spaces.length === 1,
		`what the admin approves: ${JSON.stringify(reviewed)}`,
	);
	await approve(ctx, { teamId, invitationId, reviewed, artifact: "46-approve" });
	assert(
		(await listedStatus(ctx, teamId, invitationId, "47-list")) === "waiting_for_sign_in",
		"not listed as approved",
	);
	assertNoAccessYet(ctx, service, before, "48-after-approval");

	const approved = await refresh(ctx, service, resumed, "49-check-approved");
	assert(approved.invitation?.state === "approved", `after the approval: ${JSON.stringify(approved)}`);
	const second = await signIn(ctx, service, { view: approved, account, artifact: "50-second-sign-in" });
	assert(
		second.some((page) => page.includes(`Joining adds you to ${TEAM_NAME} and links this device to your account.`)),
		`second sign-in: ${second.join("\n")}`,
	);
	return link;
}

/** The new device starts to sync, and memories arrive in both directions. */
async function assertSyncs(ctx: ScenarioContext, titles: { team: string[]; kept: string[] }): Promise<void> {
	const joined = await settledInvitation(ctx, NEWCOMER, "51-joined");
	assert(
		joined.invitation?.state === "joined" && joined.problem === null,
		`after the join: ${JSON.stringify(joined)}`,
	);
	assert(
		joined.joined?.teamName === TEAM_NAME && joined.joined.access === "all",
		`what the person joined: ${JSON.stringify(joined.joined)}`,
	);
	const config = readConfig(ctx, NEWCOMER, "52-joined-config");
	assert(
		config.sync_enabled === true && config.sync_coordinator_url === COORDINATOR_HTTPS_URL,
		`the config after the join: ${JSON.stringify(config)}`,
	);
	assert(joined.restartNeeded, "the Viewer doesn't ask for the restart that starts sync");
	restartServer(ctx, NEWCOMER, "53-restart-to-sync", ACCOUNT_SERVER);
	await waitForServer(ctx, NEWCOMER, "54-newcomer-ready");

	await waitForTitles(ctx, NEWCOMER, titles.team, "55-newcomer-receives");
	remember(ctx, SHARED, "invitation shared by the newcomer", "56-newcomer-shared", NEWCOMER);
	await waitForTitles(ctx, OWNER, ["invitation shared by the newcomer"], "57-admin-receives");
	assertHoldsNone(
		titlesOn(ctx, NEWCOMER, "58-newcomer-final"),
		titles.kept,
		NEWCOMER,
		"the Project the admin kept",
	);
}

export async function runTeamInvitationScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Team invitations by email: the admin invites someone who has never used codemem. The person opens the link on a new machine, signs in and waits, also over a restart. The admin approves, the person signs in once more, and memories sync in both directions. Then the same person joins a second Team, invitations end with another account, a cancellation and their expiry, people who already share with the admin connect a new device, and the admin removes the first person from the first Team.",
	);
	await startFleet(ctx);
	const { research, design, planning, kept } = await setUpTeams(ctx);
	const link = await joinAsNewcomer(ctx, research.teamId);
	await assertSyncs(ctx, { team: research.titles, kept });
	const identityId = personOn(ctx, NEWCOMER, "59-newcomer-person");
	const words = { "the Team's name": TEAM_NAME, "the link's secret": new URL(link).hash.slice(1) };
	assertNotLogged(ctx, NEWCOMER, { words, artifact: "59-newcomer-logs" });

	const person = { account: NEWCOMER_ACCOUNT, identityId, device: NEWCOMER };
	await approveKnownPerson(ctx, design, person);
	await endWithoutAccess(ctx, design.teamId);
	await addUnlinkedPersonByName(ctx, design, planning);
	await addKnownPersonByName(ctx, planning, person);
	await removePerson(ctx, { from: research, stays: design, identityId, device: NEWCOMER });

	if (!ctx.keepStackOnFailure) ctx.compose.down("99-compose-down-post");
}
