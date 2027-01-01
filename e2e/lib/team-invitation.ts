import { assert, assertStatus } from "./assert.js";
import { CLI_PREFIX, GROUP_ID, parseJson } from "./coordinator.js";
import { COORDINATOR_HTTPS_URL, TLS_ENV } from "./coordinator-https.js";
import type { ScenarioContext } from "./scenario-context.js";
import { OWNER, post } from "./team-devices.js";
import { accountRequest, request, restartServer, type ServerOptions, waitForServer } from "./viewer.js";
import { waitFor } from "./wait.js";

/** Email invitations to a Team: the admin's side and the invited person's, through their Viewers. */

export const ADMIN_SERVER: ServerOptions = { env: TLS_ENV };
export const INVITED_SERVER: ServerOptions = { env: TLS_ENV, host: "127.0.0.1" };
const TSX = ["pnpm", "exec", "tsx", "--conditions", "source"];
const ACCEPT = "/api/account/team-invitation";

/** What `TeamInvitationViewV1` in packages/core holds, as far as the scenarios read it. */
export interface InvitationView {
	device: { name: string; shortKey: string } | null;
	invitation: { key: string; coordinator: string; state: string } | null;
	problem: string | null;
	joining: boolean;
	joined: { teamName: string | null; access: string | null } | null;
	restartNeeded: boolean;
}

export interface Account {
	sub: string;
	email: string;
}

/** The admin lets the coordinator manage access to the Team, which email invitations need. */
export function adoptGroup(ctx: ScenarioContext, teamId: string, artifact: string): void {
	const answering = (args: string[], name: string) =>
		ctx.compose.exec(
			OWNER,
			[
				"env",
				...TLS_ENV,
				...TSX,
				"e2e/scripts/answer-yes.ts",
				...CLI_PREFIX,
				"coordinator",
				...args,
				"--db-path",
				"/data/mem.sqlite",
			],
			name,
			120_000,
		);
	answering(["team", "connect", teamId, GROUP_ID], `${artifact}-connect-team`);
	const result = answering(["group", "adopt", GROUP_ID], artifact);
	assert(
		result.stdout.includes("The coordinator now manages access."),
		`the group wasn't adopted: ${result.stdout}`,
	);
}

/**
 * Sharing → a Space → Manage access: the admin gives the Team the group's only Space, next to the
 * devices that had access before the adoption.
 */
export async function shareSpaceWithTeam(ctx: ScenarioContext, teamId: string, artifact: string): Promise<void> {
	const access = "/api/sync/space-access";
	const listed = await request<{ spaces: Array<{ groupId: string; spaceId: string }> }>(ctx, OWNER, access, `${artifact}-spaces`);
	const [space] = listed.body.spaces ?? [];
	assert(space && listed.body.spaces.length === 1, `the group's Spaces: ${JSON.stringify(listed)}`);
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
	restartServer(ctx, service, `${artifact}-restart`, INVITED_SERVER);
	await waitForServer(ctx, service, `${artifact}-ready`);
}

/** Opens the link, as someone who agrees to what the device asks first. */
export function openLink(
	ctx: ScenarioContext,
	service: string,
	link: string,
	artifact: string,
): InvitationView {
	const opened = accountRequest<InvitationView>(ctx, service, `${ACCEPT}/open`, artifact, {
		link,
		confirmCoordinatorJoin: true,
	});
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

/** "Check again". */
export function refresh(
	ctx: ScenarioContext,
	service: string,
	view: InvitationView,
	artifact: string,
): InvitationView {
	const answer = accountRequest<InvitationView>(ctx, service, `${ACCEPT}/refresh`, artifact, {
		key: keyOf(view),
	});
	assert(answer.status === 200, `${service} can't check the invitation: ${JSON.stringify(answer)}`);
	return answer.body;
}

/** The sign-in that is next, up to the browser's last page. Returns what each page said. */
export function signIn(
	ctx: ScenarioContext,
	service: string,
	options: { view: InvitationView; account: Account; artifact: string },
): string[] {
	const { view, account, artifact } = options;
	const started = accountRequest<{ url?: string }>(ctx, service, `${ACCEPT}/sign-in`, artifact, {
		key: keyOf(view),
	});
	const { url } = started.body;
	assert(
		started.status === 200 && url && url.startsWith(`${COORDINATOR_HTTPS_URL}/auth/`),
		`${service} didn't start the sign-in: ${JSON.stringify(started)}`,
	);
	const result = ctx.compose.exec(
		service,
		[
			"env",
			...TLS_ENV,
			...TSX,
			"e2e/scripts/invitation-browser.ts",
			"--url",
			url,
			"--sub",
			account.sub,
			"--email",
			account.email,
		],
		`${artifact}-browser`,
		60_000,
	);
	assertStatus(result.status, 0, `the browser on ${service} failed: ${result.stderr}`);
	const pages = parseJson<Array<{ status: number; text: string }>>(result.stdout, artifact);
	return pages.map(({ text }) => text);
}

const TEAM = (teamId: string) => `/api/sync/team-invitations/${encodeURIComponent(teamId)}`;

export async function invite(
	ctx: ScenarioContext,
	teamId: string,
	email: string,
	artifact: string,
): Promise<{ invitationId: string; link: string }> {
	return post(ctx, OWNER, TEAM(teamId), artifact, { email });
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
	device: { name: string; shortKey: string };
	digest: string;
	replaces: string | null;
	needsUpgradeConfirmation: boolean;
	spaces: Array<{ name: string; gains: Array<{ name: string }> }>;
}

export async function review(
	ctx: ScenarioContext,
	teamId: string,
	invitationId: string,
	artifact: string,
): Promise<InvitedPersonReview> {
	return post(ctx, OWNER, `${TEAM(teamId)}/${invitationId}/review`, artifact, {});
}

export async function approve(
	ctx: ScenarioContext,
	options: {
		teamId: string;
		invitationId: string;
		reviewed: InvitedPersonReview;
		artifact: string;
	},
): Promise<{ result: string }> {
	const { teamId, invitationId, reviewed, artifact } = options;
	return post(ctx, OWNER, `${TEAM(teamId)}/${invitationId}/approve`, artifact, {
		digest: reviewed.digest,
		replaces: reviewed.replaces,
		adminDevicesUpgraded: reviewed.needsUpgradeConfirmation,
	});
}

/** The rows that give a device access on the coordinator, read from its database. */
export function accessRows(
	ctx: ScenarioContext,
	deviceId: string,
	artifact: string,
): { enrolled: number; memberships: number } {
	const script = [
		"import { DatabaseSync } from 'node:sqlite';",
		"const db = new DatabaseSync('/data/coordinator.sqlite', { readOnly: true });",
		"const count = (from) => db.prepare('SELECT COUNT(*) AS n FROM ' + from + ' WHERE device_id = ?').get(process.argv.at(-1)).n;",
		"console.log(JSON.stringify({ enrolled: count('enrolled_devices'), memberships: count('coordinator_scope_memberships') }));",
	].join("\n");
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
