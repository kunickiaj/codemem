import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	groupAccessRefusal,
	groupAccessState,
	groupAccessStorage,
	groupAccessVerdict,
	listedGroups,
} from "./coordinator-group-access-gate.js";
import { projectMoveProvisioningStatements } from "./coordinator-project-move-commit.js";
import {
	ACKNOWLEDGE_ATTACHMENT_SQL,
	ASSIGNMENTS,
	ATTACHMENT_CLOCK_SQL,
	ATTACHMENT_DECISION_SQL,
	ATTACHMENT_REQUEST_SQL,
	ATTACHMENTS,
	ATTEMPTS,
	CANCEL_EXPIRED_ATTACHMENT_RECOVERY_SQL,
	READ_ABSENT_ATTACHMENT_AUDIENCE_SQL,
	READ_ATTACHMENT_AUDIENCE_SQL,
	READ_ATTACHMENT_RECOVERY_SQL,
	READ_CURRENT_ATTACHMENT_ACK_SQL,
} from "./coordinator-source-attachment-sql.js";
import { SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL } from "./coordinator-source-attachment-storage.js";
import {
	type AttachmentKey,
	attachmentWireKey,
	type CoordinatorAttachmentEvidence,
	readAttachmentWireKey,
	type SourceAttachmentAckProof,
	type SourceAttachmentAckResult,
	type SourceAttachmentApprovalRequest,
	type SourceAttachmentApprovalResult,
	type SourceAttachmentCandidate,
	type SourceAttachmentCommitResult,
	type SourceAttachmentRecoveryAction,
	type SourceAttachmentRecoveryResult,
} from "./coordinator-source-attachment-types.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import {
	type LegacySourceHistory,
	MAX_LEGACY_SOURCE_HISTORY,
	parseLegacySourceHistory,
} from "./legacy-source-history.js";

export type { AttachmentKey } from "./coordinator-source-attachment-types.js";

type Statement = Parameters<DeviceRemovalBackend["all"]>[0];
type Binding = Statement["values"][number];

export interface SourceAttachmentApproval {
	key: AttachmentKey;
	initiatorDeviceId: string;
	audience: CoordinatorAttachmentEvidence;
}

type CommitRefusal =
	| "attempt_mismatch"
	| "initiator_mismatch"
	| "terminal_conflict"
	| "attempt_expired"
	| "stale_approval"
	| "source_already_attached"
	| "unsupported_participants"
	| "missing_acknowledgments";

const refuse = <R extends string>(reason: R) => ({ kind: "refused", reason }) as const;
const read = (sql: string, ...values: Binding[]): Statement => ({ sql, values, read: true });
const write = (sql: string, ...values: Binding[]): Statement => ({ sql, values });

function first<T>(result: unknown): T | undefined {
	return rows<T>(result)[0];
}

function rows<T>(result: unknown): T[] {
	const found = (result as { results?: unknown } | null)?.results;
	if (!Array.isArray(found)) throw new Error("source_attachment_incomplete");
	return found as T[];
}

function keyValues({
	attemptId,
	assignmentId,
	groupId,
	sourceScopeId,
	destinationScopeId,
}: AttachmentKey) {
	const ids = [attemptId, assignmentId, groupId, sourceScopeId, destinationScopeId];
	if (
		!readAttachmentWireKey(
			attachmentWireKey({ attemptId, assignmentId, groupId, sourceScopeId, destinationScopeId }),
		)
	)
		throw new Error("source_attachment_invalid_key");
	return ids;
}

const facts = (key: AttachmentKey, actor: string) => [...keyValues(key), actor, key.groupId];
const readAttempt = (key: AttachmentKey) =>
	read(
		`WITH ${ATTACHMENT_REQUEST_SQL}
		SELECT *, expires_at_ms <= ${ATTACHMENT_CLOCK_SQL} AS expired FROM attempt`,
		...keyValues(key),
		null,
	);

