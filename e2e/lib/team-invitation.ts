import { stripVTControlCharacters } from "node:util";
import { assert, assertStatus } from "./assert.js";
import { ADMIN_SECRET, CLI_PREFIX, GROUP_ID, parseJson } from "./coordinator.js";
import { COORDINATOR_HTTPS_URL, TLS_ENV } from "./coordinator-https.js";
import type { ScenarioContext } from "./scenario-context.js";
import { OWNER, post } from "./team-devices.js";
import { accountRequest, readConfig, request, restartServer, type ServerOptions, waitForServer } from "./viewer.js";
import { waitFor } from "./wait.js";

/** Email invitations to a Team: the admin's side and the invited person's, through their Viewers. */

/** The Viewer answers questions about accounts only when it listens on this device alone. */
export const ACCOUNT_SERVER: ServerOptions = { env: TLS_ENV, host: "127.0.0.1" };
const TSX = ["pnpm", "exec", "tsx", "--conditions", "source"];
const ACCEPT = "/api/account/team-invitation";

/** What `TeamInvitationViewV1` in packages/core holds, as far as the scenarios read it. */
export interface InvitationView {
	device: { name: string; shortKey: string } | null;
	invitation: { key: string; coordinator: string; state: string; expiresAt: string | null } | null;
	problem: string | null;
	joining: boolean;
	joined: { teamName: string | null; access: string | null } | null;
	restartNeeded: boolean;
}

export interface Account {
	sub: string;
	email: string;
}

/** The coordinator counts requests by the minute. */
const LIMIT_RESETS_MS = 61_000;

/**
 * A `codemem coordinator` command on the admin's device, with yes as the answer to its questions.
 * The setup sends many requests at once, so a command that meets the request limit runs again.
 */
async function coordinatorCommand(ctx: ScenarioContext, args: readonly string[], artifact: string) {
	const command = [
		...["env", ...TLS_ENV, ...TSX, "e2e/scripts/answer-yes.ts", ...CLI_PREFIX],
		...["coordinator", ...args, "--db-path", "/data/mem.sqlite"],
	];
	const first = ctx.compose.exec(OWNER, command, artifact, 120_000, { allowFailure: true });
	if (first.status === 0) return first;
	assert(
		/too many requests|limits how many requests|couldn't say which devices belong/u.test(`${first.stdout}${first.stderr}`),
		`codemem coordinator ${args.join(" ")} failed: ${first.stdout}${first.stderr}`,
	);
	await new Promise((resolve) => setTimeout(resolve, LIMIT_RESETS_MS));
	return ctx.compose.exec(OWNER, command, `${artifact}-again`, 120_000);
}

/** The coordinator knows whose device the admin's is, as it does for everyone who signs in. */
export async function confirmOwner(ctx: ScenarioContext, account: Account, artifact: string): Promise<void> {
	const review = ["owner", "review", GROUP_ID, "--coordinator", COORDINATOR_HTTPS_URL];
	const reviewed = await coordinatorCommand(ctx, review, `${artifact}-review`);
	assert(reviewed.stdout.includes("Device owner reviewed."), `the owner's review: ${reviewed.stdout}`);
	for (const intent of ["connect", "sign_in"] as const)
		await useAccount(ctx, { service: OWNER, intent, account, artifact: `${artifact}-${intent}` });
}

/** The admin lets the coordinator manage access to the Teams, which email invitations need. */
export async function adoptGroup(
	ctx: ScenarioContext,
	teamIds: readonly string[],
	artifact: string,
): Promise<void> {
	for (const teamId of teamIds)
		await coordinatorCommand(ctx, ["team", "connect", teamId, GROUP_ID], `${artifact}-connect-team`);
	const result = await coordinatorCommand(ctx, ["group", "adopt", GROUP_ID], artifact);
	assert(
		result.stdout.includes("The coordinator now manages access."),
		`the group wasn't adopted: ${result.stdout}`,
	);
}

