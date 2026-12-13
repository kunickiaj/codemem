import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PROJECT_MOVES_PATH } from "./coordinator-project-moves.js";
import {
	type AttachmentKey,
	attachmentWireKey,
	type CoordinatorAttachmentEvidence,
} from "./coordinator-source-attachment-types.js";
import type { CoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database } from "./db.js";
import { verifiedLocalKeyId } from "./device-retirement.js";
import { parseRequestBoundLegacySourceHistory } from "./legacy-source-history.js";
import {
	installAuthoritativeLegacySourceHistory,
	isInstalledCancelledLegacyAssignment,
	readCommittedLegacyAssignment,
	readLegacySourceHistoryState,
	readPreparedLegacyAssignment,
	stageLegacySourceHistoryRefresh,
} from "./legacy-source-history-store.js";
import {
	getOrCreateOpaqueProjectAssignment,
	persistPrivateProjectAssignment,
	readOpaqueProjectAssignment,
	readPrivateProjectIntent,
	renewCancelledProjectAttempt,
} from "./opaque-project-assignment.js";
import { acknowledgeInstalledProjectAssignment } from "./source-attachment-ack.js";
import { SOURCE_ATTACHMENT_ADMIN_PATH } from "./source-attachment-admin-wire.js";
import { SOURCE_ATTACHMENT_RECOVERY_PATH } from "./source-attachment-recovery-wire.js";
import { restampCommittedNamedAttachment } from "./space-migration-restamp.js";
import { buildAuthHeaders } from "./sync-auth.js";
import { type RequestJsonExecutor, requestJson } from "./sync-http-client.js";
import {
	effectiveSyncProjectFilters,
	recordScopeReassignment,
	syncProjectAllowedByFilters,
} from "./sync-replication.js";

type Json = Record<string, unknown>;

export interface SpaceProjectPlan {
	/** The stored Project name, trimmed and NFC-normalized. Null is the Space's Unassigned history. */
	projectName: string | null;
	rows: number;
}

export type SpaceProjectOutcome =
	| {
			kind: "moved";
			recipients: string[];
			excluded: string[];
			moved: number;
			relabeled: number;
			repaired: number;
	  }
	| { kind: "already_moved" }
	| { kind: "waiting_for_devices"; reason: string }
	| { kind: "refused"; reason: string };

export interface SpaceMigrationOptions {
	db: Database;
	dbPath: string;
	keysDir?: string;
	deviceId: string;
	config: Pick<
		CoordinatorSyncConfig,
		"syncCoordinatorUrl" | "syncCoordinatorAdminSecret" | "syncCoordinatorTimeoutS"
	>;
	groupId: string;
	sourceScopeId: string;
	requestExecutor?: RequestJsonExecutor;
	/** How long to wait for every device to acknowledge. The coordinator's own deadline is 10 minutes. */
	waitMs?: number;
	pollMs?: number;
	/** Tests replace the clock and sleep. */
	now?: () => number;
	sleep?: (ms: number) => Promise<unknown>;
}

function normalized(value: string | null): string | null {
	return value?.trim().normalize("NFC") || null;
}

/** Shared, live rows in a Space, grouped by the Project name stored with each memory. */
export function planSpaceProjects(db: Database, sourceScopeId: string): SpaceProjectPlan[] {
	const counts = new Map<string | null, number>();
	const rows = db
		.prepare<[string], { name: string | null }>(
			`SELECT COALESCE(m.project, s.project) AS name
			FROM memory_items m JOIN sessions s ON s.id = m.session_id
			WHERE m.scope_id = ? AND m.active = 1 AND m.deleted_at IS NULL AND m.visibility = 'shared'`,
		)
		.all(sourceScopeId);
	for (const { name } of rows) {
		const key = normalized(name);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts]
		.map(([projectName, count]) => ({ projectName, rows: count }))
		.sort((a, b) => (a.projectName ?? "").localeCompare(b.projectName ?? ""));
}

/**
 * Space members this device never sends the Project to, by its own sync filters. The new Project
 * leaves them out, so the move keeps the access they have today. This device always stays in.
 */
export function filteredOutMembers(
	db: Database,
	members: readonly string[],
	{ deviceId, projectName }: { deviceId: string; projectName: string | null },
): string[] {
	return members.filter(
		(member) =>
			member !== deviceId &&
			!syncProjectAllowedByFilters(projectName, effectiveSyncProjectFilters(db, member)),
	);
}