function appendAttachment(
	key: AttachmentKey,
	decision: Statement,
	{ createsDestination }: { createsDestination: boolean },
): Statement {
	// Evaluate the deadline and live evidence in the same SQL step as the append.
	return write(
		`INSERT INTO ${ATTACHMENTS}(attempt_id, assignment_id, source_scope_id, destination_scope_id, committed_at_ms)
		SELECT ?, ?, ?, ?, ${ATTACHMENT_CLOCK_SQL}
		LIMIT CASE WHEN (${decision.sql}) IS NULL
			AND EXISTS (SELECT 1 FROM ${ATTEMPTS} WHERE attempt_id = ?
				AND (json_extract(approval_json, '$.destination') = 'absent') = ?)
			THEN 1 ELSE json('source_attachment_refused') END`,
		key.attemptId,
		key.assignmentId,
		key.sourceScopeId,
		key.destinationScopeId,
		...decision.values,
		key.attemptId,
		createsDestination ? 1 : 0,
	);
}

interface GroupAccess {
	refusal(): Promise<ReturnType<typeof groupAccessRefusal>>;
	/** Fails the batch unless the group is still open. */
	guard: Statement;
}

type CommitRequest = { createDestination: boolean; recipientDeviceIds: string[] | null };
type CommitProof = { sourceGeneration: number; keyId: string };

/** The members a created destination receives: the source roster minus approved exclusions. */
function createdMembers({ source, excludedDeviceIds = [] }: CoordinatorAttachmentEvidence) {
	const excluded = new Set(excludedDeviceIds);
	return source.members.filter(([id]) => !excluded.has(id));
}

function commitMatchesApproval(audience: CoordinatorAttachmentEvidence, request: CommitRequest) {
	const { destination } = audience;
	if (request.createDestination !== (destination === "absent")) return false;
	const target = destination === "absent" ? createdMembers(audience) : destination.members;
	const approvedIds = target.map(([id]) => id).sort();
	const requestedIds = request.recipientDeviceIds?.toSorted() ?? approvedIds;
	return JSON.stringify(approvedIds) === JSON.stringify(requestedIds);
}

function newDestinationStatements(
	key: AttachmentKey,
	deviceId: string,
	audience: CoordinatorAttachmentEvidence | null,
): Statement[] {
	if (audience?.destination !== "absent") return [];
	const writes = projectMoveProvisioningStatements({
		...key,
		boundary: key.destinationScopeId,
		deviceId,
		now: new Date().toISOString(),
		excluded: JSON.stringify(audience.excludedDeviceIds ?? []),
		auditKind: "source_attachment",
	});
	const approved = JSON.stringify(createdMembers(audience).map(([id, , , , role]) => [id, role]));
	const expected = "SELECT json(value) FROM json_each(?)";
	const actual =
		"SELECT json_array(device_id, role) FROM coordinator_scope_memberships WHERE scope_id = ?";
	return [
		...writes.create,
		read(
			`SELECT CASE WHEN EXISTS (SELECT 1 FROM coordinator_scopes WHERE scope_id = ?)
			AND NOT EXISTS (${expected} EXCEPT ${actual})
			AND NOT EXISTS (${actual} EXCEPT ${expected})
			THEN 1 ELSE json('source_attachment_grants_changed') END`,
			key.destinationScopeId,
			approved,
			key.destinationScopeId,
			key.destinationScopeId,
			approved,
		),
		writes.audit,
	];
}

function serializeAudience(
	{ initiator, source, destination, teamRemovalSeq }: CoordinatorAttachmentEvidence,
	excludedDeviceIds: readonly string[] = [],
) {
	const scope = ({ scopeEpoch, members }: CoordinatorAttachmentEvidence["source"]) => ({
		scopeEpoch,
		members: members.map((member) => member.slice(0, 7)),
	});
	return JSON.stringify({
		initiator: initiator.slice(0, 4),
		source: scope(source),
		destination: destination === "absent" ? destination : scope(destination),
		teamRemovalSeq,
		// Older approvals have no key, so their stored text stays byte-identical.
		...(excludedDeviceIds.length && { excludedDeviceIds: excludedDeviceIds.toSorted() }),
	});
}

function batchRefusal(error: unknown): boolean {
	return error instanceof Error && /malformed JSON|constraint failed/iu.test(error.message);
}