/**
 * Sharing → a Space → Manage access: the admin gives the Team the Space of a Project, next to the
 * devices that had access before the adoption.
 */
export async function shareSpaceWithTeam(
	ctx: ScenarioContext,
	options: { teamId: string; project: string; artifact: string },
): Promise<void> {
	const { teamId, project, artifact } = options;
	const access = "/api/sync/space-access";
	const listed = await request<{ spaces: Array<{ groupId: string; spaceId: string; name: string }> }>(
		ctx,
		OWNER,
		access,
		`${artifact}-spaces`,
	);
	const space = listed.body.spaces?.find(({ name }) => name === project);
	assert(space, `the group's Spaces: ${JSON.stringify(listed)}`);
	const path = `${access}/${encodeURIComponent(space.groupId)}/${encodeURIComponent(space.spaceId)}`;
	const opened = await request<{
		revision: number;
		inventory: string;
		devices: Array<{ deviceId: string; selected: boolean }>;
	}>(ctx, OWNER, path, `${artifact}-open`);
	assert(opened.status === 200, `the Space's access: ${JSON.stringify(opened)}`);
	const { revision, inventory, devices } = opened.body;
	const edit = {
		revision,
		inventory,
		deviceIds: devices.filter(({ selected }) => selected).map(({ deviceId }) => deviceId),
		teamIds: [teamId],
	};
	const reviewed = await post<{ digest: string; projectsDigest: string; needsUpgradeConfirmation: boolean }>(
		ctx,
		OWNER,
		`${path}/preview`,
		`${artifact}-preview`,
		edit,
	);
	await post(ctx, OWNER, `${path}/commit`, `${artifact}-commit`, {
		...edit,
		digest: reviewed.digest,
		projectsDigest: reviewed.projectsDigest,
		adminDevicesUpgraded: reviewed.needsUpgradeConfirmation,
	});
}

/** What a device's Viewer says about the invitation that it follows. */
export function invitationView(ctx: ScenarioContext, service: string, artifact: string): InvitationView {
	const answer = accountRequest<InvitationView>(ctx, service, ACCEPT, artifact);
	assert(answer.status === 200, `${service} invitation view failed: ${JSON.stringify(answer)}`);
	return answer.body;
}

/** The same, once the device has finished with the second sign-in. */
export async function settledInvitation(
	ctx: ScenarioContext,
	service: string,
	artifact: string,
): Promise<InvitationView> {
	await waitFor(
		async () => assert(!invitationView(ctx, service, artifact).joining, "the sign-in is still running"),
		{ description: `the end of the sign-in on ${service}`, timeoutMs: 60_000 },
	);
	return invitationView(ctx, service, artifact);
}

/**
 * Turns invitation links on, in this container only. They are off in every release until
 * codemem-zztbg.10, so this first checks that the device doesn't serve them, and then changes the
 * constant in the container's copy of the source.
 */
export async function turnOnInvitationLinks(
	ctx: ScenarioContext,
	service: string,
	artifact: string,
): Promise<void> {
	const off = accountRequest(ctx, service, ACCEPT, `${artifact}-off`);
	assert(off.status === 404, `${service} already serves invitation links: ${JSON.stringify(off)}`);
	const script = [
		"import { readFileSync, writeFileSync } from 'node:fs';",
		"const path = 'packages/core/src/person-invitation-view.ts';",
		"const source = readFileSync(path, 'utf8');",
		"const on = source.replace('PERSON_INVITATION_LINKS_ACCEPTED: boolean = false', 'PERSON_INVITATION_LINKS_ACCEPTED: boolean = true');",
		"if (on === source) throw new Error('the constant has changed');",
		"writeFileSync(path, on);",
	].join("\n");
	const changed = ctx.compose.exec(service, ["node", "--input-type=module", "-e", script], artifact, 30_000);
	assertStatus(changed.status, 0, `${service} can't turn on invitation links: ${changed.stderr}`);
	restartServer(ctx, service, `${artifact}-restart`, ACCOUNT_SERVER);
	await waitForServer(ctx, service, `${artifact}-ready`);
}

