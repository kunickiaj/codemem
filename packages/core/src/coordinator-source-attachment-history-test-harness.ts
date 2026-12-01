import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	preview,
	seed,
	type WithBackend,
} from "./coordinator-source-attachment-attempt-test-harness.js";
import type {
	AttachmentKey,
	SourceAttachmentOperations,
} from "./coordinator-source-attachment-operations.js";
import {
	ASSIGNMENTS,
	ATTACHMENTS,
	ATTEMPTS,
	SOURCE_ATTACHMENT_FEATURE,
} from "./coordinator-source-attachment-sql.js";
import { SOURCE_ATTACHMENT_SCHEMA_STATEMENTS } from "./coordinator-source-attachment-storage.js";
import {
	type LegacySourceHistoryEntry,
	MAX_LEGACY_SOURCE_HISTORY,
} from "./legacy-source-history.js";

const owner = { adminDeviceId: "admin", expiresAtMs: Date.UTC(2099, 0) };
type Binding = Parameters<DeviceRemovalBackend["all"]>[0]["values"][number];

const execute =
	(backend: DeviceRemovalBackend) =>
	(sql: string, ...values: Binding[]) =>
		backend.batch([{ sql, values }]);

async function prepare(
	ops: SourceAttachmentOperations,
	key: AttachmentKey,
	createDestination = false,
) {
	const approval = await ops.preview(key, owner.adminDeviceId, { createDestination });
	if (!approval) throw new Error("expected source attachment preview");
	expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
	return approval;
}

async function commitNewDestination(
	backend: DeviceRemovalBackend,
	ops: SourceAttachmentOperations,
	key: AttachmentKey,
) {
	await prepare(ops, key, true);
	await execute(backend)(
		`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
		VALUES (?, 'sender', '[]', 'seed', ?, ?)`,
		key.groupId,
		new Date(owner.expiresAtMs).toISOString(),
		JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
	);
	expect(
		await ops.acknowledgeDrained(key, {
			deviceId: "sender",
			keyId: "b".repeat(64),
			sourceGeneration: 1,
		}),
	).toEqual({ kind: "acknowledged" });
	expect(await ops.commit(key, owner.adminDeviceId)).toMatchObject({ kind: "committed" });
}

function expectedHistory(
	groupId: string,
	sourceScopeId: string,
	entries: LegacySourceHistoryEntry[],
) {
	return {
		version: 2,
		complete: true,
		groupId,
		sourceScopeId,
		sourceGeneration: entries.length,
		entries,
	};
}

function timelineEntries(
	created: AttachmentKey,
	cancelled: AttachmentKey,
	pending: AttachmentKey,
): LegacySourceHistoryEntry[] {
	const metadata = { initiatorDeviceId: "admin", initiatorKeyId: "a".repeat(64) };
	return [
		{
			...metadata,
			key: created,
			sourceGeneration: 1,
			state: "committed",
			participantDeviceIds: ["sender"],
			createsDestination: true,
		},
		{
			...metadata,
			key: cancelled,
			sourceGeneration: 2,
			state: "cancelled",
			participantDeviceIds: ["sender"],
		},
		{
			...metadata,
			key: pending,
			sourceGeneration: 3,
			state: "prepared",
			participantDeviceIds: ["recipient", "sender"],
		},
	];
}

function verifyTimeline(withBackend: WithBackend) {
	it("returns only the requested source, with every generation and no private approval details", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "history");
			const { groupId, sourceScopeId } = key;
			const exec = execute(backend);
			const history = () => ops.readSourceHistory(groupId, sourceScopeId);
			expect(await history()).toEqual(expectedHistory(groupId, sourceScopeId, []));
			await exec(
				"UPDATE enrolled_devices SET identity_id = 'fixture-private-identity' WHERE group_id = ? AND device_id = 'admin'",
				groupId,
			);
			const created = { ...key, destinationScopeId: `managed-project:${"7".repeat(64)}` };
			await commitNewDestination(backend, ops, created);
			const cancelled = { ...key, assignmentId: "history-attach", attemptId: "history-cancelled" };
			await prepare(ops, cancelled);
			await exec(
				`UPDATE ${ATTEMPTS} SET expires_at_ms = 0 WHERE attempt_id = ?`,
				cancelled.attemptId,
			);
			expect(await ops.cancelExpired(cancelled)).toEqual({ kind: "cancelled" });
			await exec(
				`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
				VALUES (?, 'recipient', 1, 'seed')`,
				sourceScopeId,
			);
			const pending = { ...cancelled, attemptId: "history-pending" };
			await prepare(ops, pending);

			const other = await seed(backend, "history-other");
			await prepare(other.ops, other.key);
			expect(await history()).toEqual(
				expectedHistory(groupId, sourceScopeId, timelineEntries(created, cancelled, pending)),
			);
			expect(await ops.readSourceHistory(other.key.groupId, sourceScopeId)).toEqual(
				expectedHistory(other.key.groupId, sourceScopeId, []),
			);
			expect(await ops.readSourceHistory(groupId, other.key.sourceScopeId)).toEqual(
				expectedHistory(groupId, other.key.sourceScopeId, []),
			);
		}));
}

