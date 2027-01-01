import { resolve } from "node:path";
import { assert } from "../lib/assert.js";
import { readPeerIdentity } from "../lib/coordinator.js";
import { COORDINATOR_HTTPS_URL, serveCoordinatorOverHttps, TLS_ENV } from "../lib/coordinator-https.js";
import { listInventoryProjects } from "../lib/project-share.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import {
	assertHoldsNone,
	createTeamWithProject,
	type FixtureProject,
	freshMachine,
	OWNER,
	ownerTitlesWith,
	remember,
	setUpFirstDevice,
	titlesOn,
	waitForTitles,
} from "../lib/team-devices.js";
import {
	accessRows,
	ADMIN_SERVER,
	adoptGroup,
	approve,
	assertNotLogged,
	INVITED_SERVER,
	invitationView,
	invite,
	listedStatus,
	openLink,
	refresh,
	review,
	settledInvitation,
	shareSpaceWithTeam,
	signIn,
	turnOnInvitationLinks,
} from "../lib/team-invitation.js";
import { readConfig, restartServer, startServer, waitForServer } from "../lib/viewer.js";

/*
 * Email invitations to a Team, in a group whose access the coordinator manages. The admin invites
 * someone who has never used codemem. The person opens the link on a new machine, signs in, and
 * waits. The admin compares the device and approves. The person signs in once more and is on the
 * Team, and memories sync in both directions.
 *
 * Google is made up, and links are turned on only in the containers. Everything else is the code
 * that ships, and every step goes through the Viewer's routes or the CLI.
 */

export const TEAM_INVITATION_COMPOSE = resolve("docker-compose.e2e-team-invitation.yml");

const SHARED: FixtureProject = {
	cwd: "/workspace/invitation-research",
	project: "invitation-research",
	gitRemote: "https://git.example.invalid/e2e/invitation-research.git",
};
const KEPT: FixtureProject = { cwd: "/workspace/e2e-fixture-1", project: "e2e-project-beta" };
const TEAM_NAME = "Research";

const NEWCOMER = "peer-b";
const NEWCOMER_ACCOUNT = { sub: "google-newcomer", email: "newcomer@example.test" };

/** The admin's device, with a Team that has one Project, in a group that it then adopts. */
async function setUpTeam(ctx: ScenarioContext) {
	setUpFirstDevice(ctx, { coordinatorUrl: COORDINATOR_HTTPS_URL, env: TLS_ENV });
	startServer(ctx, OWNER, "10-start-admin", ADMIN_SERVER);
	await waitForServer(ctx, OWNER, "11-admin-ready");
	remember(ctx, SHARED, "invitation shared before anyone joins", "12-admin-shared");
	remember(ctx, KEPT, "invitation kept before anyone joins", "13-admin-kept");
	const projects = await listInventoryProjects(ctx, OWNER, "14-admin-projects");
	const shared = projects.find((project) => project.workspace_identity === SHARED.gitRemote);
	assert(shared, `fixture Projects: ${JSON.stringify(projects)}`);
	const teamId = await createTeamWithProject(ctx, shared);
	const titles = await ownerTitlesWith(ctx, "invitation shared before anyone joins", "project", "23-admin-shared-titles");
	const kept = await ownerTitlesWith(ctx, "invitation kept before anyone joins", "local", "24-admin-kept-titles");
	adoptGroup(ctx, teamId, "25-adopt-group");
	await shareSpaceWithTeam(ctx, teamId, "26-share-space");
	return { teamId, titles, kept };
}

/** Nothing on the device or the coordinator gives the device any access yet. */
function assertNoAccessYet(
	ctx: ScenarioContext,
	before: { deviceId: string; config: Record<string, unknown> },
	artifact: string,
): void {
	const rows = accessRows(ctx, before.deviceId, `${artifact}-rows`);
	assert(rows.enrolled === 0 && rows.memberships === 0, `access before the join: ${JSON.stringify(rows)}`);
	const config = readConfig(ctx, NEWCOMER, `${artifact}-config`);
	assert(
		JSON.stringify(config) === JSON.stringify(before.config),
		`the config changed before the join: ${JSON.stringify(config)}`,
	);
	const held = titlesOn(ctx, NEWCOMER, `${artifact}-titles`);
	assert(held.size === 0, `memories before the join: ${[...held].join(", ")}`);
}