/**
 * Opens the link, as someone who agrees to what the device asks first. With `replaces`, the device
 * follows another open invitation, and has to ask whether to give that up.
 */
export function openLink(
	ctx: ScenarioContext,
	service: string,
	link: string,
	artifact: string,
	{ replaces = false }: { replaces?: boolean } = {},
): InvitationView {
	const open = (name: string, answers: Record<string, true>) =>
		accountRequest<InvitationView & { question?: string }>(ctx, service, `${ACCEPT}/open`, name, {
			link,
			confirmCoordinatorJoin: true,
			...answers,
		});
	if (replaces) {
		const asked = open(`${artifact}-question`, {});
		assert(asked.body.question === "replace_open", `${service} replaces unasked: ${JSON.stringify(asked)}`);
	}
	const opened = open(artifact, replaces ? { replaceOpen: true } : {});
	assert(
		opened.status === 200 && opened.body.invitation,
		`${service} didn't open the link: ${JSON.stringify(opened)}`,
	);
	return opened.body;
}

function keyOf(view: InvitationView): string {
	assert(view.invitation, "the device follows no invitation");
	return view.invitation.key;
}

/**
 * A step that the person takes on their device. When the coordinator has had too many requests, they
 * read that they should try again later, and do.
 */
async function personStep(
	ctx: ScenarioContext,
	service: string,
	step: { path: "refresh" | "sign-in"; view: InvitationView; artifact: string },
): Promise<InvitationView & { url?: string; view?: InvitationView }> {
	const { path, view, artifact } = step;
	const take = (name: string) => {
		const answer = accountRequest<InvitationView & { url?: string; view?: InvitationView }>(
			ctx,
			service,
			`${ACCEPT}/${path}`,
			name,
			{ key: keyOf(view) },
		);
		assert(answer.status === 200, `${path} on ${service} failed: ${JSON.stringify(answer)}`);
		return answer.body;
	};
	const limited = (body: ReturnType<typeof take>) => (body.view ?? body).problem === "try_again_later";
	const first = take(artifact);
	if (!limited(first)) return first;
	await new Promise((resolve) => setTimeout(resolve, LIMIT_RESETS_MS));
	const second = take(`${artifact}-again`);
	assert(!limited(second), `${path} on ${service} still meets the request limit after a minute`);
	return second;
}

/** "Check again". */
export function refresh(
	ctx: ScenarioContext,
	service: string,
	view: InvitationView,
	artifact: string,
): Promise<InvitationView> {
	return personStep(ctx, service, { path: "refresh", view, artifact });
}

/** What the device answers to "Sign in": the browser's address, or why there is none. */
export function startSignIn(
	ctx: ScenarioContext,
	service: string,
	view: InvitationView,
	artifact: string,
): Promise<{ url?: string; view?: InvitationView }> {
	return personStep(ctx, service, { path: "sign-in", view, artifact });
}

/** The sign-in that is next, up to the browser's last page. Returns what each page said. */
export async function signIn(
	ctx: ScenarioContext,
	service: string,
	options: { view: InvitationView; account: Account; artifact: string },
): Promise<string[]> {
	const { view, account, artifact } = options;
	const started = await startSignIn(ctx, service, view, artifact);
	const { url } = started;
	assert(
		url && url.startsWith(`${COORDINATOR_HTTPS_URL}/auth/`),
		`${service} didn't start the sign-in: ${JSON.stringify(started)}`,
	);
	return browse(ctx, service, { url, account, artifact: `${artifact}-browser` });
}

/** The device's browser, from an address to its last page. Returns what each page said. */
function browse(
	ctx: ScenarioContext,
	service: string,
	options: { url: string; account: Account; artifact: string },
): string[] {
	const { url, account, artifact } = options;
	const browser = ["--url", url, "--sub", account.sub, "--email", account.email];
	const result = ctx.compose.exec(
		service,
		["env", ...TLS_ENV, ...TSX, "e2e/scripts/invitation-browser.ts", ...browser],
		artifact,
		60_000,
	);
	assertStatus(result.status, 0, `the browser on ${service} failed: ${result.stderr}`);
	const pages = parseJson<Array<{ status: number; text: string }>>(result.stdout, artifact);
	return pages.map(({ text }) => text);
}