class Coordinator {
	private readonly executor: RequestJsonExecutor;
	private readonly base: string;
	constructor(private readonly options: SpaceMigrationOptions) {
		this.executor = options.requestExecutor ?? requestJson;
		this.base = options.config.syncCoordinatorUrl.replace(/\/$/u, "");
		if (!this.base.startsWith("https://")) throw new Error("space_migration_requires_https");
		if (!options.config.syncCoordinatorAdminSecret)
			throw new Error("space_migration_requires_admin_secret");
	}

	private headers(method: "GET" | "POST", url: string, bodyBytes: Buffer, nonce?: string) {
		const { deviceId, keysDir, dbPath } = this.options;
		return buildAuthHeaders({ deviceId, method, url, bodyBytes, keysDir, dbPath, nonce });
	}

	async history() {
		const { groupId, sourceScopeId } = this.options;
		const request = { groupId, sourceScopeId, nonce: randomUUID() };
		const query = new URLSearchParams({ group_id: groupId, source_scope_id: sourceScopeId });
		const url = `${this.base}${PROJECT_MOVES_PATH}?${query}`;
		const headers = this.headers("GET", url, Buffer.alloc(0), request.nonce);
		const [status, body] = await this.executor("GET", url, {
			headers: { ...headers, "Cache-Control": "no-cache" },
			redirect: "error",
			timeoutS: this.options.config.syncCoordinatorTimeoutS,
		});
		if (status !== 200) throw new Error(`source_history_unavailable_${status}`);
		return { request, history: parseRequestBoundLegacySourceHistory(body, request) };
	}

	post(path: string, fields: Json): Promise<{ status: number; body: Json | null }> {
		const url = `${this.base}${path}`;
		const bodyBytes = Buffer.from(JSON.stringify(fields));
		const signed = this.headers("POST", url, bodyBytes);
		return this.executor("POST", url, {
			bodyBytes,
			redirect: "error",
			timeoutS: this.options.config.syncCoordinatorTimeoutS,
			headers: {
				...signed,
				"Content-Type": "application/json",
				"X-Codemem-Coordinator-Admin": this.options.config.syncCoordinatorAdminSecret,
			},
		}).then(([status, body]) => {
			if (status === 200 && body?.request_nonce !== signed["X-Opencode-Nonce"])
				throw new Error("space_migration_unbound_response");
			return { status, body };
		});
	}
}

async function refreshHistory(options: SpaceMigrationOptions, coordinator: Coordinator) {
	const { request, history } = await coordinator.history();
	installAuthoritativeLegacySourceHistory(options.db, history, request);
	return history;
}

function attachmentFields(key: AttachmentKey) {
	return { ...attachmentWireKey(key), create_destination: true, recipient_device_ids: null };
}

function errorOf(body: Json | null): string {
	return typeof body?.error === "string" ? body.error : "coordinator_unavailable";
}

type Previewed = { error: string } | { manifest: string; members: string[]; fields: Json };

async function preview(
	coordinator: Coordinator,
	key: AttachmentKey,
	excluded: string[],
): Promise<Previewed> {
	const fields = {
		...attachmentFields(key),
		...(excluded.length && { excluded_device_ids: excluded }),
		action: "preview",
	};
	const { status, body } = await coordinator.post(SOURCE_ATTACHMENT_ADMIN_PATH, fields);
	if (status !== 200 || typeof body?.manifest !== "string") return { error: errorOf(body) };
	const manifest = body.manifest;
	const parsed = JSON.parse(manifest) as { audience: CoordinatorAttachmentEvidence };
	return { manifest, members: parsed.audience.source.members.map(([id]) => id), fields };
}

/** An expired attempt keeps its Space paused until the admin cancels it on the coordinator. */
async function cancelExpired(
	options: SpaceMigrationOptions,
	coordinator: Coordinator,
	key: AttachmentKey,
	sourceGeneration: number,
) {
	await coordinator.post(SOURCE_ATTACHMENT_RECOVERY_PATH, {
		...attachmentWireKey(key),
		source_generation: sourceGeneration,
		action: "cancel_expired",
	});
	await refreshHistory(options, coordinator);
}

type Prepared =
	| { refused: string }
	| { sourceGeneration: number; recipients: string[]; excluded: string[] };

