import { assert } from "./assert.js";
import type { PeerIdentity } from "./coordinator.js";
import {
	readShareLifecycle,
	readShareRecords,
	runOwnerMaintenance,
	seedAcceptedShare,
	seedReceivedShare,
} from "./project-share-pause.js";
import type { ScenarioContext } from "./scenario-context.js";
import { readConfig, request, restartServer, waitForPeerTransport, waitForServer } from "./viewer.js";
import { waitFor } from "./wait.js";

export interface InventoryProject {
	workspace_identity: string;
	display_project: string;
	memory_count: number | null;
}

export interface ShareProjectsOptions {
	owner: string;
	recipient: string;
	recipientIdentity: PeerIdentity;
	projects: InventoryProject[];
	teammateName: string;
	deviceName: string;
	artifactPrefix: string;
}

/** The owner's Project inventory, as the Viewer's Projects screen reads it. */
export async function listInventoryProjects(
	ctx: ScenarioContext,
	service: string,
	artifact: string,
): Promise<InventoryProject[]> {
	const inventory = await request<{ projects: InventoryProject[] }>(
		ctx,
		service,
		"/api/sync/projects?limit=50",
		artifact,
	);
	assert(inventory.status === 200, `${service} Project inventory failed: ${JSON.stringify(inventory.body)}`);
	return inventory.body.projects;
}

async function waitForDaemonSync(
	ctx: ScenarioContext,
	service: string,
	artifact: string,
	description: string,
): Promise<void> {
	await waitFor(
		async () => {
			const status = await request<{ daemon_state: string; daemon_last_ok_at?: string | null }>(
				ctx,
				service,
				"/api/sync/status?includeDiagnostics=true",
				artifact,
			);
			assert(status.status === 200, `${service} sync status failed`);
			assert(status.body.daemon_state !== "starting", `${service} sync is still starting`);
			assert(status.body.daemon_last_ok_at, `${service} sync has not completed`);
		},
		{ description, timeoutMs: 120_000, intervalMs: 2_000 },
	);
}

async function post<T>(
	ctx: ScenarioContext,
	service: string,
	path: string,
	artifact: string,
	body: Record<string, unknown>,
): Promise<T> {
	const response = await request<T>(ctx, service, path, artifact, body);
	assert(
		response.status >= 200 && response.status < 300,
		`${service} ${path} failed (${response.status}): ${JSON.stringify(response.body)}`,
	);
	return response.body;
}

/**
 * The owner invites a teammate to a new Team that has no Projects, and the teammate's device
 * accepts. That connects the device and gives it an Identity, and shares nothing. Returns the
 * acceptance, which says whether the device must restart before it syncs.
 */
export async function joinTeamWithoutProjects(
	ctx: ScenarioContext,
	options: Omit<ShareProjectsOptions, "projects" | "recipientIdentity">,
): Promise<Record<string, unknown>> {
	const { owner, recipient, deviceName, artifactPrefix: prefix } = options;
	const team = await post<{ teamId: string }>(
		ctx,
		owner,
		"/api/sync/recipient-policy/v1/teams",
		`${prefix}-create-team`,
		{ displayName: "Teammates" },
	);
	const target = { kind: "team_member", policy_team_id: team.teamId };
	const invites = "/api/sync/recipient-policy/v1/invites";
	const reviewed = await post<{
		preview: { reviewedOnboardingDigest: string; projects: unknown[] };
	}>(ctx, owner, `${invites}/preview`, `${prefix}-team-preview`, target);
	assert(
		reviewed.preview.projects.length === 0,
		`the Team invitation shares Projects: ${JSON.stringify(reviewed.preview.projects)}`,
	);
	const created = await post<{ invite: { encoded: string } }>(ctx, owner, invites, `${prefix}-team-invite`, {
		...target,
		reviewed_onboarding_digest: reviewed.preview.reviewedOnboardingDigest,
		ttl_hours: 24,
	});
	const invite = created.invite.encoded;
	const inspected = await post<{ onboarding: { reviewedOnboardingDigest: string } }>(
		ctx,
		recipient,
		"/api/sync/invites/inspect",
		`${prefix}-inspect`,
		{ invite, device_name: deviceName },
	);
	return post(ctx, recipient, "/api/sync/invites/import", `${prefix}-accept`, {
		invite,
		recipient_name: options.teammateName,
		device_name: deviceName,
		reviewed_onboarding_digest: inspected.onboarding.reviewedOnboardingDigest,
		// Joining turns off sync without a coordinator for this key; the journey accepts that.
		confirm_coordinator_join: true,
	});
}

/** Waits until the owner's device knows whose device this is, which its maintenance reads. */
export async function waitForDeviceIdentity(
	ctx: ScenarioContext,
	options: { owner: string; deviceId: string; artifactPrefix: string },
): Promise<string> {
	const { owner, deviceId, artifactPrefix: prefix } = options;
	let identityId = "";
	await waitFor(
		async () => {
			runOwnerMaintenance(ctx, owner, `${prefix}-owner-enrollment`);
			const intent = await request<{
				identityDevices: Array<{ identityId: string; deviceId: string; status: string }>;
			}>(ctx, owner, "/api/sync/recipient-policy/v1/intent", `${prefix}-owner-intent`);
			const device = intent.body.identityDevices.find(
				(binding) => binding.deviceId === deviceId && binding.status === "active",
			);
			assert(device, "the owner does not know whose device joined");
			identityId = device.identityId;
		},
		{ description: "the teammate's device on the owner", timeoutMs: 120_000, intervalMs: 3_000 },
	);
	return identityId;
}

/**
 * Projects → Update sharing: the owner adds themselves to each Project. This is the supported way
 * to give a Project its own boundary while Project invitations are paused.
 */
