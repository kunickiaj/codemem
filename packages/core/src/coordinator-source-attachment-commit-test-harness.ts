import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	preview,
	seed,
	type WithBackend,
} from "./coordinator-source-attachment-attempt-test-harness.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import {
	ACKS,
	ATTACHMENTS,
	ATTEMPTS,
	SOURCE_ATTACHMENT_FEATURE,
} from "./coordinator-source-attachment-sql.js";

type Binding = Parameters<DeviceRemovalBackend["all"]>[0]["values"][number];
const owner = { adminDeviceId: "admin", expiresAtMs: Date.UTC(2099, 0) };
const sender = { deviceId: "sender", keyId: "b".repeat(64), sourceGeneration: 1 };
const recipient = { deviceId: "recipient", keyId: "c".repeat(64), sourceGeneration: 1 };
const refusal = (reason: string) => ({ kind: "refused", reason });

function commands(backend: DeviceRemovalBackend) {
	const exec = (sql: string, ...values: Binding[]) => backend.batch([{ sql, values }]);
	const query = async (sql: string, ...values: Binding[]) => {
		const result = await backend.all({ sql, values, read: true });
		return (result as { results: unknown[] }).results;
	};
	return { exec, query };
}

async function prepared(
	backend: DeviceRemovalBackend,
	groupId: string,
	{ addSender = false } = {},
) {
	const { key, ops } = await seed(backend, groupId);
	const { exec, query } = commands(backend);
	if (addSender)
		await exec(
			`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
			VALUES (?, 'recipient', 1, 'seed')`,
			key.sourceScopeId,
		);
	const listCapability = (deviceId: string) =>
		exec(
			`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
			VALUES (?, ?, '[]', 'seed', ?, ?)`,
			groupId,
			deviceId,
			new Date(owner.expiresAtMs).toISOString(),
			JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
		);
	const approval = await preview(ops, key);
	expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
	const commit = () => ops.commit(key, owner.adminDeviceId);
	const acks = () =>
		query(
			`SELECT device_id, key_id FROM ${ACKS} WHERE attempt_id = ? ORDER BY device_id`,
			key.attemptId,
		);
	const receipts = () =>
		query(
			`SELECT attempt_id, assignment_id, source_scope_id, destination_scope_id
			FROM ${ATTACHMENTS} WHERE attempt_id = ?`,
			key.attemptId,
		);
	const attempt = () => query(`SELECT * FROM ${ATTEMPTS} WHERE attempt_id = ?`, key.attemptId);
	return { key, ops, exec, query, listCapability, commit, acks, receipts, attempt };
}

function verifyAck(withBackend: WithBackend) {
	it("requires each enrolled sender to acknowledge this attempt with its current key", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "ack", { addSender: true });
			expect(await f.commit()).toEqual(refusal("unsupported_participants"));
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual(
				refusal("acknowledgment_unavailable"),
			);
			await f.listCapability(sender.deviceId);
			await f.listCapability(recipient.deviceId);
			for (const invalid of [
				{ ...sender, deviceId: owner.adminDeviceId, keyId: "a".repeat(64) },
				{ ...sender, keyId: "e".repeat(64) },
				{ ...sender, sourceGeneration: 2 },
			]) {
				expect(await f.ops.acknowledgeDrained(f.key, invalid)).toEqual(
					refusal("acknowledgment_unavailable"),
				);
			}
			expect(
				await f.ops.acknowledgeDrained({ ...f.key, attemptId: "wrong-attempt" }, sender),
			).toEqual(refusal("acknowledgment_unavailable"));
			expect(await f.acks()).toEqual([]);

			expect(await f.ops.acknowledgeDrained(f.key, recipient)).toEqual({ kind: "acknowledged" });
			// The recipient can receive at the destination, but the source-only sender can still send.
			expect(await f.commit()).toEqual(refusal("missing_acknowledgments"));
			expect(await f.receipts()).toEqual([]);
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
			expect(await f.acks()).toEqual([
				{ device_id: recipient.deviceId, key_id: recipient.keyId },
				{ device_id: sender.deviceId, key_id: sender.keyId },
			]);
			expect(await f.commit()).toMatchObject({ kind: "committed", repeated: false });
		}));
}

function verifyChanges(withBackend: WithBackend) {
	it.each(["source join", "destination join", "device key rotation", "presence expiry"] as const)(
		"refuses commit after %s without changing the attempt or writing a receipt",
		(change) =>
			withBackend(async (backend) => {
				const f = await prepared(backend, `churn-${change}`);
				await f.listCapability(sender.deviceId);
				expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
				const before = await f.attempt();
				switch (change) {
					case "source join":
					case "destination join":
						await f.exec(
							`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
							VALUES (?, ?, 1, 'seed')`,
							change === "source join" ? f.key.sourceScopeId : f.key.destinationScopeId,
							change === "source join" ? recipient.deviceId : sender.deviceId,
						);
						break;
					case "device key rotation":
						await f.exec(
							"UPDATE enrolled_devices SET key_id = ? WHERE group_id = ? AND device_id = 'sender'",
							"e".repeat(64),
							f.key.groupId,
						);
						break;
					case "presence expiry":
						await f.exec(
							"UPDATE presence_records SET expires_at = '2000-01-01T00:00:00.000Z' WHERE group_id = ?",
							f.key.groupId,
						);
						break;
				}
				const reason = change === "presence expiry" ? "unsupported_participants" : "stale_approval";
				expect(await f.commit()).toEqual(refusal(reason));
				expect(await f.receipts()).toEqual([]);
				expect(await f.attempt()).toEqual(before);
			}),
	);
}

