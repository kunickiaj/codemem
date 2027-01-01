import { assert, assertStatus } from "./assert.js";
import {
	ADMIN_SECRET,
	CLI_PREFIX,
	COORDINATOR_URL,
	GROUP_ID,
	parseJson,
	readPeerIdentity,
	writePeerConfig,
} from "./coordinator.js";
import type { InventoryProject } from "./project-share.js";
import type { ScenarioContext } from "./scenario-context.js";
import { seedPeer } from "./seed.js";
import { readConfig, request, restartServer, type ServerOptions, waitForServer } from "./viewer.js";
import { waitFor } from "./wait.js";

/** Devices, Projects and Teams, set up through the Viewer as a person would do it. */

export interface FixtureProject {
	cwd: string;
	project: string;
	gitRemote?: string;
}

/** The device that is set up first and shares its Projects. */
export const OWNER = "peer-a";

interface PeerState {
	memories: Array<{ title: string; scope_id: string | null }>;
}

function runFixture(ctx: ScenarioContext, service: string, args: string[], artifact: string): string {
	const result = ctx.compose.exec(
		service,
		["pnpm", "exec", "tsx", "--conditions", "source", "e2e/scripts/project-withdrawal-fixture.ts", ...args],
		artifact,
		60_000,
	);
	assertStatus(result.status, 0, `${service} fixture ${args[0]} failed`);
	return result.stdout;
}

/** A memory written in a Project, as the agent of the device's person would do while working there. */
export function remember(
	ctx: ScenarioContext,
	project: FixtureProject,
	title: string,
	artifact: string,
	service = OWNER,
): void {
	const remote = project.gitRemote ? ["--git-remote", project.gitRemote] : [];
	runFixture(ctx, service, ["remember", "--cwd", project.cwd, "--project", project.project, ...remote, "--title", title], artifact);
}

/** The active memories a device holds. Reading them changes nothing. */
export function titlesOn(ctx: ScenarioContext, service: string, artifact: string): Set<string> {
	const state = parseJson<PeerState>(runFixture(ctx, service, ["state"], artifact), artifact);
	return new Set(state.memories.map((memory) => memory.title));
}

export async function waitForTitles(ctx: ScenarioContext, service: string, titles: string[], artifact: string) {
	await waitFor(
		async () => {
			const held = titlesOn(ctx, service, artifact);
			const missing = titles.filter((title) => !held.has(title));
			assert(missing.length === 0, `${service} is missing ${missing.join(", ")}`);
		},
		{ description: `${titles.length} memories on ${service}`, timeoutMs: 180_000, intervalMs: 3_000 },
	);
}

export function assertHoldsNone(held: Set<string>, titles: string[], service: string, label: string): void {
	const present = titles.filter((title) => held.has(title));
	assert(present.length === 0, `${service} received ${label}: ${present.join(", ")}`);
}

/**
 * Every memory the owner holds in the same boundary as the memory titled `marker`, read from the
 * owner's own store once that memory sits on the boundary `expected` describes.
 */
export async function ownerTitlesWith(
	ctx: ScenarioContext,
	marker: string,
	expected: "project" | "local",
	artifact: string,
): Promise<string[]> {
	let titles: string[] = [];
	await waitFor(
		async () => {
			const state = parseJson<PeerState>(runFixture(ctx, OWNER, ["state"], artifact), artifact);
			const scope = state.memories.find((memory) => memory.title === marker)?.scope_id ?? null;
			const onProject = (scope ?? "").startsWith("managed-project:");
			assert(expected === "project" ? onProject : !onProject, `${marker} is on ${scope}`);
			titles = state.memories.filter((memory) => memory.scope_id === scope).map((memory) => memory.title);
		},
		{ description: `${marker} on a ${expected} boundary`, timeoutMs: 180_000, intervalMs: 3_000 },
	);
	return titles;
}