/**
 * Sharing → My Account, on a device that is already in the group: "connect" links the account to the
 * device's person, and "sign_in" makes the device one of the account's person.
 */
export async function useAccount(
	ctx: ScenarioContext,
	options: { service: string; intent: "connect" | "sign_in"; account: Account; artifact: string },
): Promise<void> {
	const { service, intent, account, artifact } = options;
	type Checked = { coordinatorId: string; authority: string | null };
	const status = accountRequest<{ contextId: string; remote: Checked; signIn?: Checked & { contextId: string } }>(
		ctx,
		service,
		`/api/account/link-status?group_id=${GROUP_ID}`,
		`${artifact}-status`,
	);
	const { contextId, coordinatorId, authority } = status.body.signIn ?? {
		...status.body.remote,
		contextId: status.body.contextId,
	};
	const started = accountRequest<{ operation?: { operationId: string } }>(ctx, service, OPERATIONS, `${artifact}-start`, {
		groupId: GROUP_ID,
		intent,
		contextId,
		coordinatorId,
		authority,
	});
	assert(
		started.body.operation,
		`${service} can't sign in: ${JSON.stringify({ status: status.body, started })}`,
	);
	const operation = `${OPERATIONS}/${started.body.operation.operationId}`;
	const until = (state: string) =>
		waitFor(
			async () => {
				const now = accountRequest<{ operation: { state: string } }>(ctx, service, operation, `${artifact}-${state}`);
				assert(now.body.operation?.state === state, `the sign-in on ${service}: ${JSON.stringify(now.body)}`);
			},
			{ description: `the sign-in on ${service}: ${state}`, timeoutMs: 30_000 },
		);
	await until("awaiting_browser");
	const { body } = accountRequest<{ url: string }>(ctx, service, `${operation}/browser-url`, `${artifact}-url`, {});
	browse(ctx, service, { url: body.url, account, artifact: `${artifact}-browser` });
	await until("succeeded");
}

const accessPath = (teamId: string) => `/api/sync/team-access/${encodeURIComponent(teamId)}`;

/** Who the admin can add to a Team by name. */
export async function peopleToAdd(ctx: ScenarioContext, teamId: string, artifact: string) {
	const { body } = await request<{ people: Array<{ identityId: string; name: string; state: string }> }>(
		ctx,
		OWNER,
		accessPath(teamId),
		artifact,
	);
	assert(body.people, `the Team's access: ${JSON.stringify(body)}`);
	return body.people;
}

interface AddByName {
	teamId: string;
	identityId: string;
	artifact: string;
}

/** Adds a person by name and returns the whole answer, also when the preview or the save is refused. */
export async function requestAddByName(
	ctx: ScenarioContext,
	{ teamId, identityId, artifact }: AddByName,
): Promise<{ status: number; body: unknown; devices: Array<{ deviceId: string; state: string }> }> {
	const path = accessPath(teamId);
	const change = { choices: [], addIdentityId: identityId };
	const preview = await request<{
		digest: string;
		needsUpgradeConfirmation: boolean;
		person: { devices: Array<{ deviceId: string; state: string }> };
	}>(ctx, OWNER, `${path}/preview`, `${artifact}-preview`, change);
	if (preview.status !== 200) return { ...preview, devices: [] };
	const { digest, needsUpgradeConfirmation, person } = preview.body;
	const saved = await request(ctx, OWNER, `${path}/commit`, `${artifact}-commit`, {
		...change,
		digest,
		adminDevicesUpgraded: needsUpgradeConfirmation,
	});
	return { ...saved, devices: person.devices };
}

