import { assert, assertStatus } from "../lib/assert.js";
import {
	ADMIN_SECRET,
	CLI_PREFIX,
	COORDINATOR_URL,
	createLegacyApprovalInvite,
	GROUP_ID,
	parseJson,
	readPeerIdentity,
	writePeerConfig,
} from "../lib/coordinator.js";
import { type InventoryProject, listInventoryProjects } from "../lib/project-share.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import { seedPeer } from "../lib/seed.js";
import { readConfig, request, restartServer, startServer, waitForServer } from "../lib/viewer.js";
import { waitFor } from "../lib/wait.js";

/*
 * ADR 0007 flows 1, 2 and 5 through the Viewer's own routes, the ones its screens call. Only the
 * first device of the new coordinator is set up with the CLI, as the ADR allows until the
 * Viewer can set up a coordinator's first owner. Everything after that goes through the
 * Viewer of the device a person would use:
 *
 * - The owner creates a Team and gives it a Project that was never shared, and a teammate joins
 *   the Team with a Team invitation (flow 2). The Team has no other member when it gets the
 *   Project, so the owner's device gives the Project its boundary before anyone joins.
 * - The owner adds a second device of their own with an invitation (flow 1).
 * - A second teammate joins the Team on a new machine (flow 5).
 * - A device approved from an older connection-only code receives nothing, because approving
 *   a join request enrolls a device for discovery and pairing and grants no Project.
 *
 * Devices receive the shared Project and never the Project the owner kept to themselves. The
 * kept Project has no Git remote, so Projects refuses to give it to the Team.
 */

interface FixtureProject {
	cwd: string;
	project: string;
	gitRemote?: string;
}

const SHARED: FixtureProject = {
	cwd: "/workspace/onboarding-research",
	project: "onboarding-research",
	gitRemote: "https://git.example.invalid/e2e/onboarding-research.git",
};
const KEPT: FixtureProject = { cwd: "/workspace/e2e-fixture-1", project: "e2e-project-beta" };

const OWNER = "peer-a";
const OWNER_SECOND_DEVICE = "peer-b";
const TEAMMATE = "peer-c";
const APPROVED_ONLY = "peer-d";
const TEAM_JOINER = "peer-e";
const JOINING_DEVICES = [OWNER_SECOND_DEVICE, TEAMMATE, APPROVED_ONLY, TEAM_JOINER] as const;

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

/** The owner writes a memory in a Project, as its agent would while working there. */
function remember(ctx: ScenarioContext, project: FixtureProject, title: string, artifact: string): void {
	const remote = project.gitRemote ? ["--git-remote", project.gitRemote] : [];
	runFixture(ctx, OWNER, ["remember", "--cwd", project.cwd, "--project", project.project, ...remote, "--title", title], artifact);
}

/** The active memories a device holds. Reading them changes nothing. */
function titlesOn(ctx: ScenarioContext, service: string, artifact: string): Set<string> {
	const state = parseJson<PeerState>(runFixture(ctx, service, ["state"], artifact), artifact);
	return new Set(state.memories.map((memory) => memory.title));
}

async function waitForTitles(ctx: ScenarioContext, service: string, titles: string[], artifact: string) {
	await waitFor(
		async () => {
			const held = titlesOn(ctx, service, artifact);
			const missing = titles.filter((title) => !held.has(title));
			assert(missing.length === 0, `${service} is missing ${missing.join(", ")}`);
		},
		{ description: `${titles.length} memories on ${service}`, timeoutMs: 180_000, intervalMs: 3_000 },
	);
}

function assertHoldsNone(held: Set<string>, titles: string[], service: string, label: string): void {
	const present = titles.filter((title) => held.has(title));
	assert(present.length === 0, `${service} received ${label}: ${present.join(", ")}`);
}

/**
 * Every memory the owner holds in the same boundary as the memory titled `marker`, read from the
 * owner's own store once that memory sits on the boundary `expected` describes.
 */
