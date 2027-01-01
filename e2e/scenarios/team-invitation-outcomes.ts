import { assert } from "../lib/assert.js";
import { readPeerIdentity } from "../lib/coordinator.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import {
	assertHoldsNone,
	type FixtureProject,
	freshMachine,
	inviteAndAccept,
	OWNER,
	remember,
	titlesOn,
	waitForTitles,
} from "../lib/team-devices.js";
import {
	ACCOUNT_SERVER,
	type Account,
	accessRows,
	addByName,
	approve,
	cancel,
	type InvitationView,
	invite,
	inviteForSeconds,
	listedStatus,
	openLink,
	peopleToAdd,
	requestAddByName,
	requestApproval,
	refresh,
	removeFromTeam,
	requestReview,
	review,
	settledInvitation,
	signIn,
	startSignIn,
	turnOnInvitationLinks,
	useAccount,
} from "../lib/team-invitation.js";
import { readConfig, startServer, waitForServer } from "../lib/viewer.js";
import { waitFor } from "../lib/wait.js";

/* What else can become of a Team invitation, after a new person has joined the first Team. */

export const NEWCOMER_DESKTOP = "peer-c";
export const GUEST = "peer-d";
export const TEAMMATE = "peer-e";
const TEAMMATE_NAME = "Teammate";
const TEAMMATE_ACCOUNT: Account = { sub: "google-teammate", email: "teammate@example.test" };
const GUEST_ACCOUNT: Account = { sub: "google-guest", email: "guest@example.test" };

export interface InvitedTeam {
	teamId: string;
	project: FixtureProject;
	/** What the Team had before anyone was invited. */
	titles: string[];
}

/** A new machine that can open invitation links. */
export async function invitedMachine(
	ctx: ScenarioContext,
	service: string,
	name: string,
	artifact: string,
): Promise<void> {
	freshMachine(ctx, service, name, artifact);
	startServer(ctx, service, `${artifact}-start`, ACCOUNT_SERVER);
	await waitForServer(ctx, service, `${artifact}-ready`);
	await turnOnInvitationLinks(ctx, service, `${artifact}-links`);
}

export function deviceState(ctx: ScenarioContext, service: string, artifact: string) {
	return {
		deviceId: readPeerIdentity(ctx, service, `${artifact}-identity`).device_id,
		config: JSON.stringify(readConfig(ctx, service, `${artifact}-config`)),
	};
}

/** Nothing on the device or the coordinator gives the device any access, and it isn't set up. */
export function assertNoAccessYet(
	ctx: ScenarioContext,
	service: string,
	before: ReturnType<typeof deviceState>,
	artifact: string,
): void {
	const rows = accessRows(ctx, before.deviceId, `${artifact}-rows`);
	assert(
		rows.enrolled === 0 && rows.memberships === 0,
		`${service} has access before it joins: ${JSON.stringify(rows)}`,
	);
	const config = JSON.stringify(readConfig(ctx, service, `${artifact}-config`));
	assert(config === before.config, `the config of ${service} changed before it joins: ${config}`);
	const held = titlesOn(ctx, service, `${artifact}-titles`);
	assert(held.size === 0, `${service} has memories before it joins: ${[...held].join(", ")}`);
}

export const stateIs = (view: InvitationView, state: string, when: string) =>
	assert(view.invitation?.state === state, `${when}: ${JSON.stringify(view)}`);

interface KnownPerson {
	account: Account;
	identityId: string;
	/** The device that is registered as theirs. */
	device: string;
}

/** The person opens a new invitation on a device and signs in, until it waits for an admin. */
export async function waitForAdmin(
	ctx: ScenarioContext,
	options: { service: string; teamId: string; account: Account; replaces?: boolean; artifact: string },
) {
	const { service, teamId, account, replaces, artifact } = options;
	const { invitationId, link } = await invite(ctx, teamId, account.email, `${artifact}-invite`);
	const opened = openLink(ctx, service, link, `${artifact}-open`, { replaces });
	const pages = await signIn(ctx, service, { view: opened, account, artifact: `${artifact}-sign-in` });
	assert(pages.at(-1)?.startsWith("Waiting for approval"), `known person: ${pages.join("\n")}`);
	const view = await refresh(ctx, service, opened, `${artifact}-waiting`);
	stateIs(view, "waiting", "after the known person's sign-in");
	return { invitationId, view };
}