function verifyExpiry(withBackend: WithBackend) {
	it("rejects both acknowledgments and commit after database expiry", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "commit-expiry");
			await f.listCapability(sender.deviceId);
			await f.exec(
				`UPDATE ${ATTEMPTS} SET expires_at_ms = 0 WHERE attempt_id = ?`,
				f.key.attemptId,
			);
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual(
				refusal("acknowledgment_unavailable"),
			);
			expect(await f.acks()).toEqual([]);
			expect(await f.commit()).toEqual(refusal("attempt_expired"));
			expect(await f.receipts()).toEqual([]);
			expect(await f.ops.cancelExpired(f.key)).toEqual({ kind: "cancelled" });
			expect(await f.commit()).toEqual(refusal("terminal_conflict"));
		}));
}

function verifyAppend(withBackend: WithBackend) {
	it("rolls back a late transaction error and returns one receipt on concurrent owner retries", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "append");
			await f.listCapability(sender.deviceId);
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
			const members = () =>
				f.query(
					"SELECT * FROM coordinator_scope_memberships WHERE scope_id IN (?, ?) ORDER BY scope_id, device_id",
					f.key.sourceScopeId,
					f.key.destinationScopeId,
				);
			const before = await members();
			for (const action of ["INSERT", "UPDATE", "DELETE"]) {
				const row = action === "DELETE" ? "OLD" : "NEW";
				await f.exec(
					`CREATE TRIGGER attachment_test_no_membership_${action} BEFORE ${action} ON coordinator_scope_memberships
					WHEN ${row}.scope_id IN ('append-source', 'append-destination')
					BEGIN SELECT RAISE(ABORT, 'attachment must not write memberships'); END`,
				);
			}
			const broken = new SourceAttachmentOperations({
				all: (statement) => backend.all(statement),
				batch: (statements) =>
					backend.batch([
						...statements,
						{ sql: "SELECT json('late attachment fixture failure')", values: [], read: true },
					]),
			});
			const pending = await f.attempt();
			expect(await broken.commit(f.key, owner.adminDeviceId)).toEqual(
				refusal("changed_during_commit"),
			);
			expect(await f.receipts()).toEqual([]);
			expect(await f.attempt()).toEqual(pending);

			const receipt = { kind: "committed", attachmentId: f.key.attemptId };
			expect(await Promise.all([f.commit(), f.commit()])).toEqual(
				expect.arrayContaining([
					{ ...receipt, repeated: false },
					{ ...receipt, repeated: true },
				]),
			);
			expect(await f.ops.commit(f.key, sender.deviceId)).toEqual(refusal("initiator_mismatch"));
			expect(
				await f.ops.commit(
					{ ...f.key, destinationScopeId: "wrong-destination" },
					owner.adminDeviceId,
				),
			).toEqual(refusal("attempt_mismatch"));
			expect(await f.receipts()).toEqual([
				{
					attempt_id: f.key.attemptId,
					assignment_id: f.key.assignmentId,
					source_scope_id: f.key.sourceScopeId,
					destination_scope_id: f.key.destinationScopeId,
				},
			]);
			expect(await f.attempt()).toMatchObject([{ state: "committed" }]);
			expect(await members()).toEqual(before);
		}));
}

function verifyReceiptConsistency(withBackend: WithBackend) {
	it("fails a terminal retry if its durable receipt is missing", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "missing-receipt");
			await f.exec(
				`UPDATE ${ATTEMPTS} SET state = 'committed' WHERE attempt_id = ?`,
				f.key.attemptId,
			);
			await expect(f.commit()).rejects.toThrow("source_attachment_receipt_missing");
		}));
}

function verifyExistingOnly(withBackend: WithBackend) {
	it("cannot commit approval for a new destination through the existing-destination transaction", () =>
		withBackend(async (backend) => {
			const { key, ops } = await seed(backend, "existing-only");
			const newKey = { ...key, destinationScopeId: `managed-project:${"0".repeat(64)}` };
			const approval = await ops.preview(newKey, owner.adminDeviceId, { createDestination: true });
			if (!approval) throw new Error("expected preview for an unused destination");
			expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
			expect(await ops.commit(newKey, owner.adminDeviceId)).toEqual(
				refusal("destination_creation_unavailable"),
			);
			const { query } = commands(backend);
			expect(
				await query(`SELECT attempt_id FROM ${ATTACHMENTS} WHERE attempt_id = ?`, newKey.attemptId),
			).toEqual([]);
			expect(
				await query(
					"SELECT scope_id FROM coordinator_scopes WHERE scope_id = ?",
					newKey.destinationScopeId,
				),
			).toEqual([]);
		}));
}

export function registerAttachmentCommitContract(withBackend: WithBackend) {
	verifyAck(withBackend);
	verifyChanges(withBackend);
	verifyExpiry(withBackend);
	verifyAppend(withBackend);
	verifyReceiptConsistency(withBackend);
	verifyExistingOnly(withBackend);
}