/** Sharing → Teams → a Team → Add someone, for a person whom the admin's device already knows. */
export async function addByName(ctx: ScenarioContext, add: AddByName) {
	const { status, body, devices } = await requestAddByName(ctx, add);
	assert(
		status === 200 && (body as { saved?: boolean }).saved,
		`adding the person (${status}): ${JSON.stringify(body)}`,
	);
	return { devices };
}

const OPERATIONS = "/api/account/link-operations";
const TEAM = (teamId: string) => `/api/sync/team-invitations/${encodeURIComponent(teamId)}`;

export async function invite(
	ctx: ScenarioContext,
	teamId: string,
	email: string,
	artifact: string,
): Promise<{ invitationId: string; link: string }> {
	return post(ctx, OWNER, TEAM(teamId), artifact, { email });
}

/** Creates an invitation and returns the whole answer, also when nobody knows whether it was saved. */
export function requestInvitation(
	ctx: ScenarioContext,
	teamId: string,
	email: string,
	artifact: string,
): Promise<{ status: number; body: { error?: string; detail?: string } }> {
	return request(ctx, OWNER, TEAM(teamId), artifact, { email });
}

/** The open invitations for an address in the admin's list. */
export async function listedFor(ctx: ScenarioContext, teamId: string, email: string, artifact: string) {
	const { body } = await request<{ items?: Array<{ invitationId: string; email: string }> }>(
		ctx,
		OWNER,
		TEAM(teamId),
		artifact,
	);
	assert(body.items, `the Team's invitations: ${JSON.stringify(body)}`);
	return body.items.filter((item) => item.email === email);
}