/**
 * Someone whose account the coordinator knows, invited to another Team on a device that is already
 * theirs. The approval adds them at once, so there is no second sign-in.
 */
export async function approveKnownPerson(
	ctx: ScenarioContext,
	team: InvitedTeam,
	person: KnownPerson,
): Promise<void> {
	const { teamId } = team;
	const { account, device } = person;
	const { invitationId, view } = await waitForAdmin(ctx, { service: device, teamId, account, artifact: "60-known" });
	const reviewed = await review(ctx, teamId, invitationId, "61-review-known");
	assert(
		reviewed.person === "known" && person.identityId.includes(reviewed.shortId),
		`the admin isn't shown the same person: ${JSON.stringify(reviewed)}`,
	);
	assertHoldsNone(titlesOn(ctx, device, "62-before"), team.titles, device, "the second Team's memories too early");
	await approve(ctx, { teamId, invitationId, reviewed, artifact: "63-approve-known" });
	const joined = await refresh(ctx, device, view, "64-known-joined");
	stateIs(joined, "joined", "after the known person's approval");
	assert(!joined.restartNeeded, "a device that already syncs is told to restart");
	await waitForTitles(ctx, device, team.titles, "65-known-receives");
}

/**
 * The same person on a device that isn't registered as theirs. No admin can approve it, and it gets
 * nothing. They connect it with "Add a device" and sign in there. Then the admin adds the person to
 * the Team by name, and both of their devices get its memories.
 */
export async function addKnownPersonByName(
	ctx: ScenarioContext,
	team: InvitedTeam,
	person: KnownPerson,
): Promise<void> {
	const { teamId } = team;
	const { account, identityId, device } = person;
	const service = NEWCOMER_DESKTOP;
	await invitedMachine(ctx, service, "Newcomer Desktop", "70-desktop");
	const before = deviceState(ctx, service, "71-desktop");
	const { invitationId } = await waitForAdmin(ctx, { service, teamId, account, artifact: "72-new-device" });
	const refused = await requestReview(ctx, teamId, invitationId, "73-review-new-device");
	assert(
		refused.status === 409 && refused.body.detail?.includes("This device isn't registered as theirs"),
		`the review of an unregistered device: ${JSON.stringify(refused)}`,
	);
	assertNoAccessYet(ctx, service, before, "74-new-device");
	await cancel(ctx, teamId, invitationId, "75-cancel-new-device");

	await inviteAndAccept(ctx, {
		from: device,
		target: { kind: "add_device", target_identity_id: identityId },
		device: service,
		deviceName: "Newcomer Desktop",
		server: ACCOUNT_SERVER,
		artifact: "76-add-device",
	});
	await useAccount(ctx, { service, intent: "sign_in", account, artifact: "77-desktop-account" });
	const { devices } = await addByName(ctx, { teamId, identityId, artifact: "78-add-by-name" });
	assert(
		devices.length === 2 && devices.every(({ state }) => state === "included"),
		`the person's devices: ${JSON.stringify(devices)}`,
	);
	for (const receiver of [device, service]) await waitForTitles(ctx, receiver, team.titles, `79-${receiver}-receives`);
}

/** Joined with an older link, before the coordinator managed the group. No account is linked. */
export async function joinWithOlderLink(ctx: ScenarioContext, teamId: string): Promise<void> {
	await invitedMachine(ctx, TEAMMATE, "Teammate Laptop", "15-teammate");
	await inviteAndAccept(ctx, {
		target: { kind: "team_member", policy_team_id: teamId },
		device: TEAMMATE,
		deviceName: "Teammate Laptop",
		recipientName: TEAMMATE_NAME,
		server: ACCOUNT_SERVER,
		artifact: "16-teammate-joins",
	});
}

/**
 * That person opens an email invitation on a new device. Their account is unknown, so the admin sees
 * someone new. Once they link the account on the device that they already use, the coordinator
 * refuses to make them a second person. Connecting the new device works while that invitation waits.
 * An invitation to `later`, opened before the new device is connected, can be approved afterwards.
 */
