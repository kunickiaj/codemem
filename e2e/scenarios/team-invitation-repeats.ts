import { assert, assertStatus } from "../lib/assert.js";
import { readPeerIdentity } from "../lib/coordinator.js";
import { assertAllHappened, delayNextRequest, loseNextAnswer } from "../lib/coordinator-faults.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import { OWNER, waitForTitles } from "../lib/team-devices.js";
import {
	ACCOUNT_SERVER,
	type Account,
	accessRows,
	adminKnows,
	cancel,
	copyLink,
	invitationRequests,
	inviteForSeconds,
	listedFor,
	listedStatus,
	openLink,
	personOn,
	refresh,
	removablePeople,
	removeOnCommandLine,
	requestApproval,
	requestInvitation,
	review,
	settledInvitation,
	signIn,
	startSignIn,
	together,
} from "../lib/team-invitation.js";
import { restartServer, startServer, waitForServer } from "../lib/viewer.js";
import { NEWCOMER, setUpTeams, startFleet } from "./team-invitation.js";
import {
	assertNoAccessYet,
	deviceState,
	GUEST,
	type InvitedTeam,
	invitedMachine,
	NEWCOMER_DESKTOP,
	stateIs,
	waitForAdmin,
} from "./team-invitation-outcomes.js";

/* Team invitations when answers get lost, and when two changes meet. */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const account = (name: string): Account => ({ sub: `google-${name}`, email: `${name}@example.test` });

/** The coordinator saves every step of a new person, and each answer gets lost once. */
async function joinWithLostAnswers(ctx: ScenarioContext, team: InvitedTeam): Promise<void> {
	const { teamId } = team;
	const service = NEWCOMER;
	const person = account("unlucky");
	await invitedMachine(ctx, service, "Unlucky Laptop", "30-unlucky");

	loseNextAnswer(ctx, "/v1/admin/person-invitations", "31-lose-invitation");
	const invited = await requestInvitation(ctx, teamId, person.email, "32-invite");
	assert(
		invited.status !== 200 && invited.body.detail?.includes("Check the list of invitations"),
		`inviting without an answer: ${JSON.stringify(invited)}`,
	);
	const listed = await listedFor(ctx, teamId, person.email, "33-list");
	const [invitation] = listed;
	assert(invitation && listed.length === 1, `the invitation isn't listed once: ${JSON.stringify(listed)}`);
	const { invitationId } = invitation;
	const opened = openLink(ctx, service, await copyLink(ctx, teamId, invitationId, "34-copy-link"), "35-open");

	loseNextAnswer(ctx, "/v1/person-invitations/sign-ins", "36-lose-sign-in");
	const unstarted = await startSignIn(ctx, service, opened, "37-sign-in-lost");
	assert(!unstarted.url && unstarted.view?.problem === "unknown", `a lost sign-in: ${JSON.stringify(unstarted)}`);
	await signIn(ctx, service, { view: opened, account: person, artifact: "38-sign-in-again" });

	loseNextAnswer(ctx, "/v1/person-invitations/status", "39-lose-status");
	const unsure = await refresh(ctx, service, opened, "40-status-lost");
	assert(unsure.problem === "unknown", `a lost status: ${JSON.stringify(unsure)}`);
	stateIs(await refresh(ctx, service, opened, "41-status-again"), "waiting", "after asking again");

	const reviewed = await review(ctx, teamId, invitationId, "42-review");
	loseNextAnswer(ctx, "/approve", "43-lose-approval");
	const unconfirmed = await requestApproval(ctx, { teamId, invitationId, reviewed, artifact: "44-approve" });
	assert(
		unconfirmed.status !== 200 && unconfirmed.body.detail?.includes("Review the invitation again"),
		`approving without an answer: ${JSON.stringify(unconfirmed)}`,
	);
	assert((await review(ctx, teamId, invitationId, "45-review-again")).approval, "the review doesn't show the approval");
	const approved = await refresh(ctx, service, opened, "46-approved");
	stateIs(approved, "approved", "after an approval whose answer got lost");

	loseNextAnswer(ctx, "/v1/person-invitations/join-sign-ins", "47-lose-second-sign-in");
	const second = await startSignIn(ctx, service, approved, "48-second-sign-in-lost");
	assert(!second.url, `a lost second sign-in: ${JSON.stringify(second)}`);
	loseNextAnswer(ctx, "/v1/person-invitations/joins", "49-lose-join");
	await signIn(ctx, service, { view: approved, account: person, artifact: "50-second-sign-in" });
	// The device sends the same join again without asking the person.
	const joined = await settledInvitation(ctx, service, "51-joined");
	stateIs(joined, "joined", "after a join whose answer got lost");
	// The coordinator names the Team only in its first answer.
	assert(
		joined.problem === null && joined.joined?.access === "all" && joined.joined.teamName === null,
		`what they joined: ${JSON.stringify(joined)}`,
	);
	assertAllHappened(ctx, "52-all-lost");

	const { device_id: deviceId } = readPeerIdentity(ctx, service, "53-identity");
	const rows = accessRows(ctx, deviceId, "54-rows");
	assert(rows.enrolled === 1 && rows.memberships === 1, `joined more than once: ${JSON.stringify(rows)}`);
	restartServer(ctx, service, "55-restart-to-sync", ACCOUNT_SERVER);
	await waitForServer(ctx, service, "56-ready");
	await waitForTitles(ctx, service, team.titles, "57-receives");
}