async function ownerTitlesWith(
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

async function waitForDaemonSync(ctx: ScenarioContext, service: string, artifact: string): Promise<string> {
	let lastOk = "";
	await waitFor(
		async () => {
			const status = await request<{ daemon_state: string; daemon_last_ok_at?: string | null }>(
				ctx,
				service,
				"/api/sync/status?includeDiagnostics=true",
				artifact,
			);
			assert(status.status === 200, `${service} sync status failed`);
			assert(status.body.daemon_last_ok_at, `${service} sync has not completed a pass`);
			lastOk = status.body.daemon_last_ok_at;
		},
		{ description: `${service} sync pass`, timeoutMs: 180_000, intervalMs: 2_000 },
	);
	return lastOk;
}

/** The first device of a new coordinator, which the ADR still sets up with the CLI. */
function setUpFirstDevice(ctx: ScenarioContext): void {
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
			sync_coordinator_url: COORDINATOR_URL,
			sync_coordinator_group: GROUP_ID,
			sync_coordinator_admin_secret: ADMIN_SECRET,
			sync_advertise: "http://peer-a:7337",
			sync_device_name: "Owner Mac",
			actor_display_name: "Owner",
		},
		"05-owner-config",
	);
	const cli = (service: string, args: string[], artifact: string) => {
		const result = ctx.compose.exec(service, [...CLI_PREFIX, ...args], artifact, 120_000);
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
function freshMachine(ctx: ScenarioContext, service: string, name: string, artifact: string): void {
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

async function post<T>(ctx: ScenarioContext, service: string, path: string, artifact: string, body: Record<string, unknown>) {
	const response = await request<T>(ctx, service, path, artifact, body);
	assert(response.status >= 200 && response.status < 300, `${service} ${path} failed (${response.status}): ${JSON.stringify(response.body)}`);
	return response.body;
}

/** The owner's Identity, which Sharing lists with the device it is bound to. */
async function ownerIdentityId(ctx: ScenarioContext, deviceId: string): Promise<string> {
	const intent = await request<{ identityDevices: Array<{ identityId: string; deviceId: string; status: string }> }>(
		ctx,
		OWNER,
		"/api/sync/recipient-policy/v1/intent",
		"30-owner-intent",
	);
	const identityId = intent.body.identityDevices.find(
		(binding) => binding.deviceId === deviceId && binding.status === "active",
	)?.identityId;
	assert(identityId, `the owner's device has no Identity: ${JSON.stringify(intent.body.identityDevices)}`);
	return identityId;
}

/**
 * Devices → identity setup: the owner confirms that a device that joined belongs to the Identity
 * Devices suggests for it. The owner's first device was enrolled with the CLI, which records no
 * Identity on the coordinator, so the owner's Viewer asks before it trusts the new device.
 */
async function confirmDeviceIdentity(ctx: ScenarioContext, deviceId: string, identityId: string): Promise<void> {
	await waitFor(
		async () => {
			const inventory = await request<{ items: Array<{ deviceId: string; state: string; suggestedIdentityId: string | null }> }>(
				ctx,
				OWNER,
				"/api/sync/recipient-policy/v1/device-inventory",
				"33-owner-device-inventory",
			);
			const device = inventory.body.items.find((item) => item.deviceId === deviceId);
			assert(
				device?.state === "setup_required" && device.suggestedIdentityId === identityId,
				`Devices does not suggest the owner's Identity for the new device: ${JSON.stringify(device)}`,
			);
		},
		{ description: "new device in Devices identity setup", timeoutMs: 120_000, intervalMs: 3_000 },
	);
	const bindings = [{ deviceId, targetIdentityId: identityId, confirmed: true }];
	const preview = await post<{ status: string; reviewedInventoryDigest: string }>(
		ctx,
		OWNER,
		"/api/sync/recipient-policy/v1/device-bindings/preview",
		"34-preview-device-identity",
		{ bindings },
	);
	assert(preview.status === "ready", `device identity preview: ${JSON.stringify(preview)}`);
	const committed = await post<{ status: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/device-bindings/commit", "35-commit-device-identity", {
		bindings,
		reviewedInventoryDigest: preview.reviewedInventoryDigest,
	});
	assert(committed.status === "applied", `device identity commit: ${JSON.stringify(committed)}`);
}

function teamChanges(project: InventoryProject, teamId: string) {
	return [{ canonicalProjectIdentity: project.workspace_identity, recipient: { recipientKind: "team", teamId }, action: "add" }];
}

/** Sharing → Teams → Create Team, then Projects → Update sharing to give the Team one Project. */
async function createTeamWithProject(ctx: ScenarioContext, project: InventoryProject): Promise<string> {
	const team = await post<{ teamId?: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/teams", "20-create-team", {
		displayName: "Research",
	});
	assert(team.teamId, `Team creation returned no Team: ${JSON.stringify(team)}`);
	const changes = teamChanges(project, team.teamId);
	const preview = await post<{ reviewedPolicyDigest: string; normalizedChanges: unknown[] }>(
		ctx,
		OWNER,
		"/api/sync/recipient-policy/v1/edges/preview",
		"21-preview-team-project",
		{ version: 1, changes },
	);
	const committed = await post<{ status: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/edges/commit", "22-commit-team-project", {
		version: 1,
		changes: preview.normalizedChanges,
		reviewedPolicyDigest: preview.reviewedPolicyDigest,
	});
	assert(committed.status === "applied", `sharing the Project with the Team failed: ${JSON.stringify(committed)}`);
	return team.teamId;
}