async function commitFailure(
	backend: DeviceRemovalBackend,
	key: AttachmentKey,
	decision: Statement,
	error: unknown,
): Promise<SourceAttachmentCommitResult> {
	if (!batchRefusal(error)) throw error;
	const current = first<{
		reason: CommitRefusal | "already_committed" | "receipt_missing" | null;
	}>(await backend.all(decision));
	if (!current) throw error;
	if (current.reason === "receipt_missing") throw new Error("source_attachment_receipt_missing");
	if (current.reason === "already_committed")
		return { kind: "committed", attachmentId: key.attemptId, repeated: true };
	return refuse(current.reason ?? "changed_during_commit");
}

function prepareStatements(
	key: AttachmentKey,
	admin: string,
	approved: string,
	expiresAtMs: number,
	{ preserveOriginalDeadline = false }: { preserveOriginalDeadline?: boolean } = {},
): Statement[] {
	const ids = keyValues(key);
	return [
		write(
			`INSERT INTO ${ASSIGNMENTS}(assignment_id, group_id, source_scope_id, destination_scope_id)
			VALUES (?, ?, ?, ?) ON CONFLICT(assignment_id) DO NOTHING`,
			...ids.slice(1),
		),
		write(
			`INSERT INTO ${ATTEMPTS}(
			attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id,
			initiator_device_id, approval_json, expires_at_ms, source_generation, state)
			SELECT ?, a.assignment_id, a.group_id, a.source_scope_id, a.destination_scope_id, ?, ?, ?,
				COALESCE((SELECT max(source_generation) FROM ${ATTEMPTS} WHERE source_scope_id = a.source_scope_id), 0) + 1,
				'prepared'
			FROM ${ASSIGNMENTS} a
			WHERE (a.assignment_id, a.group_id, a.source_scope_id, a.destination_scope_id) = (?, ?, ?, ?)
				AND ? > ${ATTACHMENT_CLOCK_SQL}
				AND NOT EXISTS (SELECT 1 FROM ${ATTACHMENTS} t WHERE t.assignment_id = a.assignment_id
					OR (t.source_scope_id = a.source_scope_id AND t.destination_scope_id = a.destination_scope_id))
			ON CONFLICT DO NOTHING`,
			key.attemptId,
			admin,
			approved,
			expiresAtMs,
			...ids.slice(1),
			expiresAtMs,
		),
		// An unsuccessful prepare must not persist a new assignment binding.
		read(
			`WITH ${ATTACHMENT_REQUEST_SQL}
			SELECT CASE WHEN EXISTS (SELECT 1 FROM attempt WHERE state = 'prepared'
				AND initiator_device_id = ? AND approval_json = ? AND (? OR expires_at_ms = ?)
				AND expires_at_ms > ${ATTACHMENT_CLOCK_SQL})
			THEN 1 ELSE json('source_attachment_prepare_refused') END`,
			...ids,
			admin,
			admin,
			approved,
			preserveOriginalDeadline ? 1 : 0,
			expiresAtMs,
		),
	];
}

function audienceSql(createDestination: boolean) {
	return createDestination ? READ_ABSENT_ATTACHMENT_AUDIENCE_SQL : READ_ATTACHMENT_AUDIENCE_SQL;
}

function reviewedGeneration(manifest: string): number | null {
	try {
		const value: unknown = JSON.parse(manifest)?.source_generation;
		return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
	} catch {
		return null;
	}
}

/**
 * Existing destinations keep their exact roster. An absent destination uses the source roster,
 * less any excluded source members. The initiator always stays in the new Project.
 */
function audienceAuthorizes(
	audience: CoordinatorAttachmentEvidence,
	{ actor, keyId, excluded }: { actor: string; keyId: string; excluded: readonly string[] },
) {
	const source = new Set(audience.source.members.map(([deviceId]) => deviceId));
	if (audience.initiator[0] !== actor || audience.initiator[1] !== keyId || !source.has(actor))
		return false;
	const { destination } = audience;
	if (destination !== "absent")
		return (
			excluded.length === 0 &&
			destination.members.length > 0 &&
			destination.members.every(([deviceId]) => source.has(deviceId))
		);
	return validExclusions(audience, excluded);
}

/** Only a created Project leaves out source members, never its initiator, each once. */
function validExclusions(audience: CoordinatorAttachmentEvidence, excluded: readonly string[]) {
	const source = new Set(audience.source.members.map(([deviceId]) => deviceId));
	return (
		audience.destination === "absent" &&
		new Set(excluded).size === excluded.length &&
		!excluded.includes(audience.initiator[0]) &&
		excluded.every((deviceId) => source.has(deviceId))
	);
}