async function prepare(
	options: SpaceMigrationOptions,
	coordinator: Coordinator,
	key: AttachmentKey,
): Promise<Prepared> {
	const { db, deviceId } = options;
	const first = await preview(coordinator, key, []);
	if ("error" in first) return { refused: first.error };
	const projectName = readOpaqueProjectName(db, key);
	const excluded = filteredOutMembers(db, first.members, { deviceId, projectName });
	const reviewed = excluded.length ? await preview(coordinator, key, excluded) : first;
	if ("error" in reviewed) return { refused: reviewed.error };
	// A device that joined between the two previews needs its own filter check.
	const final = filteredOutMembers(db, reviewed.members, { deviceId, projectName });
	if (!sameDevices(final, excluded)) return { refused: "space_roster_changed" };
	const { status, body } = await coordinator.post(SOURCE_ATTACHMENT_ADMIN_PATH, {
		...reviewed.fields,
		action: "prepare",
		approved_manifest: reviewed.manifest,
	});
	if (status !== 200 || typeof body?.sourceGeneration !== "number")
		return { refused: errorOf(body) };
	const recipients = reviewed.members.filter((id) => !excluded.includes(id));
	return { sourceGeneration: body.sourceGeneration, recipients, excluded };
}

/**
 * An attempt this admin already prepared, after an earlier run waited or stopped. The commit
 * names the recipients again, so a filter that changed since then makes the commit refuse.
 */
function resumePrepared(options: SpaceMigrationOptions, key: AttachmentKey): Prepared | null {
	const { db, deviceId } = options;
	const prepared = readPreparedLegacyAssignment(db, key);
	if (!prepared || prepared.initiatorDeviceId !== deviceId) return null;
	const members = prepared.participantDeviceIds;
	const projectName = readOpaqueProjectName(db, key);
	const excluded = filteredOutMembers(db, members, { deviceId, projectName });
	const recipients = members.filter((id) => !excluded.includes(id));
	return { sourceGeneration: prepared.sourceGeneration, recipients, excluded };
}

function readOpaqueProjectName(db: Database, key: AttachmentKey): string | null {
	return readPrivateProjectIntent(db, key)?.projectName ?? null;
}

/** Install this device's own copy of the name, then acknowledge as a sender of the Space. */
async function acknowledgeOwnPause(options: SpaceMigrationOptions, key: AttachmentKey) {
	const { db, deviceId } = options;
	const prepared = readPreparedLegacyAssignment(db, key);
	const keyId = verifiedLocalKeyId(db, deviceId);
	if (!prepared || !keyId) return false;
	persistPrivateProjectAssignment(db, key, {
		...prepared,
		initiatorKeyId: keyId,
		localDeviceId: deviceId,
		projectName: readOpaqueProjectName(db, key),
	});
	return acknowledgeInstalledProjectAssignment(db, key, {
		coordinatorUrl: options.config.syncCoordinatorUrl,
		keysDir: options.keysDir,
		...(options.requestExecutor && { requestExecutor: options.requestExecutor }),
		drainLegacySends: async ({ sourceScopeId, sourceGeneration }) => {
			const state = readLegacySourceHistoryState(db, sourceScopeId);
			return state.kind === "prepared" && state.generation === sourceGeneration;
		},
	});
}

function sameDevices(left: readonly string[], right: readonly string[]): boolean {
	return JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());
}

const WAITING = new Set(["missing_acknowledgments", "unsupported_participants"]);

type CommitResult = { committed: true } | { waiting: string } | { refused: string };

/**
 * What one commit answer means: a result, or how long to wait before asking again. The
 * coordinator sends a 429's wait as `retry_after_s` in the body as well as `Retry-After`. The
 * admin shares its per-device request budget with its own sync service, so a rate limit while
 * the move polls only means "later". A wait past the deadline ends the move as waiting, and
 * the attempt stays prepared.
 */
function commitStep(
	{ status, body }: { status: number; body: Json | null },
	timing: { now: number; deadline: number; pollMs: number },
): CommitResult | { waitMs: number } {
	if (status === 200) return { committed: true };
	if (status === 429) {
		const seconds = body?.retry_after_s;
		const waitMs =
			typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
				? Math.ceil(seconds * 1000)
				: timing.pollMs;
		return timing.now + waitMs > timing.deadline ? { waiting: "rate_limited" } : { waitMs };
	}
	const reason = errorOf(body);
	if (!WAITING.has(reason)) return { refused: reason };
	return timing.now >= timing.deadline ? { waiting: reason } : { waitMs: timing.pollMs };
}