/** An approval that meets a cancellation, and one that arrives after the invitation's end. */
async function approveTooLate(ctx: ScenarioContext, { teamId }: InvitedTeam): Promise<void> {
	const service = NEWCOMER_DESKTOP;
	const person = account("latecomer");
	await invitedMachine(ctx, service, "Latecomer Laptop", "60-latecomer");
	const before = deviceState(ctx, service, "61-latecomer");

	const { invitationId, view } = await waitForAdmin(ctx, { service, teamId, account: person, artifact: "62-cancelled" });
	const reviewed = await review(ctx, teamId, invitationId, "63-review");
	const [approval, cancellation] = together(
		ctx,
		[
			invitationRequests.approve({ teamId, invitationId, reviewed }),
			invitationRequests.cancel(teamId, invitationId),
		],
		"64-approve-and-cancel",
	);
	assert(
		cancellation?.status === 200 && (approval?.status === 200 || approval?.status === 409),
		`approving and cancelling at once: ${JSON.stringify([approval, cancellation])}`,
	);
	assert((await listedStatus(ctx, teamId, invitationId, "65-list")) === null, "the cancelled invitation is listed");
	stateIs(await refresh(ctx, service, view, "66-cancelled"), "cancelled", "after both changes");
	assertNoAccessYet(ctx, service, before, "67-cancelled");

	// Long enough for requests that first have to wait for the coordinator's request limit.
	const short = inviteForSeconds(ctx, { teamId, email: person.email, seconds: 100, artifact: "68-short-invite" });
	const opened = openLink(ctx, service, short.link, "69-open-short");
	await signIn(ctx, service, { view: opened, account: person, artifact: "70-short-sign-in" });
	const waiting = await refresh(ctx, service, opened, "71-short-waiting");
	stateIs(waiting, "waiting", "after the sign-in");
	const shortReview = await review(ctx, teamId, short.invitationId, "72-short-review");
	const end = Date.parse(waiting.invitation?.expiresAt ?? "");
	await sleep(end - 5_000 - Date.now());
	delayNextRequest(ctx, "/approve", 6_000, "73-delay-approval");
	const late = await requestApproval(ctx, {
		teamId,
		invitationId: short.invitationId,
		reviewed: shortReview,
		artifact: "74-approve-late",
	});
	assert(late.status === 409, `an approval that arrives after the end: ${JSON.stringify(late)}`);
	assertAllHappened(ctx, "75-arrived");
	stateIs(await refresh(ctx, service, waiting, "76-expired"), "expired", "after the end");
	assertNoAccessYet(ctx, service, before, "77-expired");
}

/**
 * Two approvals at once count as one. The admin cancels while the person's join is on its way. That
 * is how an approved person loses access before they joined: the Team lists them only afterwards.
 */