function approvalManifest(
	candidate: SourceAttachmentCandidate,
	generation: number,
	audience: CoordinatorAttachmentEvidence,
) {
	const excluded = candidate.excludedDeviceIds ?? [];
	return JSON.stringify({
		...attachmentWireKey(candidate.key),
		create_destination: candidate.createDestination,
		recipient_device_ids: null,
		...(excluded.length && { excluded_device_ids: excluded.toSorted() }),
		source_generation: generation,
		audience,
	});
}

function guardApproval(
	candidate: SourceAttachmentCandidate,
	deviceId: string,
	audience: string,
	generation: number,
) {
	const { key, createDestination } = candidate;
	// A retry can use the original reviewed generation only for this same prepared attempt.
	// The existing prepare readback checks the exact key, actor and approval before commit.
	return read(
		`SELECT CASE WHEN EXISTS (
			SELECT 1 FROM (${audienceSql(createDestination)}) current
			WHERE audience = ? AND (
				(source_generation = ? AND NOT EXISTS (SELECT 1 FROM ${ATTEMPTS} WHERE attempt_id = ?))
				OR (source_generation = ? + 1 AND EXISTS (
					SELECT 1 FROM ${ATTEMPTS} WHERE attempt_id = ? AND state = 'prepared'
						AND source_generation = current.source_generation
				))
			)
		) THEN 1 ELSE json('source_attachment_prepare_refused') END`,
		...facts(key, deviceId),
		audience,
		generation,
		key.attemptId,
		generation,
		key.attemptId,
	);
}

interface HistoryRow {
	attempt_id: string;
	assignment_id: string;
	destination_scope_id: string;
	source_generation: number;
	state: string;
	initiator_device_id: string;
	approval_json: string;
	receipt: string | null;
	receipt_matches: number | null;
}

function publicHistoryEntry(row: HistoryRow, groupId: string, sourceScopeId: string) {
	if (row.state === "committed" ? row.receipt_matches !== 1 : row.receipt !== null)
		throw new Error("source_attachment_receipt_inconsistent");
	const audience = JSON.parse(row.approval_json) as CoordinatorAttachmentEvidence;
	return {
		key: {
			groupId,
			sourceScopeId,
			attemptId: row.attempt_id,
			assignmentId: row.assignment_id,
			destinationScopeId: row.destination_scope_id,
		},
		sourceGeneration: row.source_generation,
		state: row.state,
		...(audience.destination === "absent" && { createsDestination: true }),
		initiatorDeviceId: row.initiator_device_id,
		initiatorKeyId: audience.initiator[1],
		participantDeviceIds: audience.source.members.map(([deviceId]) => deviceId),
	};
}

/** Trusted coordinator-internal API. Callers must authenticate the admin or sender before calling. */
export class SourceAttachmentOperations {
	constructor(
		private readonly backend: DeviceRemovalBackend,
		private readonly storage: StorageLayoutOptions = {},
	) {}

	/**
	 * An attachment copies members into a Project, so a frozen or adopted group takes none. It is
	 * refused before anything is prepared, because a prepared attempt pauses its participants.
	 */
	private async groupAccess(groupId: string): Promise<GroupAccess> {
		const layout = first<{ storage: string }>(
			await this.backend.all({ ...groupAccessStorage(this.storage), read: true }),
		);
		const verdict = groupAccessVerdict(layout?.storage, listedGroups([groupId]), this.storage);
		return {
			refusal: async () => {
				const found = await this.backend.all({ ...verdict, read: true });
				return groupAccessRefusal(groupAccessState(first<{ verdict: string }>(found)?.verdict));
			},
			guard: read(
				`SELECT CASE WHEN (${verdict.sql}) = 'open' THEN 1
				ELSE json('source_attachment_group_access') END`,
				...verdict.values,
			),
		};
	}

