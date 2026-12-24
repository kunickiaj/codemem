import type {
	coordinatorRecords,
	EarlierShare,
	EarlierShareInput,
	OwnerMaintenanceResult,
	ShareRecords,
} from "../scripts/earlier-project-share.js";
import { assert, assertStatus } from "./assert.js";
import {
	ADMIN_SECRET,
	COORDINATOR_URL,
	GROUP_ID,
	type PeerIdentity,
	parseJson,
} from "./coordinator.js";
import type { ScenarioContext } from "./scenario-context.js";
import { request } from "./viewer.js";

/*
 * Invitations to specific Projects are paused as codemem ships. Every container runs that source
 * unchanged, so a scenario can't create, accept or finish one. These helpers seed one that an
 * earlier version left behind, and check that the shipped source refuses to do anything with it.
 */

type CoordinatorRecords = ReturnType<typeof coordinatorRecords>;

export interface SharedProject {
	workspace_identity: string;
	display_project: string;
}

export interface UnfinishedInvitation {
	share: EarlierShare;
	encoded: string;
	token: string;
}

function runShareFixture<T>(
	ctx: ScenarioContext,
	service: string,
	action: string,
	artifact: string,
	input: object = {},
): T {
	const result = ctx.compose.exec(
		service,
		[
			"pnpm",
			"exec",
			"tsx",
			"--conditions",
			"source",
			"e2e/scripts/earlier-project-share.ts",
			action,
			JSON.stringify(input),
		],
		artifact,
		120_000,
	);
	assertStatus(result.status, 0, `${service} earlier share action ${action} failed`);
	return parseJson<T>(result.stdout, artifact);
}

/** One pass of the work the owner's Viewer does on its sync schedule. */
export function runOwnerMaintenance(
	ctx: ScenarioContext,
	owner: string,
	artifact: string,
): OwnerMaintenanceResult {
	return runShareFixture(ctx, owner, "owner-maintenance", artifact);
}

/** What a device has stored about these shares. */
export function readShareRecords(
	ctx: ScenarioContext,
	service: string,
	artifact: string,
): ShareRecords {
	return runShareFixture(ctx, service, "records", artifact);
}

function fixtureProjects(projects: SharedProject[]): EarlierShareInput["projects"] {
	return projects.map((project) => ({
		canonicalIdentity: project.workspace_identity,
		displayName: project.display_project,
	}));
}

/**
 * Seeds a share that the teammate's device accepted on an earlier version, on the owner's device.
 * Seeding it again with another state changes only its progress.
 */
export function seedAcceptedShare(
	ctx: ScenarioContext,
	options: {
		owner: string;
		state: "provisioning" | "active";
		recipient: { identity: PeerIdentity; deviceName: string; teammateName: string };
		projects: SharedProject[];
		artifact: string;
	},
): EarlierShare {
	const { identity, deviceName, teammateName } = options.recipient;
	return runShareFixture<EarlierShare>(ctx, options.owner, "store-share", options.artifact, {
		state: options.state,
		groupId: GROUP_ID,
		teammateName,
		projects: fixtureProjects(options.projects),
		recipient: {
			deviceId: identity.device_id,
			deviceName,
			publicKey: identity.public_key,
			fingerprint: identity.fingerprint,
		},
	} satisfies EarlierShareInput);
}

/** Seeds what accepting that share left on the teammate's own device. */
export function seedReceivedShare(
	ctx: ScenarioContext,
	options: { recipient: string; share: EarlierShare; artifact: string },
): void {
	runShareFixture(ctx, options.recipient, "store-received-share", options.artifact, {
		share: options.share,
		coordinatorUrl: COORDINATOR_URL,
	});
}

/** Seeds an invitation that an earlier version created and nobody has accepted. */
export function seedUnfinishedInvitation(
	ctx: ScenarioContext,
	options: {
		owner: string;
		ownerName: string;
		teammateName: string;
		projects: SharedProject[];
		artifact: string;
	},
): UnfinishedInvitation {
	const share = runShareFixture<EarlierShare>(ctx, options.owner, "store-share", options.artifact, {
		state: "waiting_for_acceptance",
		groupId: GROUP_ID,
		teammateName: options.teammateName,
		projects: fixtureProjects(options.projects),
	} satisfies EarlierShareInput);
	const invitation = runShareFixture<{ encoded: string; token: string }>(
		ctx,
		"coordinator",
		"store-invitation",
		`${options.artifact}-coordinator`,
		{ share, coordinatorUrl: COORDINATOR_URL, inviterName: options.ownerName },
	);
	return { share, ...invitation };
}

interface Answer {
	status: number;
	body: { error?: string } | null;
}

function assertRefused(answer: Answer, what: string): void {
	assert(
		answer.status === 409 && answer.body?.error === "project_shares_paused",
		`${what} was not refused as paused: ${answer.status} ${JSON.stringify(answer.body)}`,
	);
}

/** Asks the coordinator directly, as a device on an earlier version still would. */
function askCoordinator(
	ctx: ScenarioContext,
	options: { service: string; path: string; body?: object; artifact: string },
): Answer {
	const init = options.body
		? {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(options.body),
			}
		: { headers: { "X-Codemem-Coordinator-Admin": ADMIN_SECRET } };
	const script = `const response = await fetch(${JSON.stringify(`${COORDINATOR_URL}${options.path}`)}, ${JSON.stringify(init)}); console.log(JSON.stringify({ status: response.status, body: await response.json().catch(() => null) }));`;
	const result = ctx.compose.exec(
		options.service,
		["node", "--input-type=module", "-e", script],
		options.artifact,
		60_000,
	);
	assertStatus(result.status, 0, `${options.service} request ${options.path} failed`);
	return parseJson<Answer>(result.stdout, options.artifact);
}