async function commitWhenAcknowledged(
	options: SpaceMigrationOptions,
	coordinator: Coordinator,
	key: AttachmentKey,
	prepared: { sourceGeneration: number; recipients: string[] },
): Promise<CommitResult> {
	const now = options.now ?? Date.now;
	const wait = options.sleep ?? sleep;
	const deadline = now() + (options.waitMs ?? 9 * 60_000);
	const pollMs = options.pollMs ?? 10_000;
	for (;;) {
		// Filters can change while the move waits. The commit must still match them.
		const current = resumePrepared(options, key);
		if (current && "recipients" in current && !sameDevices(current.recipients, prepared.recipients))
			return { refused: "project_filters_changed" };
		const answer = await coordinator.post(SOURCE_ATTACHMENT_ADMIN_PATH, {
			...attachmentWireKey(key),
			create_destination: true,
			recipient_device_ids: prepared.recipients,
			source_generation: prepared.sourceGeneration,
			action: "commit",
		});
		const step = commitStep(answer, { now: now(), deadline, pollMs });
		if (!("waitMs" in step)) return step;
		await wait(step.waitMs);
	}
}

function assignmentFor(options: SpaceMigrationOptions, projectName: string | null) {
	const { db, groupId, sourceScopeId } = options;
	const intent = { groupId, sourceScopeId, projectName };
	const existing = readOpaqueProjectAssignment(db, intent);
	if (existing && isInstalledCancelledLegacyAssignment(db, existing.key))
		renewCancelledProjectAttempt(db, existing.key);
	return (readOpaqueProjectAssignment(db, intent) ?? getOrCreateOpaqueProjectAssignment(db, intent))
		.key;
}

/**
 * Move one Project of a Space: prepare it on the coordinator, wait for every device in the
 * Space to acknowledge, commit, and refile this device's copies. The Space syncs normally
 * again once the attempt commits or is cancelled.
 */
export async function moveSpaceProject(
	options: SpaceMigrationOptions,
	projectName: string | null,
): Promise<SpaceProjectOutcome> {
	const coordinator = new Coordinator(options);
	const { db, groupId, sourceScopeId } = options;
	stageLegacySourceHistoryRefresh(db, groupId, new Set([sourceScopeId]));
	await refreshHistory(options, coordinator);
	const key = assignmentFor(options, projectName);
	if (readCommittedLegacyAssignment(db, key)) return { kind: "already_moved" };
	const prepared = resumePrepared(options, key) ?? (await prepare(options, coordinator, key));
	if ("refused" in prepared) return { kind: "refused", reason: prepared.refused };
	await refreshHistory(options, coordinator);
	await acknowledgeOwnPause(options, key);
	const result = await commitWhenAcknowledged(options, coordinator, key, prepared);
	if ("waiting" in result) {
		return { kind: "waiting_for_devices", reason: result.waiting };
	}
	if ("refused" in result) return { kind: "refused", reason: result.refused };
	await refreshHistory(options, coordinator);
	const counts = await refileLocalCopies(options, key);
	return {
		kind: "moved",
		recipients: prepared.recipients,
		excluded: prepared.excluded,
		...counts,
	};
}

/**
 * This device files its copies now when it already has the new Project's membership.
 * Otherwise the sync daemon does it after its next coordinator refresh.
 */
async function refileLocalCopies(options: SpaceMigrationOptions, key: AttachmentKey) {
	try {
		const counts = await restampCommittedNamedAttachment(
			{ db: options.db, deviceId: options.deviceId },
			key,
			recordScopeReassignment,
		);
		return { moved: counts.moved, relabeled: counts.relabeled, repaired: counts.repaired };
	} catch (error) {
		if (error instanceof Error && error.message === "named_attachment_unavailable")
			return { moved: 0, relabeled: 0, repaired: 0 };
		throw error;
	}
}

/** Cancel a prepared attempt this admin left behind once the coordinator's deadline passes. */
export async function cancelExpiredSpaceAttempt(
	options: SpaceMigrationOptions,
	projectName: string | null,
): Promise<boolean> {
	const coordinator = new Coordinator(options);
	const history = await refreshHistory(options, coordinator);
	const intent = { groupId: options.groupId, sourceScopeId: options.sourceScopeId, projectName };
	const key = readOpaqueProjectAssignment(options.db, intent)?.key;
	const pending = history.entries.find(
		(entry) => entry.state === "prepared" && entry.key.attemptId === key?.attemptId,
	);
	if (!key || !pending) return false;
	await cancelExpired(options, coordinator, key, pending.sourceGeneration);
	return isInstalledCancelledLegacyAssignment(options.db, key);
}
