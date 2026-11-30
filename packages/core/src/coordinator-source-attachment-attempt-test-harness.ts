import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	type AttachmentKey,
	type SourceAttachmentApproval,
	SourceAttachmentOperations,
} from "./coordinator-source-attachment-operations.js";
import { ASSIGNMENTS, ATTACHMENTS, ATTEMPTS } from "./coordinator-source-attachment-sql.js";

const adminDeviceId = "admin";
const expiresAtMs = Date.UTC(2099, 0);
const owner = { adminDeviceId, expiresAtMs };
const senderKeyId = "b".repeat(64);
const refuse = (reason: string) => ({ kind: "refused", reason });

export type WithBackend = (test: (backend: DeviceRemovalBackend) => Promise<void>) => Promise<void>;
type Statement = Parameters<DeviceRemovalBackend["all"]>[0];
const write = (sql: string, ...values: Statement["values"]): Statement => ({ sql, values });

export async function seed(backend: DeviceRemovalBackend, groupId: string) {
	const key: AttachmentKey = {
		groupId,
		attemptId: `${groupId}-attempt`,
		assignmentId: `${groupId}-assignment`,
		sourceScopeId: `${groupId}-source`,
		destinationScopeId: `${groupId}-destination`,
	};
	const { sourceScopeId, destinationScopeId } = key;
	await backend.batch([
		write("INSERT INTO groups(group_id, created_at) VALUES (?, 'seed')", groupId),
		write(
			`INSERT INTO coordinator_scopes
				(scope_id, label, group_id, kind, authority_type, membership_epoch, created_at, updated_at)
			VALUES (?, 'fixture', ?, 'team', 'coordinator', 1, 'seed', 'seed'),
				(?, 'fixture', ?, 'managed_project', 'coordinator', 1, 'seed', 'seed'),
				(?, 'fixture', ?, 'managed_project', 'coordinator', 1, 'seed', 'seed')`,
			sourceScopeId,
			groupId,
			destinationScopeId,
			groupId,
			`${groupId}-other`,
			groupId,
		),
		write(
			`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, key_id, created_at)
			VALUES (?, 'admin', 'fixture-admin', 'fp-admin', ?, 'seed'),
				(?, 'sender', 'fixture-sender', 'fp-sender', ?, 'seed'),
				(?, 'recipient', 'fixture-recipient', 'fp-recipient', ?, 'seed')`,
			groupId,
			"a".repeat(64),
			groupId,
			senderKeyId,
			groupId,
			"c".repeat(64),
		),
		write(
			`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
			VALUES (?, 'sender', 1, 'seed'), (?, 'recipient', 1, 'seed')`,
			sourceScopeId,
			destinationScopeId,
		),
	]);
	return { key, ops: new SourceAttachmentOperations(backend) };
}

export async function preview(
	ops: SourceAttachmentOperations,
	key: AttachmentKey,
): Promise<SourceAttachmentApproval> {
	const approval = await ops.preview(key, adminDeviceId);
	if (!approval) throw new Error("expected a preview for the seeded source and destination");
	return approval;
}

function source({ groupId, sourceScopeId }: AttachmentKey) {
	return { groupId, sourceScopeId, adminDeviceId };
}

function prepareAndRecover(withBackend: WithBackend) {
	it("persists the exact approval and rolls back conflicts without binding their assignment", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "prepare");
			const approval = await preview(ops, key);
			expect(approval.audience.source.members).toEqual([
				["sender", senderKeyId, null, "seed", "member", 1, "seed"],
			]);
			expect(await ops.prepareApproved(approval, { ...owner, adminDeviceId: "sender" })).toEqual(
				refuse("invalid_approval"),
			);
			expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
			expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
			expect(
				await ops.prepareApproved(approval, { ...owner, expiresAtMs: expiresAtMs + 1 }),
			).toEqual(refuse("prepare_conflict"));
			expect(
				await ops.prepareApproved(
					{ ...approval, audience: { ...approval.audience, teamRemovalSeq: 1 } },
					owner,
				),
			).toEqual(refuse("prepare_conflict"));

			const blocked = await preview(ops, {
				...key,
				attemptId: "blocked-attempt",
				assignmentId: "blocked-assignment",
			});
			expect(await ops.prepareApproved(blocked, owner)).toEqual(refuse("prepare_conflict"));
			expect(
				await backend.all({
					sql: `SELECT assignment_id FROM ${ASSIGNMENTS} WHERE assignment_id = ?`,
					values: [blocked.key.assignmentId],
					read: true,
				}),
			).toMatchObject({ results: [] });

			const restarted = new SourceAttachmentOperations(backend);
			expect(await restarted.findPreparedForSource(source(key))).toEqual({
				kind: "prepared",
				key,
				expiresAtMs,
				sourceGeneration: 1,
			});
			expect(
				await restarted.findPreparedForSource({ ...source(key), adminDeviceId: "sender" }),
			).toBeNull();
			expect(
				await restarted.findPreparedForSource({ ...source(key), groupId: "other-group" }),
			).toBeNull();
		}));
}