	/** One ordered snapshot. Callers must authorize the source before exposing history. */
	async readSourceHistory(
		groupId: string,
		sourceScopeId: string,
	): Promise<LegacySourceHistory | null> {
		const installed = await this.backend.all(
			read(`SELECT (${SOURCE_ATTACHMENT_STORAGE_PRESENT_SQL}) AS ready`),
		);
		if (first<{ ready: number }>(installed)?.ready !== 1) return null;
		const recorded = rows<HistoryRow>(
			await this.backend.all(
				read(
					`SELECT a.attempt_id, a.assignment_id, a.destination_scope_id, a.source_generation,
						a.state, a.initiator_device_id, a.approval_json, t.attempt_id AS receipt,
						(t.assignment_id = a.assignment_id AND t.source_scope_id = a.source_scope_id
							AND t.destination_scope_id = a.destination_scope_id) AS receipt_matches
					FROM ${ATTEMPTS} a LEFT JOIN ${ATTACHMENTS} t USING(attempt_id)
					WHERE a.group_id = ? AND a.source_scope_id = ?
					ORDER BY a.source_generation LIMIT ?`,
					groupId,
					sourceScopeId,
					MAX_LEGACY_SOURCE_HISTORY + 1,
				),
			),
		);
		const entries = recorded.map((row) => publicHistoryEntry(row, groupId, sourceScopeId));
		return parseLegacySourceHistory(
			{
				version: 2,
				complete: true,
				groupId,
				sourceScopeId,
				sourceGeneration: entries.at(-1)?.sourceGeneration ?? 0,
				entries,
			},
			groupId,
			sourceScopeId,
		);
	}

	async preview(
		key: AttachmentKey,
		initiatorDeviceId: string,
		options: { createDestination?: boolean } = {},
	): Promise<SourceAttachmentApproval | null> {
		const snapshot = first<{ audience: string }>(
			await this.backend.all(
				read(audienceSql(options.createDestination === true), ...facts(key, initiatorDeviceId)),
			),
		);
		return snapshot
			? {
					key: { ...key },
					initiatorDeviceId,
					audience: JSON.parse(snapshot.audience) as CoordinatorAttachmentEvidence,
				}
			: null;
	}

	async previewOrPrepareCandidate(
		request: SourceAttachmentApprovalRequest,
		proof: { deviceId: string; keyId: string },
	): Promise<SourceAttachmentApprovalResult> {
		const { key, createDestination } = request;
		if (createDestination && !/^managed-project:[a-f0-9]{64}$/u.test(key.destinationScopeId))
			return refuse("approval_unavailable");
		const access = await this.groupAccess(key.groupId);
		const closed = await access.refusal();
		if (closed) return refuse(closed);
		const snapshot = first<{ audience: string; source_generation: number }>(
			await this.backend.all(read(audienceSql(createDestination), ...facts(key, proof.deviceId))),
		);
		if (!snapshot) return refuse("approval_unavailable");
		const audience = JSON.parse(snapshot.audience) as CoordinatorAttachmentEvidence;
		const excluded = request.excludedDeviceIds ?? [];
		if (!audienceAuthorizes(audience, { actor: proof.deviceId, keyId: proof.keyId, excluded }))
			return refuse("approval_unavailable");
		if (request.action === "preview")
			return {
				kind: "preview",
				manifest: approvalManifest(request, snapshot.source_generation, audience),
			};
		const generation = reviewedGeneration(request.approvedManifest);
		if (
			generation === null ||
			approvalManifest(request, generation, audience) !== request.approvedManifest
		)
			return refuse("approval_changed");
		return this.prepareCandidate(
			request,
			proof.deviceId,
			{ raw: snapshot.audience, audience, generation },
			access,
		);
	}

	private async prepareCandidate(
		candidate: SourceAttachmentCandidate,
		deviceId: string,
		reviewed: { raw: string; audience: CoordinatorAttachmentEvidence; generation: number },
		access: GroupAccess,
	): Promise<SourceAttachmentApprovalResult> {
		const { key } = candidate;
		try {
			const statements = [
				access.guard,
				guardApproval(candidate, deviceId, reviewed.raw, reviewed.generation),
				...prepareStatements(
					key,
					deviceId,
					serializeAudience(reviewed.audience, candidate.excludedDeviceIds),
					Date.now() + 600_000,
					{ preserveOriginalDeadline: true },
				),
				readAttempt(key),
			];
			const result = (await this.backend.batch(statements)).at(-1);
			const row = first<{ source_generation: number; expires_at_ms: number }>(result);
			if (!row) throw new Error("source_attachment_prepare_missing");
			return {
				kind: "prepared",
				sourceGeneration: row.source_generation,
				expiresAtMs: row.expires_at_ms,
			};
		} catch (error) {
			if (!batchRefusal(error)) throw error;
			return refuse((await access.refusal()) ?? "prepare_conflict");
		}
	}