/** Runs `attempt`, then checks that no device and not the coordinator recorded anything. */
async function assertNothingRecorded(
	ctx: ScenarioContext,
	options: { services: string[]; artifact: string },
	attempt: () => Promise<void>,
): Promise<void> {
	const read = (when: string) => ({
		coordinator: runShareFixture<CoordinatorRecords>(
			ctx,
			"coordinator",
			"coordinator-records",
			`${options.artifact}-coordinator-${when}`,
		),
		devices: options.services.map((service) =>
			readShareRecords(ctx, service, `${options.artifact}-${service}-${when}`),
		),
	});
	const before = JSON.stringify(read("before"));
	await attempt();
	const after = JSON.stringify(read("after"));
	assert(after === before, `a refused Project invitation changed something:\n${before}\n${after}`);
}

/** The owner can neither review nor create an invitation to specific Projects. */
export async function assertNewInvitationRefused(
	ctx: ScenarioContext,
	options: { owner: string; projects: SharedProject[]; teammateName: string; artifact: string },
): Promise<void> {
	const { owner, artifact } = options;
	const body = {
		teammate_name: options.teammateName,
		project_ids: options.projects.map((project) => project.workspace_identity),
	};
	await assertNothingRecorded(ctx, { services: [owner], artifact }, async () => {
		const preview = await request<Answer["body"]>(
			ctx,
			owner,
			"/api/sync/project-invites/preview",
			`${artifact}-preview`,
			body,
		);
		assertRefused(preview, "reviewing a new Project invitation");
		const created = await request<Answer["body"]>(
			ctx,
			owner,
			"/api/sync/project-invites",
			`${artifact}-create`,
			{ ...body, reviewed_project_set_digest: "0".repeat(64) },
		);
		assertRefused(created, "creating a new Project invitation");
	});
}

interface ShareReadModel {
	lifecycle: { state: string; primary_action: unknown };
}

export async function readShareLifecycle(
	ctx: ScenarioContext,
	options: { owner: string; operationId: string; artifact: string },
): Promise<ShareReadModel["lifecycle"]> {
	const share = await request<ShareReadModel>(
		ctx,
		options.owner,
		`/api/sync/share-operations/${options.operationId}`,
		options.artifact,
	);
	assert(share.status === 200, `reading the share failed: ${JSON.stringify(share.body)}`);
	return share.body.lifecycle;
}

/**
 * An unfinished share reads as paused and offers no action. Its owner can't move it forward, by
 * asking or by leaving the Viewer to it, and nothing about it changes.
 */
export async function assertUnfinishedSharePaused(
	ctx: ScenarioContext,
	options: { owner: string; operationId: string; artifact: string },
): Promise<void> {
	const { owner, operationId, artifact } = options;
	const lifecycle = await readShareLifecycle(ctx, {
		owner,
		operationId,
		artifact: `${artifact}-read`,
	});
	assert(
		lifecycle.state === "paused" && lifecycle.primary_action === null,
		`an unfinished share does not read as paused: ${JSON.stringify(lifecycle)}`,
	);
	await assertNothingRecorded(ctx, { services: [owner], artifact }, async () => {
		for (const [step, path] of [
			["reconcile", `/api/sync/project-invites/${operationId}/reconcile`],
			["provision", `/api/sync/project-invites/${operationId}/provision`],
			["advance", `/api/sync/share-operations/${operationId}/advance`],
		] as const) {
			const answer = await request<Answer["body"]>(ctx, owner, path, `${artifact}-${step}`, {});
			assertRefused(answer, `${step} on an unfinished share`);
		}
	});
}

/**
 * An invitation from before the pause can't be reviewed or accepted, by this version or by an
 * earlier one that asks the coordinator directly, and its owner can't finish it.
 */
export async function assertUnfinishedInvitationRefused(
	ctx: ScenarioContext,
	options: {
		owner: string;
		recipient: string;
		recipientIdentity: PeerIdentity;
		invitation: UnfinishedInvitation;
		artifact: string;
	},
): Promise<void> {
	const { owner, recipient, invitation, artifact } = options;
	const { operationId } = invitation.share;
	await assertUnfinishedSharePaused(ctx, { owner, operationId, artifact: `${artifact}-owner` });
	await assertNothingRecorded(ctx, { services: [owner, recipient], artifact }, async () => {
		const names = { recipient_name: "Teammate", device_name: "Teammate Mac" };
		for (const [step, path] of [
			["inspect", "/api/sync/invites/inspect"],
			["accept", "/api/sync/invites/import"],
		] as const) {
			const answer = await request<Answer["body"]>(ctx, recipient, path, `${artifact}-${step}`, {
				invite: invitation.encoded,
				confirm_coordinator_join: true,
				...names,
			});
			assertRefused(answer, `${step} on an earlier Project invitation`);
		}
		const { device_id, public_key, fingerprint } = options.recipientIdentity;
		for (const [step, service, path, body] of [
			["inspect", recipient, "/v1/invites/inspect", { token: invitation.token }],
			[
				"join",
				recipient,
				"/v1/join",
				{
					token: invitation.token,
					operation_id: operationId,
					device_id,
					public_key,
					fingerprint,
					recipient_actor_id: `local:${device_id}`,
					recipient_display_name: names.recipient_name,
					device_display_name: names.device_name,
				},
			],
			["read", owner, `/v1/admin/project-invites/${operationId}?group_id=${GROUP_ID}`, undefined],
		] as const) {
			const answer = askCoordinator(ctx, {
				service,
				path,
				body,
				artifact: `${artifact}-coordinator-${step}`,
			});
			assertRefused(answer, `${step} at the coordinator for an earlier Project invitation`);
		}
	});
}