/** The first device of a new coordinator, which the ADR still sets up with the CLI. */
export function setUpFirstDevice(
	ctx: ScenarioContext,
	options: { coordinatorUrl?: string; env?: readonly string[] } = {},
): void {
	readPeerIdentity(ctx, OWNER, "03-owner-identity-before-seed");
	seedPeer(ctx.compose, ctx.artifactsDir, OWNER, "fixture-small", "04-seed-owner");
	writePeerConfig(
		ctx,
		OWNER,
		{
			sync_enabled: true,
			sync_host: "0.0.0.0",
			sync_port: 7337,
			sync_interval_s: 5,
			sync_coordinator_url: options.coordinatorUrl ?? COORDINATOR_URL,
			sync_coordinator_group: GROUP_ID,
			sync_coordinator_admin_secret: ADMIN_SECRET,
			sync_advertise: "http://peer-a:7337",
			sync_device_name: "Owner Mac",
			actor_display_name: "Owner",
		},
		"05-owner-config",
	);
	const cli = (service: string, args: string[], artifact: string) => {
		const result = ctx.compose.exec(service, ["env", ...(options.env ?? []), ...CLI_PREFIX, ...args], artifact, 120_000);
		assertStatus(result.status, 0, `${artifact} failed`);
	};
	const sync = ["sync", "enable", "--db-path", "/data/mem.sqlite", "--host", "0.0.0.0", "--port", "7337", "--interval", "5"];
	cli(OWNER, sync, "06-owner-sync-enable");
	cli("coordinator", ["coordinator", "group", "create", GROUP_ID, "--db-path", "/data/coordinator.sqlite"], "07-group-create");
	const owner = readPeerIdentity(ctx, OWNER, "08-owner-identity");
	cli(
		"coordinator",
		[
			"coordinator",
			"device",
			"enroll",
			GROUP_ID,
			owner.device_id,
			"--fingerprint",
			owner.fingerprint,
			"--public-key",
			owner.public_key,
			"--db-path",
			"/data/coordinator.sqlite",
			"--json",
		],
		"09-enroll-owner",
	);
}

/**
 * A new machine with codemem installed and nothing set up: only where its sync listener can be
 * reached on this network. The invitation it accepts configures the coordinator.
 */
export function freshMachine(ctx: ScenarioContext, service: string, name: string, artifact: string): void {
	seedPeer(ctx.compose, ctx.artifactsDir, service, "empty", `${artifact}-seed`);
	writePeerConfig(
		ctx,
		service,
		{
			sync_enabled: false,
			sync_host: "0.0.0.0",
			sync_port: 7337,
			sync_interval_s: 5,
			sync_advertise: `http://${service}:7337`,
			sync_device_name: name,
		},
		`${artifact}-config`,
	);
}

export async function post<T>(ctx: ScenarioContext, service: string, path: string, artifact: string, body: Record<string, unknown>) {
	const response = await request<T>(ctx, service, path, artifact, body);
	assert(response.status >= 200 && response.status < 300, `${service} ${path} failed (${response.status}): ${JSON.stringify(response.body)}`);
	return response.body;
}

export function teamChanges(project: InventoryProject, teamId: string) {
	return [{ canonicalProjectIdentity: project.workspace_identity, recipient: { recipientKind: "team", teamId }, action: "add" }];
}

interface TeamProjectPreview {
	reviewedPolicyDigest: string;
	normalizedChanges: unknown[];
	effectiveDevices: unknown[];
}