export async function addUnlinkedPersonByName(
	ctx: ScenarioContext,
	team: InvitedTeam,
	later: InvitedTeam,
): Promise<void> {
	const { teamId } = team;
	const service = GUEST;
	const account = TEAMMATE_ACCOUNT;
	const { invitationId } = await waitForAdmin(ctx, { service, teamId, account, artifact: "120-unlinked" });
	const reviewed = await review(ctx, teamId, invitationId, "121-review-unlinked");
	assert(reviewed.person === "first_time", `an unknown account: ${JSON.stringify(reviewed)}`);
	await useAccount(ctx, { service: TEAMMATE, intent: "connect", account, artifact: "122-link-account" });
	const refused = await requestApproval(ctx, { teamId, invitationId, reviewed, artifact: "123-approve-second-person" });
	assert(refused.status === 409, `approving a second person: ${JSON.stringify(refused)}`);

	const next = await waitForAdmin(ctx, {
		service,
		teamId: later.teamId,
		account,
		replaces: true,
		artifact: "123-later",
	});
	const notYet = await requestReview(ctx, later.teamId, next.invitationId, "123-review-too-early");
	assert(
		notYet.status === 409 && notYet.body.detail?.includes("This device isn't registered as theirs"),
		`the review before the device is connected: ${JSON.stringify(notYet)}`,
	);

	const named = (await peopleToAdd(ctx, teamId, "124-people")).filter(({ name }) => name === TEAMMATE_NAME);
	const [person] = named;
	assert(person && named.length === 1, `the admin knows the person once: ${JSON.stringify(named)}`);
	const { identityId } = person;
	await inviteAndAccept(ctx, {
		from: TEAMMATE,
		target: { kind: "add_device", target_identity_id: identityId },
		device: service,
		deviceName: "Teammate Desktop",
		server: ACCOUNT_SERVER,
		artifact: "125-add-device",
	});
	const early = await requestAddByName(ctx, { teamId, identityId, artifact: "125-add-too-early" });
	assert(
		early.status === 409 && JSON.stringify(early.body).includes("space_access_refused"),
		`adding the person before the new device's sign-in: ${JSON.stringify(early)}`,
	);
	const { device_id: deviceId } = readPeerIdentity(ctx, service, "125-identity");
	const { memberships } = accessRows(ctx, deviceId, "125-rows");
	assert(memberships === 0, `the new device is in ${memberships} Spaces before its sign-in`);
	await useAccount(ctx, { service, intent: "sign_in", account, artifact: "126-desktop-account" });
	await addByName(ctx, { teamId, identityId, artifact: "127-add-by-name" });
	for (const receiver of [TEAMMATE, service]) await waitForTitles(ctx, receiver, team.titles, `128-${receiver}-receives`);

	const known = await review(ctx, later.teamId, next.invitationId, "129-review-connected");
	assert(
		known.person === "known" && identityId.includes(known.shortId),
		`the admin isn't shown the same person: ${JSON.stringify(known)}`,
	);
	await approve(ctx, { teamId: later.teamId, invitationId: next.invitationId, reviewed: known, artifact: "130-approve" });
	stateIs(await refresh(ctx, service, next.view, "131-joined"), "joined", "after approving the connected device");
	await waitForTitles(ctx, service, later.titles, "132-connected-receives");
}