async function cancelWhileJoining(ctx: ScenarioContext, { teamId }: InvitedTeam): Promise<void> {
	const service = GUEST;
	const person = account("stopped");
	await invitedMachine(ctx, service, "Stopped Laptop", "80-stopped");
	const before = deviceState(ctx, service, "81-stopped");
	const { invitationId, view } = await waitForAdmin(ctx, { service, teamId, account: person, artifact: "82-stopped" });
	const reviewed = await review(ctx, teamId, invitationId, "83-review");
	const approve = invitationRequests.approve({ teamId, invitationId, reviewed });
	const approvals = together(ctx, [approve, approve], "84-approve-twice");
	assert(
		approvals.some(({ status }) => status === 200) && approvals.every(({ status }) => status === 200 || status === 409),
		`approving twice at once: ${JSON.stringify(approvals)}`,
	);
	const approved = await refresh(ctx, service, view, "85-approved");
	stateIs(approved, "approved", "after two approvals at once");

	delayNextRequest(ctx, "/v1/person-invitations/joins", 10_000, "86-delay-join");
	await signIn(ctx, service, { view: approved, account: person, artifact: "87-second-sign-in" });
	await cancel(ctx, teamId, invitationId, "88-cancel");
	const settled = await settledInvitation(ctx, service, "89-settled");
	assertAllHappened(ctx, "90-arrived");
	stateIs(settled, "cancelled", "a join that arrives after the cancellation");
	assertNoAccessYet(ctx, service, before, "91-stopped");
}

/**
 * Somebody joins while codemem is off on the admin's device, so that device has no record of them.
 * The admin can still remove them, because the coordinator has them in the Team.
 */
async function removeWithoutRecord(ctx: ScenarioContext, { teamId }: InvitedTeam): Promise<void> {
	const service = GUEST;
	const person = account("unseen");
	const { invitationId, view } = await waitForAdmin(ctx, { service, teamId, account: person, artifact: "92-unseen" });
	const reviewed = await review(ctx, teamId, invitationId, "93-review");
	const approval = await requestApproval(ctx, { teamId, invitationId, reviewed, artifact: "94-approve" });
	assert(approval.status === 200, `approving the person: ${JSON.stringify(approval)}`);
	const approved = await refresh(ctx, service, view, "95-approved");

	// Nothing starts codemem again in the new container.
	assertStatus(ctx.compose.restart(OWNER, "96-admin-off").status, 0, "the admin's device didn't restart");
	await signIn(ctx, service, { view: approved, account: person, artifact: "97-second-sign-in" });
	stateIs(await settledInvitation(ctx, service, "98-joined"), "joined", "while the admin's codemem is off");
	const identityId = personOn(ctx, service, "99-person");
	assert(identityId.includes(reviewed.shortId), `joined as ${identityId}, not as ${reviewed.shortId}`);
	const { device_id: deviceId } = readPeerIdentity(ctx, service, "99-identity");
	const joined = accessRows(ctx, deviceId, "100-rows");
	assert(joined.enrolled === 1 && joined.active === 1, `after the join: ${JSON.stringify(joined)}`);
	assert(!adminKnows(ctx, identityId, "101-admin-people"), "the admin's device already has a record of the person");

	const said = await removeOnCommandLine(ctx, { teamId, identityId, artifact: "102-remove" });
	assert(
		said.includes("Stopped Laptop (") && said.includes("is removed."),
		`removing a person without a record: ${said}`,
	);
	const removed = accessRows(ctx, deviceId, "103-rows");
	assert(removed.active === 0, `after the removal: ${JSON.stringify(removed)}`);

	startServer(ctx, OWNER, "104-admin-on", ACCOUNT_SERVER);
	await waitForServer(ctx, OWNER, "105-admin-ready");
	const people = await removablePeople(ctx, teamId, "106-people");
	assert(!people.includes(identityId), "the Viewer still offers to remove the person");
}

export async function runTeamInvitationRepeatsScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Team invitations when something goes wrong in between: the coordinator saves each step of a new person, but its answer gets lost, and the person still joins exactly once. An approval meets a cancellation, arrives after the invitation's end, or is sent twice. The admin cancels while an approved person's join is on its way, and removes somebody who joined while the admin's codemem was off.",
	);
	await startFleet(ctx);
	const { research, design } = await setUpTeams(ctx);
	await joinWithLostAnswers(ctx, research);
	await approveTooLate(ctx, design);
	await cancelWhileJoining(ctx, design);
	await removeWithoutRecord(ctx, design);
	if (!ctx.keepStackOnFailure) ctx.compose.down("99-compose-down-post");
}