function expireAndRetry(withBackend: WithBackend) {
	it("recovers an expired attempt without renewal and requires a new attempt after cancellation", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "expiry");
			const approval = await preview(ops, key);
			expect(await ops.prepareApproved(approval, { ...owner, expiresAtMs: 0 })).toEqual(
				refuse("prepare_conflict"),
			);
			expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
			expect(await ops.cancelExpired(key)).toEqual(refuse("attempt_not_expired"));

			// Simulate time passing without a timer or a race against the database clock.
			await backend.batch([
				write(`UPDATE ${ATTEMPTS} SET expires_at_ms = 0 WHERE attempt_id = ?`, key.attemptId),
			]);
			const restarted = new SourceAttachmentOperations(backend);
			expect(await restarted.prepareApproved(approval, owner)).toEqual(refuse("attempt_expired"));
			expect(await restarted.prepareApproved(approval, { ...owner, expiresAtMs: 0 })).toEqual(
				refuse("attempt_expired"),
			);
			expect(await restarted.findPreparedForSource(source(key))).toEqual({
				kind: "expired",
				key,
				expiresAtMs: 0,
				sourceGeneration: 1,
			});
			expect(await restarted.cancelExpired({ ...key, assignmentId: "wrong-assignment" })).toEqual(
				refuse("attempt_mismatch"),
			);
			expect(await restarted.cancelExpired(key)).toEqual({ kind: "cancelled" });
			expect(await restarted.cancelExpired(key)).toEqual({ kind: "cancelled" });
			expect(await restarted.findPreparedForSource(source(key))).toBeNull();
			expect(await restarted.prepareApproved(approval, owner)).toEqual(refuse("prepare_conflict"));

			const retry = { ...key, attemptId: "expiry-retry" };
			const redirected = await preview(restarted, { ...retry, destinationScopeId: "expiry-other" });
			expect(await restarted.prepareApproved(redirected, owner)).toEqual(
				refuse("prepare_conflict"),
			);
			expect(await restarted.prepareApproved(await preview(restarted, retry), owner)).toEqual({
				kind: "prepared",
			});
			expect(await restarted.findPreparedForSource(source(key))).toEqual({
				kind: "prepared",
				key: retry,
				expiresAtMs,
				sourceGeneration: 2,
			});
		}));
}

function retainCommittedBinding(withBackend: WithBackend) {
	it("does not reopen or redirect a committed assignment and allows another destination", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "committed");
			expect(await ops.prepareApproved(await preview(ops, key), owner)).toEqual({
				kind: "prepared",
			});
			// Seed the terminal state that a later slice will write atomically.
			await backend.batch([
				write(`UPDATE ${ATTEMPTS} SET state = 'committed' WHERE attempt_id = ?`, key.attemptId),
				write(
					`INSERT INTO ${ATTACHMENTS}
						(attempt_id, assignment_id, source_scope_id, destination_scope_id, committed_at_ms)
					VALUES (?, ?, ?, ?, 1)`,
					key.attemptId,
					key.assignmentId,
					key.sourceScopeId,
					key.destinationScopeId,
				),
			]);
			expect(await ops.cancelExpired(key)).toEqual(refuse("terminal_conflict"));
			expect(await ops.findPreparedForSource(source(key))).toBeNull();

			const next = { ...key, attemptId: "committed-next" };
			const other = { ...next, assignmentId: "committed-other-assignment" };
			for (const refused of [next, other, { ...next, destinationScopeId: "committed-other" }]) {
				expect(await ops.prepareApproved(await preview(ops, refused), owner)).toEqual(
					refuse("prepare_conflict"),
				);
			}
			const distinct = { ...other, destinationScopeId: "committed-other" };
			expect(await ops.prepareApproved(await preview(ops, distinct), owner)).toEqual({
				kind: "prepared",
			});
			expect(await ops.findPreparedForSource(source(key))).toMatchObject({
				key: distinct,
				sourceGeneration: 2,
			});
		}));
}

function previewAbsentDestination(withBackend: WithBackend) {
	it("previews a new destination only when that destination is unused", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "absent");
			const options = { createDestination: true };
			expect(await ops.preview(key, adminDeviceId, options)).toBeNull();
			const newKey = { ...key, destinationScopeId: `managed-project:${"0".repeat(64)}` };
			expect(await ops.preview(newKey, adminDeviceId)).toBeNull();
			expect(await ops.preview(newKey, "unenrolled", options)).toBeNull();
			const approval = await ops.preview(newKey, adminDeviceId, options);
			expect(approval?.audience.destination).toBe("absent");
			if (!approval) throw new Error("expected a preview for a new destination");
			expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
		}));
}

export function registerAttachmentAttemptContract(withBackend: WithBackend) {
	prepareAndRecover(withBackend);
	expireAndRetry(withBackend);
	retainCommittedBinding(withBackend);
	previewAbsentDestination(withBackend);
}