function verifyStorageReadiness(withBackend: WithBackend) {
	it("reports history unavailable when an attachment schema object is missing", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "history-unavailable");
			const exec = execute(backend);
			const index = "coordinator_source_attachment_pending";
			const restore = SOURCE_ATTACHMENT_SCHEMA_STATEMENTS.find((sql) =>
				sql.includes(`INDEX IF NOT EXISTS ${index}`),
			);
			if (!restore) throw new Error("expected the source attachment index statement");
			await exec(`DROP INDEX ${index}`);
			try {
				expect(await ops.readSourceHistory(key.groupId, key.sourceScopeId)).toBeNull();
			} finally {
				await exec(restore);
			}
			expect(await ops.readSourceHistory(key.groupId, key.sourceScopeId)).toEqual(
				expectedHistory(key.groupId, key.sourceScopeId, []),
			);
		}));
}

function verifyReceiptIntegrity(withBackend: WithBackend) {
	it.each([
		["committed", null],
		["committed", "mismatched"],
		["prepared", "mismatched"],
		["cancelled", "matched"],
	] as const)("rejects %s history with a %s receipt", (state, receipt) =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, `history-receipt-${state}-${receipt}`);
			const exec = execute(backend);
			await prepare(ops, key);
			await exec(`UPDATE ${ATTEMPTS} SET state = ? WHERE attempt_id = ?`, state, key.attemptId);
			if (receipt)
				await exec(
					`INSERT INTO ${ATTACHMENTS}
				(attempt_id, assignment_id, source_scope_id, destination_scope_id, committed_at_ms)
				VALUES (?, ?, ?, ?, 1)`,
					key.attemptId,
					key.assignmentId,
					key.sourceScopeId,
					receipt === "matched" ? key.destinationScopeId : "mismatched-destination",
				);
			await expect(ops.readSourceHistory(key.groupId, key.sourceScopeId)).rejects.toThrow(
				"source_attachment_receipt_inconsistent",
			);
		}),
	);
}

function verifyHistoryStructure(withBackend: WithBackend) {
	it.each([
		{ generation: 2, reason: "legacy_source_history_invalid_state" },
		{ generation: 3, reason: "legacy_source_history_incomplete" },
	])("rejects malformed history at generation $generation with $reason", ({ generation, reason }) =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, `history-invalid-${generation}`);
			const { audience } = await prepare(ops, key);
			await execute(backend)(
				`INSERT INTO ${ATTEMPTS}
				(attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id, initiator_device_id,
					approval_json, expires_at_ms, source_generation, state)
				VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'cancelled')`,
				`${key.attemptId}-cancelled`,
				key.assignmentId,
				key.groupId,
				key.sourceScopeId,
				key.destinationScopeId,
				owner.adminDeviceId,
				JSON.stringify(audience),
				generation,
			);
			await expect(ops.readSourceHistory(key.groupId, key.sourceScopeId)).rejects.toThrow(reason);
		}),
	);

	it("rejects a malformed cohort instead of returning history as complete", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "history-cohort");
			await prepare(ops, key);
			await execute(backend)(
				`UPDATE ${ATTEMPTS} SET approval_json = json_set(approval_json, '$.source.members', json('[]'))
				WHERE attempt_id = ?`,
				key.attemptId,
			);
			await expect(ops.readSourceHistory(key.groupId, key.sourceScopeId)).rejects.toThrow(
				"legacy_source_history_invalid_cohort",
			);
		}));
}

function verifySizeLimit(withBackend: WithBackend) {
	it("returns 512 entries, then rejects the source rather than returning a truncated history", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "history-limit");
			const exec = execute(backend);
			const { audience } = await preview(ops, key);
			await exec(
				`INSERT INTO ${ASSIGNMENTS}(assignment_id, group_id, source_scope_id, destination_scope_id)
				VALUES (?, ?, ?, ?)`,
				key.assignmentId,
				key.groupId,
				key.sourceScopeId,
				key.destinationScopeId,
			);
			const append = (first: number, last: number) =>
				exec(
					`WITH RECURSIVE generations(n) AS (
					VALUES (?) UNION ALL SELECT n + 1 FROM generations WHERE n < ?
				)
				INSERT INTO ${ATTEMPTS}
				(attempt_id, assignment_id, group_id, source_scope_id, destination_scope_id, initiator_device_id,
					approval_json, expires_at_ms, source_generation, state)
				SELECT 'history-limit-' || n, ?, ?, ?, ?, ?, ?, 0, n, 'cancelled' FROM generations`,
					first,
					last,
					key.assignmentId,
					key.groupId,
					key.sourceScopeId,
					key.destinationScopeId,
					owner.adminDeviceId,
					JSON.stringify(audience),
				);
			await append(1, MAX_LEGACY_SOURCE_HISTORY);
			const history = await ops.readSourceHistory(key.groupId, key.sourceScopeId);
			expect(history?.sourceGeneration).toBe(MAX_LEGACY_SOURCE_HISTORY);
			expect(history?.entries).toHaveLength(MAX_LEGACY_SOURCE_HISTORY);
			await append(MAX_LEGACY_SOURCE_HISTORY + 1, MAX_LEGACY_SOURCE_HISTORY + 1);
			await expect(ops.readSourceHistory(key.groupId, key.sourceScopeId)).rejects.toThrow(
				"legacy_source_history_incomplete",
			);
		}));
}

export function registerAttachmentHistoryContract(withBackend: WithBackend) {
	verifyTimeline(withBackend);
	verifyStorageReadiness(withBackend);
	verifyReceiptIntegrity(withBackend);
	verifyHistoryStructure(withBackend);
	verifySizeLimit(withBackend);
}