	/** The initiating admin explicitly accepts this preview. The coordinator supplies the deadline. */
	async prepareApproved(
		approval: SourceAttachmentApproval,
		{ adminDeviceId, expiresAtMs }: { adminDeviceId: string; expiresAtMs: number },
	) {
		const { key, initiatorDeviceId, audience } = approval;
		if (
			!Number.isSafeInteger(expiresAtMs) ||
			expiresAtMs < 0 ||
			!initiatorDeviceId ||
			initiatorDeviceId !== adminDeviceId ||
			initiatorDeviceId !== audience.initiator[0]
		)
			return refuse("invalid_approval");
		if (
			audience.destination === "absent" &&
			!/^managed-project:[a-f0-9]{64}$/u.test(key.destinationScopeId)
		)
			return refuse("invalid_approval");
		const excluded = audience.excludedDeviceIds ?? [];
		if (excluded.length && !validExclusions(audience, excluded)) return refuse("invalid_approval");
		const approved = serializeAudience(audience, excluded);
		const access = await this.groupAccess(key.groupId);
		try {
			await this.backend.batch([
				access.guard,
				...prepareStatements(key, initiatorDeviceId, approved, expiresAtMs),
			]);
			return { kind: "prepared" } as const;
		} catch (error) {
			if (!batchRefusal(error)) throw error;
			const saved = first<{ state: string; initiator_device_id: string; expired: number }>(
				await this.backend.all(readAttempt(key)),
			);
			if (
				saved?.state === "prepared" &&
				saved.initiator_device_id === initiatorDeviceId &&
				saved.expired === 1
			)
				return refuse("attempt_expired");
			return refuse((await access.refusal()) ?? "prepare_conflict");
		}
	}

	/** Recover the persisted key and deadline after a crash. This never renews approval or the attempt. */
	async findPreparedForSource({
		groupId,
		sourceScopeId,
		adminDeviceId,
	}: Pick<AttachmentKey, "groupId" | "sourceScopeId"> & { adminDeviceId: string }) {
		const found = first<{
			attempt_id: string;
			assignment_id: string;
			destination_scope_id: string;
			expires_at_ms: number;
			source_generation: number;
			expired: number;
		}>(
			await this.backend.all(
				read(
					`SELECT attempt_id, assignment_id, destination_scope_id, expires_at_ms, source_generation,
				expires_at_ms <= ${ATTACHMENT_CLOCK_SQL} AS expired
				FROM ${ATTEMPTS} WHERE source_scope_id = ? AND group_id = ?
					AND initiator_device_id = ? AND state = 'prepared'`,
					sourceScopeId,
					groupId,
					adminDeviceId,
				),
			),
		);
		if (!found) return null;
		return {
			kind: found.expired === 1 ? ("expired" as const) : ("prepared" as const),
			expiresAtMs: found.expires_at_ms,
			sourceGeneration: found.source_generation,
			key: {
				groupId,
				sourceScopeId,
				attemptId: found.attempt_id,
				assignmentId: found.assignment_id,
				destinationScopeId: found.destination_scope_id,
			},
		};
	}

	/** Record a sender's acknowledgment only after it has durably paused and drained legacy sends. */
	async acknowledgeDrained(
		key: AttachmentKey,
		{
			deviceId,
			keyId,
			sourceGeneration,
		}: { deviceId: string; keyId: string; sourceGeneration?: number },
	): Promise<SourceAttachmentAckResult> {
		const bindings = [...facts(key, deviceId), sourceGeneration ?? null, keyId];
		const [, observed] = await this.backend.batch([
			write(ACKNOWLEDGE_ATTACHMENT_SQL, ...bindings),
			read(READ_CURRENT_ATTACHMENT_ACK_SQL, ...bindings),
		]);
		return first(observed)
			? ({ kind: "acknowledged" } as const)
			: refuse("acknowledgment_unavailable");
	}