/** Each way in which an invitation ends without access, one after the other on one device. */
export async function endWithoutAccess(ctx: ScenarioContext, teamId: string): Promise<void> {
	const service = GUEST;
	const account = GUEST_ACCOUNT;
	await invitedMachine(ctx, service, "Guest Laptop", "80-guest");
	const before = deviceState(ctx, service, "81-guest");
	const open = async (artifact: string) => {
		const { invitationId, link } = await invite(ctx, teamId, account.email, `${artifact}-invite`);
		return { invitationId, view: openLink(ctx, service, link, `${artifact}-open`) };
	};
	const signInAndWait = async (view: InvitationView, artifact: string) => {
		await signIn(ctx, service, { view, account, artifact: `${artifact}-sign-in` });
		const waiting = await refresh(ctx, service, view, `${artifact}-waiting`);
		stateIs(waiting, "waiting", "after the guest's sign-in");
		return waiting;
	};

	// Another account changes nothing. The invited one still works, until the admin cancels.
	const wrong = await open("82-wrong-account");
	const other = { sub: "google-other", email: "other@example.test" };
	const pages = await signIn(ctx, service, { view: wrong.view, account: other, artifact: "83-other-sign-in" });
	assert(
		pages.at(-1)?.startsWith("Use the account you were invited with") && !pages.join().includes(account.email),
		`another account: ${pages.join("\n")}`,
	);
	stateIs(await refresh(ctx, service, wrong.view, "84-wrong-account"), "wrong_account", "after another account");
	assert(
		(await listedStatus(ctx, teamId, wrong.invitationId, "85-list")) === "invited",
		"another account changed the invitation",
	);
	const waiting = await signInAndWait(wrong.view, "86-right-account");
	await cancel(ctx, teamId, wrong.invitationId, "87-cancel-waiting");
	stateIs(await refresh(ctx, service, waiting, "88-cancelled"), "cancelled", "after the cancellation");

	// Cancelled before the sign-in: it doesn't start.
	const unused = await open("89-unused");
	await cancel(ctx, teamId, unused.invitationId, "90-cancel-unused");
	assert(!(await startSignIn(ctx, service, unused.view, "91-sign-in-cancelled")).url, "a cancelled invitation opens a sign-in");
	stateIs(await refresh(ctx, service, unused.view, "92-unavailable"), "unavailable", "cancelled before the sign-in");

	// Cancelled after the approval, while this device still shows that it can join.
	const approved = await open("93-approved");
	const first = await signInAndWait(approved.view, "94-approved");
	const reviewed = await review(ctx, teamId, approved.invitationId, "95-review-guest");
	await approve(ctx, { teamId, invitationId: approved.invitationId, reviewed, artifact: "96-approve-guest" });
	const ready = await refresh(ctx, service, first, "97-guest-approved");
	stateIs(ready, "approved", "after the guest's approval");
	await cancel(ctx, teamId, approved.invitationId, "98-cancel-approved");
	assert(!(await startSignIn(ctx, service, ready, "99-join-cancelled")).url, "a cancelled approval opens the second sign-in");
	stateIs(await settledInvitation(ctx, service, "100-join-refused"), "cancelled", "cancelled after the approval");

	await endByExpiry(ctx, teamId, signInAndWait);
	assertNoAccessYet(ctx, service, before, "109-guest-final");
}

async function endByExpiry(
	ctx: ScenarioContext,
	teamId: string,
	signInAndWait: (view: InvitationView, artifact: string) => Promise<InvitationView>,
): Promise<void> {
	const { email } = GUEST_ACCOUNT;
	// Long enough for a sign-in that first has to wait for the coordinator's request limit.
	const short = inviteForSeconds(ctx, { teamId, email, seconds: 100, artifact: "101-short-invite" });
	const opened = openLink(ctx, GUEST, short.link, "102-open-short");
	const waiting = await signInAndWait(opened, "103-short");
	await waitFor(
		async () =>
			stateIs(await refresh(ctx, GUEST, waiting, "104-expired"), "expired", "after the invitation's end"),
		// The coordinator answers ten of these questions in a minute.
		{ description: "the invitation's end", timeoutMs: 180_000, intervalMs: 7_000 },
	);
	assert(
		(await listedStatus(ctx, teamId, short.invitationId, "105-list-expired")) === null,
		"the admin's list still has the expired invitation",
	);
}

/** The admin removes the person from one Team. Their device keeps what the other Team shares. */
export async function removePerson(
	ctx: ScenarioContext,
	options: { from: InvitedTeam; stays: InvitedTeam; identityId: string; device: string },
): Promise<void> {
	const { from, stays, identityId, device } = options;
	const { device_id: deviceId } = readPeerIdentity(ctx, device, "109-identity");
	const before = accessRows(ctx, deviceId, "109-rows");
	await removeFromTeam(ctx, { teamId: from.teamId, identityId, artifact: "110-remove" });
	// Each Space syncs on its own, so a missing memory alone could also be one that is late.
	const after = accessRows(ctx, deviceId, "110-rows");
	assert(
		after.active === before.active - 1,
		`the device has access to ${after.active} Spaces after the removal, and had ${before.active}`,
	);
	remember(ctx, from.project, "written after the removal", "111-admin-after-removal");
	remember(ctx, stays.project, "written for the other Team", "112-admin-other-team");
	await waitForTitles(ctx, device, ["written for the other Team"], "113-still-receives");
	assertHoldsNone(titlesOn(ctx, device, "114-removed-final"), ["written after the removal"], device, "a memory of the Team that it left");
	assert(titlesOn(ctx, OWNER, "115-admin-final").has("written after the removal"), "the memory wasn't saved");
}