/** Projects → Update sharing refuses a Project known only by its folder, and saves nothing. */
async function assertFolderProjectRefused(ctx: ScenarioContext, project: InventoryProject, teamId: string): Promise<void> {
	const refused = await request<{ error?: string }>(ctx, OWNER, "/api/sync/recipient-policy/v1/edges/preview", "24-preview-kept-project", {
		version: 1,
		changes: teamChanges(project, teamId),
	});
	assert(
		refused.status === 400 && refused.body.error === "recipient_policy_project_identity_local",
		`giving the Team a Project with no Git remote was not refused: ${refused.status} ${JSON.stringify(refused.body)}`,
	);
}

/** Projects → Project invitations paused…: the Viewer refuses the request behind that control. */
async function assertProjectInvitationRefused(ctx: ScenarioContext, project: InventoryProject): Promise<void> {
	const refused = await request<{ error?: string }>(ctx, OWNER, "/api/sync/project-invites/preview", "24-preview-project-invite", {
		teammate_name: "Teammate",
		project_ids: [project.workspace_identity],
	});
	assert(
		refused.status === 409 && refused.body.error === "project_shares_paused",
		`an invitation to one Project was not refused: ${refused.status} ${JSON.stringify(refused.body)}`,
	);
}

/** A folder Project can't join a Team, and no Project can be shared by its own invitation. */
async function assertUnavailableSharingRefused(
	ctx: ScenarioContext,
	options: { kept: InventoryProject; shared: InventoryProject; teamId: string },
): Promise<void> {
	await assertFolderProjectRefused(ctx, options.kept, options.teamId);
	await assertProjectInvitationRefused(ctx, options.shared);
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
async function inviteAndAccept(
	ctx: ScenarioContext,
	options: {
		target: Record<string, unknown>;
		device: string;
		deviceName: string;
		recipientName?: string;
		expectedProjects: string[];
		artifact: string;
	},
): Promise<void> {
	const { artifact } = options;
	const preview = await post<InvitePreview>(ctx, OWNER, "/api/sync/recipient-policy/v1/invites/preview", `${artifact}-preview`, options.target);
	assert(
		preview.preview.projects.map((project) => project.canonicalProjectIdentity).join("\n") === options.expectedProjects.join("\n"),
		`the invitation review lists ${JSON.stringify(preview.preview.projects)}`,
	);
	const created = await post<{ invite: { encoded: string } }>(ctx, OWNER, "/api/sync/recipient-policy/v1/invites", `${artifact}-create`, {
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
		restartServer(ctx, options.device, `${artifact}-restart`);
		await waitForServer(ctx, options.device, `${artifact}-ready`);
	}
}

/**
 * An older connection-only code, accepted in Sharing → Accept an invitation and approved in
 * Devices → Join requests. codemem 0.50 no longer creates these codes, so the coordinator's
 * admin API mints one, as an older release did.
 */
async function joinWithOlderCodeAndApprove(ctx: ScenarioContext, deviceId: string): Promise<void> {
	const code = createLegacyApprovalInvite(ctx, { service: OWNER, groupId: GROUP_ID, artifactName: "50-older-code" });
	await post(ctx, APPROVED_ONLY, "/api/sync/invites/import", "51-accept-older-code", {
		invite: code,
		device_name: "Spare Mac",
		confirm_coordinator_join: true,
	});
	let requestId = "";
	await waitFor(
		async () => {
			const listed = await request<{ items?: Array<{ request_id: string; device_id: string; status?: string }> } | Array<{ request_id: string; device_id: string }>>(
				ctx,
				OWNER,
				`/api/coordinator/admin/join-requests?group_id=${GROUP_ID}`,
				"52-join-requests",
			);
			assert(listed.status === 200, `listing join requests failed: ${JSON.stringify(listed.body)}`);
			const items = Array.isArray(listed.body) ? listed.body : (listed.body.items ?? []);
			const pending = items.find((item) => item.device_id === deviceId);
			assert(pending, "the join request has not reached Devices");
			requestId = pending.request_id;
		},
		{ description: "join request in Devices", timeoutMs: 120_000, intervalMs: 3_000 },
	);
	await post(ctx, OWNER, `/api/coordinator/admin/join-requests/${encodeURIComponent(requestId)}/approve`, "53-approve-join-request", {});
	// An older code connects the device and leaves sync off. Settings turns it on, and sync
	// starts when codemem restarts.
	await post(ctx, APPROVED_ONLY, "/api/config", "54-turn-on-sync", { config: { sync_enabled: true } });
	restartServer(ctx, APPROVED_ONLY, "55-restart-approved");
	await waitForServer(ctx, APPROVED_ONLY, "56-approved-ready");
}

export async function runViewerOnboardingScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Viewer onboarding (ADR 0007 flows 1, 2 and 5): after the coordinator's first device is set up with the CLI, the owner creates a Team and shares one Project with it, adds a second device, and a teammate joins the Team on a new machine, all through the Viewer. A device approved from an older connection-only code receives nothing.",
	);
	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["coordinator", OWNER, ...JOINING_DEVICES], "01-compose-up");
	ctx.compose.ps("02-compose-ps");

	setUpFirstDevice(ctx);
	freshMachine(ctx, OWNER_SECOND_DEVICE, "Owner Laptop", "10-owner-second-device");
	freshMachine(ctx, TEAMMATE, "Teammate Mac", "11-teammate");
	freshMachine(ctx, APPROVED_ONLY, "Spare Mac", "12-approved-only");
	freshMachine(ctx, TEAM_JOINER, "New Teammate Mac", "12-team-joiner");
	for (const service of [OWNER, ...JOINING_DEVICES]) startServer(ctx, service, `13-start-${service}`);
	for (const service of [OWNER, ...JOINING_DEVICES]) await waitForServer(ctx, service, `14-ready-${service}`);

	for (const title of ["onboarding shared before devices join", "onboarding shared decision"]) {
		remember(ctx, SHARED, title, `15-owner-shared-${title.split(" ").at(-1)}`);
	}
	remember(ctx, KEPT, "onboarding kept before devices join", "15-owner-kept-before");
	const projects = await listInventoryProjects(ctx, OWNER, "16-owner-projects");
	const shared = projects.find((project) => project.workspace_identity === SHARED.gitRemote);
	const kept = projects.find((project) => project.workspace_identity === KEPT.cwd);
	assert(shared && kept, `fixture Projects: ${JSON.stringify(projects)}`);

	// Flow 2: the owner gives a Project that was never shared to a new Team. The owner's device
	// gives it a boundary while the Team has no other member, and a teammate joins afterwards.
	const teamId = await createTeamWithProject(ctx, shared);
	await assertUnavailableSharingRefused(ctx, { kept, shared, teamId });
	const sharedTitles = await ownerTitlesWith(ctx, "onboarding shared before devices join", "project", "22-owner-shared-titles");
	const keptTitles = await ownerTitlesWith(ctx, "onboarding kept before devices join", "local", "22-owner-kept-titles");
	assert(sharedTitles.length > 1 && keptTitles.length > 1, "the fixture Projects have no memories");
	await inviteAndAccept(ctx, {
		target: { kind: "team_member", policy_team_id: teamId },
		device: TEAMMATE,
		deviceName: "Teammate Mac",
		recipientName: "Teammate",
		expectedProjects: [shared.workspace_identity],
		artifact: "23-teammate-invite",
	});
	await waitForTitles(ctx, TEAMMATE, sharedTitles, "23-teammate-receives");

	// Flow 1: the owner adds a second device of their own, which inherits the owner's Projects.
	const ownerIdentity = await ownerIdentityId(ctx, readPeerIdentity(ctx, OWNER, "30-owner-device").device_id);
	await inviteAndAccept(ctx, {
		target: { kind: "add_device", target_identity_id: ownerIdentity },
		device: OWNER_SECOND_DEVICE,
		deviceName: "Owner Laptop",
		expectedProjects: [shared.workspace_identity],
		artifact: "31-add-device",
	});
	await confirmDeviceIdentity(ctx, readPeerIdentity(ctx, OWNER_SECOND_DEVICE, "32-second-device").device_id, ownerIdentity);
	await waitForTitles(ctx, OWNER_SECOND_DEVICE, sharedTitles, "36-second-device-receives");

	// Flow 5: a second teammate joins the Team on a new machine.
	await inviteAndAccept(ctx, {
		target: { kind: "team_member", policy_team_id: teamId },
		device: TEAM_JOINER,
		deviceName: "New Teammate Mac",
		recipientName: "New Teammate",
		expectedProjects: [shared.workspace_identity],
		artifact: "40-team-invite",
	});
	await waitForTitles(ctx, TEAM_JOINER, sharedTitles, "41-team-joiner-receives");

	// A device approved from an older code is enrolled and receives nothing.
	const spare = readPeerIdentity(ctx, APPROVED_ONLY, "49-spare-identity");
	await joinWithOlderCodeAndApprove(ctx, spare.device_id);

	// Assert: new work in the shared Project reaches every device it was shared with, the
	// Project the owner kept reaches none, and the approved device, which has synced since,
	// holds nothing.
	remember(ctx, SHARED, "onboarding shared after devices join", "60-owner-shared-after");
	remember(ctx, KEPT, "onboarding kept after devices join", "60-owner-kept-after");
	const keptAll = [...keptTitles, "onboarding kept after devices join"];
	for (const service of [TEAMMATE, OWNER_SECOND_DEVICE, TEAM_JOINER]) {
		await waitForTitles(ctx, service, ["onboarding shared after devices join"], `61-${service}-receives-new`);
		assertHoldsNone(titlesOn(ctx, service, `62-${service}-final`), keptAll, service, "the Project the owner kept");
	}
	// The approved device is enrolled: the coordinator lists other devices to it, and its sync
	// runs. It still holds nothing.
	await waitFor(
		async () => {
			const status = await request<{ coordinator?: { discovered_peer_count?: number } }>(
				ctx,
				APPROVED_ONLY,
				"/api/sync/status?includeDiagnostics=true",
				"63-approved-discovery",
			);
			assert((status.body.coordinator?.discovered_peer_count ?? 0) >= 1, "the approved device discovers no device");
		},
		{ description: "approved device discovery", timeoutMs: 120_000, intervalMs: 3_000 },
	);
	const approvedSince = await waitForDaemonSync(ctx, APPROVED_ONLY, "63-approved-sync");
	const approvedHeld = titlesOn(ctx, APPROVED_ONLY, "64-approved-final");
	assert(approvedHeld.size === 0, `the approved device received ${[...approvedHeld].join(", ")} (last sync ${approvedSince})`);

	if (!ctx.keepStackOnFailure) ctx.compose.down("99-compose-down-post");
}