/** "Copy link" in the admin's list. */
export async function copyLink(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<string> {
	const { link } = await post<{ link: string }>(ctx, OWNER, `${TEAM(teamId)}/${invitationId}/link`, artifact, {});
	return link;
}

/** What the admin's device sends to approve or to cancel. */
export const invitationRequests = {
	approve: ({ teamId, invitationId, reviewed }: Omit<Approval, "artifact">) => ({
		path: `${TEAM(teamId)}/${invitationId}/approve`,
		body: {
			digest: reviewed.digest,
			replaces: reviewed.replaces,
			adminDevicesUpgraded: reviewed.needsUpgradeConfirmation,
		},
	}),
	cancel: (teamId: string, invitationId: string) => ({
		path: `${TEAM(teamId)}/${invitationId}/cancel`,
		body: {},
	}),
};

/** Sends requests from the admin's device at the same time. */
export function together(
	ctx: ScenarioContext,
	requests: ReadonlyArray<{ path: string; body: Record<string, unknown> }>,
	artifact: string,
): Array<{ status: number; body: { result?: string; error?: string; detail?: string } }> {
	const script = `const answers = await Promise.all(JSON.parse(process.argv.at(-1)).map(async ({ path, body }) => {
		const response = await fetch("http://127.0.0.1:38888" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
		return { status: response.status, body: await response.json() };
	})); console.log(JSON.stringify(answers));`;
	const command = ["node", "--input-type=module", "-e", script, JSON.stringify(requests)];
	const result = ctx.compose.exec(OWNER, command, artifact, 120_000);
	assertStatus(result.status, 0, `the admin's requests failed: ${result.stderr}`);
	return parseJson(result.stdout, artifact);
}

/** The ID of the person whose device this is. The device has it once they joined. */
export function personOn(ctx: ScenarioContext, service: string, artifact: string): string {
	const { actor_id: identityId } = readConfig(ctx, service, artifact);
	assert(typeof identityId === "string" && identityId, `${service} has no person: ${JSON.stringify(identityId)}`);
	return identityId;
}

/** What the admin's list says about an invitation, or null once it isn't listed any more. */
export async function listedStatus(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<string | null> {
	const listed = await request<{
		available: boolean;
		items?: Array<{ invitationId: string; status: string }>;
	}>(ctx, OWNER, TEAM(teamId), artifact);
	assert(
		listed.status === 200 && listed.body.available,
		`the admin can't list invitations: ${JSON.stringify(listed)}`,
	);
	return listed.body.items?.find((item) => item.invitationId === invitationId)?.status ?? null;
}

export interface InvitedPersonReview {
	person: string;
	/** A short part of the person's ID. The admin never sees the whole ID. */
	shortId: string;
	device: { name: string; shortKey: string };
	digest: string;
	replaces: string | null;
	needsUpgradeConfirmation: boolean;
	/** What was approved before, or null. */
	approval: unknown;
	spaces: Array<{ name: string; gains: Array<{ name: string }> }>;
}

/** The review's whole answer, also when the coordinator refuses it. */
export function requestReview(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<{ status: number; body: InvitedPersonReview & { detail?: string } }> {
	return request(ctx, OWNER, `${TEAM(teamId)}/${invitationId}/review`, artifact, {});
}

export async function review(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<InvitedPersonReview> {
	const { status, body } = await requestReview(ctx, teamId, invitationId, artifact);
	assert(status === 200, `the review failed (${status}): ${JSON.stringify(body)}`);
	return body;
}

interface Approval {
	teamId: string;
	invitationId: string;
	reviewed: InvitedPersonReview;
	artifact: string;
}

/** The approval's whole answer, also when the coordinator refuses it. */
export function requestApproval(
	ctx: ScenarioContext,
	{ teamId, invitationId, reviewed, artifact }: Approval,
): Promise<{ status: number; body: { result?: string; error?: string; detail?: string } }> {
	const { path, body } = invitationRequests.approve({ teamId, invitationId, reviewed });
	return request(ctx, OWNER, path, artifact, body);
}

export async function approve(ctx: ScenarioContext, approval: Approval): Promise<void> {
	const { status, body } = await requestApproval(ctx, approval);
	assert(status === 200, `the approval failed (${status}): ${JSON.stringify(body)}`);
}

/**
 * An invitation that ends soon. Those from the Viewer last seven days, so the admin's device asks the
 * coordinator itself, with the same request.
 */
export function inviteForSeconds(
	ctx: ScenarioContext,
	options: { teamId: string; email: string; seconds: number; artifact: string },
): { invitationId: string; link: string } {
	const { teamId, email, seconds, artifact } = options;
	const script = [
		`const expires_at = new Date(Date.now() + ${seconds * 1000}).toISOString();`,
		"const body = { ...JSON.parse(process.argv.at(-1)), expires_at };",
		`const response = await fetch('${COORDINATOR_HTTPS_URL}/v1/admin/person-invitations', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Codemem-Coordinator-Admin': '${ADMIN_SECRET}' }, body: JSON.stringify(body) });`,
		"const created = await response.json();",
		"if (!response.ok) throw new Error(JSON.stringify(created));",
		"console.log(JSON.stringify({ invitationId: created.invitation.invitation_id, link: created.link }));",
	].join("\n");
	const invitation = { version: 1, group_id: GROUP_ID, destination_kind: "team", destination_id: teamId, intended_email: email };
	const command = ["env", ...TLS_ENV, "node", "--input-type=module", "-e", script, JSON.stringify(invitation)];
	const result = ctx.compose.exec(OWNER, command, artifact, 30_000);
	assertStatus(result.status, 0, `inviting for ${seconds} seconds failed: ${result.stderr}`);
	return parseJson(result.stdout, artifact);
}

export async function cancel(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<void> {
	await post(ctx, OWNER, `${TEAM(teamId)}/${invitationId}/cancel`, artifact, {});
}

/** Sharing → Teams → Remove from Team. */
export async function removeFromTeam(
	ctx: ScenarioContext,
	options: { teamId: string; identityId: string; artifact: string },
): Promise<void> {
	const { teamId, identityId, artifact } = options;
	const path = `/api/sync/recipient-policy/v1/teams/${encodeURIComponent(teamId)}/member-removals`;
	const preview = await post<{ expectedDigest: string }>(ctx, OWNER, `${path}/preview`, `${artifact}-preview`, { identityId });
	const removed = await post<{ state: string }>(ctx, OWNER, `${path}/commit`, `${artifact}-commit`, {
		identityId,
		expectedDigest: preview.expectedDigest,
		revokeInvitationIds: [],
	});
	assert(removed.state === "removed", `the removal: ${JSON.stringify(removed)}`);
}

/** Whether the admin's device has any record of a person. */
export function adminKnows(ctx: ScenarioContext, identityId: string, artifact: string): boolean {
	const script = [
		"import { DatabaseSync } from 'node:sqlite';",
		"const db = new DatabaseSync('/data/mem.sqlite', { readOnly: true });",
		"console.log(db.prepare('SELECT COUNT(*) AS n FROM actors WHERE actor_id = ?').get(process.argv.at(-1)).n);",
	].join("\n");
	const result = ctx.compose.exec(OWNER, ["node", "--input-type=module", "-e", script, identityId], artifact, 30_000);
	assertStatus(result.status, 0, `reading the admin's people failed: ${result.stderr}`);
	return result.stdout.trim() !== "0";
}

/** `codemem coordinator team remove-person`, with yes as the answer to its questions. */
export async function removeOnCommandLine(
	ctx: ScenarioContext,
	options: { teamId: string; identityId: string; artifact: string },
): Promise<string> {
	const { teamId, identityId, artifact } = options;
	const { stdout } = await coordinatorCommand(ctx, ["team", "remove-person", teamId, identityId], artifact);
	return stripVTControlCharacters(stdout);
}

/** Sharing → Teams → Remove member: the people that the coordinator has in the Team. */
export async function removablePeople(ctx: ScenarioContext, teamId: string, artifact: string): Promise<string[]> {
	const path = `/api/sync/recipient-policy/v1/teams/${encodeURIComponent(teamId)}/member-removals/people`;
	const { people } = await post<{ people: Array<{ identityId: string }> | null }>(ctx, OWNER, path, artifact, {});
	assert(people, "the coordinator has no member list for the Team");
	return people.map(({ identityId }) => identityId);
}

/**
 * The rows that give a device access on the coordinator, read from its database. `memberships`
 * also has those that ended, and `active` doesn't.
 */
export function accessRows(
	ctx: ScenarioContext,
	deviceId: string,
	artifact: string,
): { enrolled: number; memberships: number; active: number } {
	const script =
		'console.log(await (await fetch("http://127.0.0.1:7349/access?device=" + encodeURIComponent(process.argv.at(-1)))).text())';
	const result = ctx.compose.exec("coordinator", ["node", "--input-type=module", "-e", script, deviceId], artifact, 30_000);
	assertStatus(result.status, 0, `reading the coordinator's rows failed: ${result.stderr}`);
	return parseJson(result.stdout, artifact);
}

/** The Viewer of a device wrote none of these words to its logs, in any of its runs. */
export function assertNotLogged(
	ctx: ScenarioContext,
	service: string,
	options: { words: Record<string, string>; artifact: string },
): void {
	const script = [
		"import { globSync, readFileSync } from 'node:fs';",
		"const files = globSync('/tmp/codemem-e2e-*-viewer.log');",
		"const logs = files.map((file) => readFileSync(file, 'utf8')).join('\\n');",
		`const found = Object.entries(${JSON.stringify(options.words)}).filter(([, word]) => logs.includes(word)).map(([name]) => name);`,
		"console.log(JSON.stringify({ length: logs.length, found }));",
	].join("\n");
	const result = ctx.compose.exec(service, ["node", "--input-type=module", "-e", script], options.artifact, 30_000);
	assertStatus(result.status, 0, `reading the logs of ${service} failed: ${result.stderr}`);
	const { length, found } = parseJson<{ length: number; found: string[] }>(result.stdout, options.artifact);
	assert(length > 0, `${service} has no logs`);
	assert(found.length === 0, `the logs of ${service} contain ${found.join(" and ")}`);
}