export async function addOwnerToProjects(
	ctx: ScenarioContext,
	options: { owner: string; projects: InventoryProject[]; artifactPrefix: string },
): Promise<void> {
	const { owner, artifactPrefix: prefix } = options;
	const people = await request<{ items: Array<{ actor_id: string; is_local: boolean | number }> }>(
		ctx,
		owner,
		"/api/sync/actors",
		`${prefix}-owner-people`,
	);
	const identityId = people.body.items.find((person) => Boolean(person.is_local))?.actor_id;
	assert(identityId, `the owner has no Identity: ${JSON.stringify(people.body)}`);
	const edges = "/api/sync/recipient-policy/v1/edges";
	const preview = await post<{ reviewedPolicyDigest: string; normalizedChanges: unknown[] }>(
		ctx,
		owner,
		`${edges}/preview`,
		`${prefix}-owner-access-preview`,
		{
			version: 1,
			changes: options.projects.map((project) => ({
				canonicalProjectIdentity: project.workspace_identity,
				recipient: { recipientKind: "identity", identityId },
				action: "add",
			})),
		},
	);
	const committed = await post<{ status: string; writeCount: number }>(
		ctx,
		owner,
		`${edges}/commit`,
		`${prefix}-owner-access-commit`,
		{
			version: 1,
			changes: preview.normalizedChanges,
			reviewedPolicyDigest: preview.reviewedPolicyDigest,
		},
	);
	assert(
		committed.status === "applied" && committed.writeCount === options.projects.length,
		`adding the owner to the Projects failed: ${JSON.stringify(committed)}`,
	);
}

/** Waits until the owner's maintenance lets the device into each Project and the device knows it. */
async function waitForSharedAccess(
	ctx: ScenarioContext,
	options: {
		owner: string;
		recipient: string;
		deviceId: string;
		projects: InventoryProject[];
		artifactPrefix: string;
	},
): Promise<void> {
	const { owner, recipient, deviceId, projects, artifactPrefix: prefix } = options;
	let boundaries: string[] = [];
	await waitFor(
		async () => {
			const { members, policies } = runOwnerMaintenance(ctx, owner, `${prefix}-owner-maintenance`);
			const shared = new Set(projects.map((project) => project.workspace_identity));
			boundaries = members
				.filter(
					(member) =>
						shared.has(member.project) && member.device_id === deviceId && member.status === "active",
				)
				.map((member) => member.scope_id);
			assert(
				boundaries.length === projects.length,
				`${boundaries.length} of ${projects.length} shared Projects let the teammate in: ${JSON.stringify(policies)}`,
			);
		},
		{ description: "finished Project share", timeoutMs: 240_000, intervalMs: 3_000 },
	);
	await waitFor(
		async () => {
			const { access } = readShareRecords(ctx, recipient, `${prefix}-recipient-access`);
			const missing = boundaries.filter(
				(scopeId) =>
					!access.some(
						(member) =>
							member.scope_id === scopeId &&
							member.device_id === deviceId &&
							member.status === "active",
					),
			);
			assert(missing.length === 0, `the teammate's device has not learned of ${missing.length} Projects`);
		},
		{ description: "the teammate's access on their own device", timeoutMs: 120_000, intervalMs: 2_000 },
	);
}

/**
 * Leaves a teammate's device with Projects that an earlier version finished sharing with it.
 * Project invitations are paused, so no scenario can make such a share. The device joins through
 * a Team invitation, the finished share is seeded on both devices, and the owner's own maintenance
 * then gives each Project its boundary and lets the device in. Returns once the device knows it.
 */
export async function shareProjectsWithTeammate(
	ctx: ScenarioContext,
	options: ShareProjectsOptions,
): Promise<string> {
	const { owner, recipient, recipientIdentity, projects, artifactPrefix: prefix } = options;
	const deviceId = recipientIdentity.device_id;
	await waitForDaemonSync(ctx, owner, `${prefix}-owner-sync`, "owner sync before the teammate joins");
	const accepted = await joinTeamWithoutProjects(ctx, options);
	assert(readConfig(ctx, recipient, `${prefix}-recipient-config`).sync_enabled === true, "acceptance did not enable sync");
	if (accepted.restart_required === true) {
		restartServer(ctx, recipient, `${prefix}-restart-recipient`);
		await waitForServer(ctx, recipient, `${prefix}-recipient-ready`);
	}
	await waitForDaemonSync(ctx, recipient, `${prefix}-recipient-sync`, "recipient sync after joining");
	await waitForDeviceIdentity(ctx, { owner, deviceId, artifactPrefix: prefix });

	const share = seedAcceptedShare(ctx, {
		owner,
		state: "active",
		recipient: {
			identity: recipientIdentity,
			deviceName: options.deviceName,
			teammateName: options.teammateName,
		},
		projects,
		artifact: `${prefix}-seed-finished-share`,
	});
	seedReceivedShare(ctx, { recipient, share, artifact: `${prefix}-seed-received-share` });
	await waitForPeerTransport(ctx, {
		service: owner,
		peerDeviceId: deviceId,
		artifact: `${prefix}-owner-sees-recipient`,
	});

	await addOwnerToProjects(ctx, { owner, projects, artifactPrefix: prefix });
	await waitForSharedAccess(ctx, { owner, recipient, deviceId, projects, artifactPrefix: prefix });
	const { state } = await readShareLifecycle(ctx, {
		owner,
		operationId: share.operationId,
		artifact: `${prefix}-lifecycle`,
	});
	assert(state === "active", `a finished share reads as ${state} while Project invitations are paused`);
	return share.operationId;
}