	/** Append to the existing destination, or create it with the approved grants in the same batch. */
	async commit(
		key: AttachmentKey,
		initiatorDeviceId: string,
		request?: CommitRequest,
		proof?: CommitProof,
	): Promise<SourceAttachmentCommitResult> {
		const receipt = { kind: "committed", attachmentId: key.attemptId } as const;
		const pending = first<{ approval_json: string; state: string }>(
			await this.backend.all(readAttempt(key)),
		);
		const audience =
			pending && (pending.state === "prepared" || (proof && pending.state === "committed"))
				? (JSON.parse(pending.approval_json) as CoordinatorAttachmentEvidence)
				: null;
		if (audience && request && !commitMatchesApproval(audience, request))
			return refuse("stale_approval");
		const decision = read(
			ATTACHMENT_DECISION_SQL,
			...facts(key, initiatorDeviceId),
			proof?.sourceGeneration ?? null,
			proof?.keyId ?? null,
			pending?.approval_json ?? null,
		);
		const provisioning = newDestinationStatements(
			key,
			initiatorDeviceId,
			pending?.state === "prepared" ? audience : null,
		);
		const access = await this.groupAccess(key.groupId);
		try {
			await this.backend.batch([
				access.guard,
				appendAttachment(key, decision, { createsDestination: provisioning.length > 0 }),
				...provisioning,
				write(
					`UPDATE ${ATTEMPTS} SET state = 'committed' WHERE attempt_id = ? AND state = 'prepared'`,
					key.attemptId,
				),
				read("SELECT CASE WHEN changes() = 1 THEN 1 ELSE json('attachment_terminal_write') END"),
			]);
			return { ...receipt, repeated: false };
		} catch (error) {
			const failure = await commitFailure(this.backend, key, decision, error);
			// Any other reason, and a repeat of a committed attempt, come first.
			if (failure.kind !== "refused" || failure.reason !== "changed_during_commit") return failure;
			return refuse((await access.refusal()) ?? failure.reason);
		}
	}

	/** Only the coordinator expires a pending attempt. Cancellation never restores traffic itself. */
	async cancelExpired(key: AttachmentKey) {
		const ids = keyValues(key);
		const [, observed] = await this.backend.batch([
			write(
				`WITH ${ATTACHMENT_REQUEST_SQL}
				UPDATE ${ATTEMPTS} SET state = 'cancelled' WHERE attempt_id IN (
					SELECT attempt_id FROM attempt WHERE state = 'prepared' AND expires_at_ms <= ${ATTACHMENT_CLOCK_SQL})`,
				...ids,
				null,
			),
			readAttempt(key),
		]);
		const saved = first<{ state: string }>(observed);
		if (saved?.state === "cancelled") return { kind: "cancelled" } as const;
		if (saved?.state === "committed") return refuse("terminal_conflict");
		return refuse(saved ? "attempt_not_expired" : "attempt_mismatch");
	}

	/** Recheck the original enrolled initiator and generation in the same batch as cancellation. */
	async recoverAttempt(
		key: AttachmentKey,
		action: SourceAttachmentRecoveryAction,
		proof: SourceAttachmentAckProof,
	): Promise<SourceAttachmentRecoveryResult> {
		const values = [...facts(key, proof.deviceId), proof.sourceGeneration, proof.keyId];
		const inspect = read(READ_ATTACHMENT_RECOVERY_SQL, ...values);
		const observed =
			action === "cancel_expired"
				? (
						await this.backend.batch([
							write(CANCEL_EXPIRED_ATTACHMENT_RECOVERY_SQL, ...values),
							inspect,
						])
					)[1]
				: await this.backend.all(inspect);
		const row = first<{ state: "prepared" | "cancelled" | "committed"; expired: number }>(observed);
		if (!row) return refuse("attempt_recovery_unavailable");
		if (action === "cancel_expired" && row.state !== "cancelled")
			return refuse(row.state === "committed" ? "terminal_conflict" : "attempt_not_expired");
		return { kind: row.state === "prepared" && row.expired === 1 ? "expired" : row.state };
	}
}