/** A person without an account, from the invitation to the Team. Returns the link. */
async function joinAsNewcomer(ctx: ScenarioContext, teamId: string): Promise<string> {
	const service = NEWCOMER;
	const account = NEWCOMER_ACCOUNT;
	freshMachine(ctx, service, "Newcomer Laptop", "30-newcomer");
	startServer(ctx, service, "31-start-newcomer", INVITED_SERVER);
	await waitForServer(ctx, service, "32-newcomer-ready");
	await turnOnInvitationLinks(ctx, service, "33-links");

	const { invitationId, link } = await invite(ctx, teamId, account.email, "34-invite");
	assert(link.startsWith(`${COORDINATOR_HTTPS_URL}/person-invitations/v1#`), "the link has another address");
	const opened = openLink(ctx, service, link, "35-open-link");
	assert(opened.invitation?.state === "sign_in_needed", `after opening: ${JSON.stringify(opened)}`);
	const before = {
		deviceId: readPeerIdentity(ctx, service, "36-newcomer-identity").device_id,
		config: readConfig(ctx, service, "37-newcomer-config"),
	};

	const first = signIn(ctx, service, { view: opened, account, artifact: "38-first-sign-in" });
	const { device } = opened;
	assert(
		device && first[0]?.includes(device.name) && first[0].includes(device.shortKey),
		`the browser doesn't show the device: ${first[0]}`,
	);
	assert(first.at(-1)?.startsWith("Waiting for approval"), `first sign-in: ${first.join("\n")}`);
	assert(!first.join("\n").includes(TEAM_NAME), "the browser names the Team before the approval");
	const waiting = refresh(ctx, service, opened, "39-check-again");
	assert(waiting.invitation?.state === "waiting", `after the sign-in: ${JSON.stringify(waiting)}`);

	restartServer(ctx, service, "40-restart-while-waiting", INVITED_SERVER);
	await waitForServer(ctx, service, "41-newcomer-ready-again");
	const resumed = invitationView(ctx, service, "42-after-restart");
	assert(
		resumed.invitation?.state === "waiting" && resumed.invitation.key === waiting.invitation.key,
		`after the restart: ${JSON.stringify(resumed)}`,
	);
	assertNoAccessYet(ctx, before, "43-before-approval");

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
	assertNoAccessYet(ctx, before, "48-after-approval");

	const approved = refresh(ctx, service, resumed, "49-check-approved");
	assert(approved.invitation?.state === "approved", `after the approval: ${JSON.stringify(approved)}`);
	const second = signIn(ctx, service, { view: approved, account, artifact: "50-second-sign-in" });
	assert(
		second.some((page) => page.includes(`Joining adds you to ${TEAM_NAME} and links this device to your account.`)),
		`second sign-in: ${second.join("\n")}`,
	);
	return link;
}

/** The new device starts to sync, and memories arrive in both directions. */
async function assertSyncs(ctx: ScenarioContext, team: { titles: string[]; kept: string[] }): Promise<void> {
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
	restartServer(ctx, NEWCOMER, "53-restart-to-sync", INVITED_SERVER);
	await waitForServer(ctx, NEWCOMER, "54-newcomer-ready");

	await waitForTitles(ctx, NEWCOMER, team.titles, "55-newcomer-receives");
	remember(ctx, SHARED, "invitation shared by the newcomer", "56-newcomer-shared", NEWCOMER);
	await waitForTitles(ctx, OWNER, ["invitation shared by the newcomer"], "57-admin-receives");
	assertHoldsNone(
		titlesOn(ctx, NEWCOMER, "58-newcomer-final"),
		team.kept,
		NEWCOMER,
		"the Project the admin kept",
	);
}

export async function runTeamInvitationScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Team invitations by email: the admin invites someone who has never used codemem. The person opens the link on a new machine, signs in and waits, also over a restart. The admin approves, the person signs in once more, and memories sync in both directions.",
	);
	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["coordinator", OWNER, NEWCOMER], "01-compose-up");
	ctx.compose.ps("02-compose-ps");
	await serveCoordinatorOverHttps(ctx, [OWNER, NEWCOMER], "02");

	const team = await setUpTeam(ctx);
	const link = await joinAsNewcomer(ctx, team.teamId);
	await assertSyncs(ctx, team);
	const words = { "the Team's name": TEAM_NAME, "the link's secret": new URL(link).hash.slice(1) };
	assertNotLogged(ctx, NEWCOMER, { words, artifact: "59-newcomer-logs" });

	if (!ctx.keepStackOnFailure) ctx.compose.down("99-compose-down-post");
}