/** Sharing → Teams → Create Team, then Projects → Update sharing to give the Team one Project. */
export async function createTeamWithProject(
	ctx: ScenarioContext,
	project: InventoryProject,
	displayName = "Research",
	/**
	 * For a device whose owner the coordinator knows. The first Team also creates the person, and the
	 * next background pass links the device to them. A review from before that is refused.
	 */
	{ waitForOwnDevice }: { waitForOwnDevice: boolean } = { waitForOwnDevice: false },
): Promise<string> {
	const team = await post<{ teamId?: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/teams", "20-create-team", {
		displayName,
	});
	assert(team.teamId, `Team creation returned no Team: ${JSON.stringify(team)}`);
	const changes = teamChanges(project, team.teamId);
	const review = () =>
		post<TeamProjectPreview>(ctx, OWNER, "/api/sync/recipient-policy/v1/edges/preview", "21-preview-team-project", {
			version: 1,
			changes,
		});
	let preview = await review();
	if (waitForOwnDevice)
		await waitFor(
			async () => {
				preview = await review();
				assert(preview.effectiveDevices.length > 0, "the admin's device isn't linked to its person");
			},
			{ description: "the admin's device in the review", timeoutMs: 60_000, intervalMs: 1_000 },
		);
	const committed = await post<{ status: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/edges/commit", "22-commit-team-project", {
		version: 1,
		changes: preview.normalizedChanges,
		reviewedPolicyDigest: preview.reviewedPolicyDigest,
	});
	assert(committed.status === "applied", `sharing the Project with the Team failed: ${JSON.stringify(committed)}`);
	return team.teamId;
}

interface InvitePreview {
	preview: {
		reviewedOnboardingDigest: string;
		projects: Array<{ canonicalProjectIdentity: string }>;
	};
}

/**
 * The invitation flow in Devices and Sharing: the owner reviews and creates the invitation, and
 * the new machine reviews it in Sharing → Accept an invitation and accepts it.
 */
export async function inviteAndAccept(
	ctx: ScenarioContext,
	options: {
		/** The device that invites. The owner's, unless another one is named. */
		from?: string;
		target: Record<string, unknown>;
		device: string;
		deviceName: string;
		recipientName?: string;
		/** How the Viewer of the new machine starts, when it has to restart. */
		server?: ServerOptions;
		expectedProjects?: string[];
		artifact: string;
	},
): Promise<void> {
	const { artifact, from = OWNER, expectedProjects } = options;
	const preview = await post<InvitePreview>(ctx, from, "/api/sync/recipient-policy/v1/invites/preview", `${artifact}-preview`, options.target);
	const projects = preview.preview.projects.map((project) => project.canonicalProjectIdentity);
	assert(
		!expectedProjects || projects.join("\n") === expectedProjects.join("\n"),
		`the invitation review lists ${JSON.stringify(preview.preview.projects)}`,
	);
	const created = await post<{ invite: { encoded: string } }>(ctx, from, "/api/sync/recipient-policy/v1/invites", `${artifact}-create`, {
		...options.target,
		reviewed_onboarding_digest: preview.preview.reviewedOnboardingDigest,
		ttl_hours: 24,
	});
	const inspected = await post<{ onboarding: { reviewedOnboardingDigest: string } }>(
		ctx,
		options.device,
		"/api/sync/invites/inspect",
		`${artifact}-inspect`,
		{ invite: created.invite.encoded, device_name: options.deviceName },
	);
	const accepted = await post<{ restart_required?: boolean }>(ctx, options.device, "/api/sync/invites/import", `${artifact}-accept`, {
		invite: created.invite.encoded,
		device_name: options.deviceName,
		...(options.recipientName ? { recipient_name: options.recipientName } : {}),
		reviewed_onboarding_digest: inspected.onboarding.reviewedOnboardingDigest,
		// Joining a coordinator turns off sync without one for this device's key.
		confirm_coordinator_join: true,
	});
	assert(readConfig(ctx, options.device, `${artifact}-config`).sync_enabled === true, `${options.device} did not turn on sync`);
	// Accepting asks for codemem to restart when it changed how sync runs, as the Viewer says.
	if (accepted.restart_required === true) {
		restartServer(ctx, options.device, `${artifact}-restart`, options.server);
		await waitForServer(ctx, options.device, `${artifact}-ready`);
	}
}
