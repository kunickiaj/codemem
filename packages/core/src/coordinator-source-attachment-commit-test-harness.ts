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

type Exec = ReturnType<typeof commands>["exec"];

function commands(backend: DeviceRemovalBackend) {
	const exec = (sql: string, ...values: Binding[]) => backend.batch([{ sql, values }]);
	const query = async (sql: string, ...values: Binding[]) => {
		const result = await backend.all({ sql, values, read: true });
		return (result as { results: unknown[] }).results;
	};
	return { exec, query };
}

function listCapability(
	exec: ReturnType<typeof commands>["exec"],
	groupId: string,
	deviceId: string,
) {
	return exec(
		`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
		VALUES (?, ?, '[]', 'seed', ?, ?)`,
		groupId,
		deviceId,
		new Date(owner.expiresAtMs).toISOString(),
		JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
	);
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
	return {
		key,
		ops,
		exec,
		query,
		commit,
		acks,
		receipts,
		attempt,
		listCapability: (deviceId: string) => listCapability(exec, groupId, deviceId),
	};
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
	it.each([
		"source join",
		"destination join",
		"device key rotation",
		"presence expiry",
		"a sender turned off and on",
	] as const)(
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
					case "a sender turned off and on":
						await f.exec(
							`UPDATE coordinator_scope_memberships SET membership_epoch = membership_epoch + 1
							WHERE scope_id = ? AND device_id = 'sender'`,
							f.key.sourceScopeId,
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

function verifyRoster(withBackend: WithBackend) {
	it("rejects a repeated binding in the approval even when both sets match", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "duplicate-approved-binding");
			await f.listCapability(sender.deviceId);
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
			await f.exec(
				`UPDATE ${ATTEMPTS} SET approval_json = json_insert(approval_json, '$.source.members[#]',
					json_extract(approval_json, '$.source.members[0]')) WHERE attempt_id = ?`,
				f.key.attemptId,
			);
			const before = await f.attempt();
			expect(await f.commit()).toEqual(refusal("stale_approval"));
			expect(await f.receipts()).toEqual([]);
			expect(await f.attempt()).toEqual(before);
		}));

	it("rejects an empty source even when the approved source is also empty", () =>
		withBackend(async (backend) => {
			const f = await prepared(backend, "empty-approved-source");
			await f.exec(
				"DELETE FROM coordinator_scope_memberships WHERE scope_id = ?",
				f.key.sourceScopeId,
			);
			await f.exec(
				`UPDATE ${ATTEMPTS} SET approval_json = json_set(approval_json, '$.source.members', json('[]'))
				WHERE attempt_id = ?`,
				f.key.attemptId,
			);
			const before = await f.attempt();
			expect(await f.commit()).toEqual(refusal("stale_approval"));
			expect(await f.receipts()).toEqual([]);
			expect(await f.attempt()).toEqual(before);
		}));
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

export async function createFixture(
	backend: DeviceRemovalBackend,
	name: string,
	destinationChar: string,
	{
		excluded = [],
		arrange,
	}: {
		excluded?: string[];
		arrange?: (exec: Exec, sourceScopeId: string) => Promise<unknown>;
	} = {},
) {
	const { key: existingKey, ops } = await seed(backend, name);
	const key = {
		...existingKey,
		destinationScopeId: `managed-project:${destinationChar.repeat(64)}`,
	};
	const { groupId, sourceScopeId, destinationScopeId, attemptId } = key;
	const { exec, query } = commands(backend);
	await exec(
		"UPDATE coordinator_scopes SET coordinator_id = 'fixture-coordinator' WHERE scope_id = ?",
		sourceScopeId,
	);
	await exec(
		`INSERT INTO coordinator_scope_memberships(scope_id, device_id, role, membership_epoch, updated_at)
		VALUES (?, 'recipient', 'owner', 1, 'seed')`,
		sourceScopeId,
	);
	await arrange?.(exec, sourceScopeId);
	const options = { createDestination: true };
	const previewed = await ops.preview(key, owner.adminDeviceId, options);
	if (previewed?.audience.destination !== "absent")
		throw new Error("expected preview for an unused destination");
	const approval = excluded.length
		? { ...previewed, audience: { ...previewed.audience, excludedDeviceIds: excluded } }
		: previewed;
	expect(await ops.prepareApproved(approval, owner)).toEqual({ kind: "prepared" });
	const acknowledge = async () => {
		for (const participant of [sender, recipient]) {
			await listCapability(exec, groupId, participant.deviceId);
			expect(await ops.acknowledgeDrained(key, participant)).toEqual({ kind: "acknowledged" });
		}
	};
	const snapshot = async () => ({
		scope: await query("SELECT * FROM coordinator_scopes WHERE scope_id = ?", destinationScopeId),
		grants: await query(
			"SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
			destinationScopeId,
		),
		audits: await query(
			"SELECT * FROM coordinator_scope_membership_audit_log WHERE scope_id = ? ORDER BY device_id",
			destinationScopeId,
		),
		receipts: await query(`SELECT * FROM ${ATTACHMENTS} WHERE attempt_id = ?`, attemptId),
	});
	return { key, ops, approval, exec, query, acknowledge, snapshot };
}

export const emptyDestination = { scope: [], grants: [], audits: [], receipts: [] };

function verifyCreateApproval(withBackend: WithBackend) {
	it("requires the approved create mode, exact recipients, and all drain acknowledgments", () =>
		withBackend(async (backend) => {
			const f = await createFixture(backend, "create-approval", "1");
			for (const request of [
				{ createDestination: false, recipientDeviceIds: null },
				{ createDestination: true, recipientDeviceIds: [sender.deviceId] },
				{
					createDestination: true,
					recipientDeviceIds: [sender.deviceId, recipient.deviceId, "admin"],
				},
			]) {
				expect(await f.ops.commit(f.key, owner.adminDeviceId, request)).toEqual(
					refusal("stale_approval"),
				);
			}
			expect(await f.snapshot()).toEqual(emptyDestination);
			await listCapability(f.exec, f.key.groupId, sender.deviceId);
			await listCapability(f.exec, f.key.groupId, recipient.deviceId);
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual(
				refusal("missing_acknowledgments"),
			);
			expect(await f.snapshot()).toEqual(emptyDestination);
		}));
}

function verifyDestinationRace(withBackend: WithBackend) {
	it.each(["scope", "grant"] as const)(
		"refuses create when a destination %s appears after preview",
		(occupant) =>
			withBackend(async (backend) => {
				const f = await createFixture(
					backend,
					`create-race-${occupant}`,
					occupant === "scope" ? "2" : "3",
				);
				await f.acknowledge();
				if (occupant === "scope") {
					await f.exec(
						`INSERT INTO coordinator_scopes(scope_id, label, kind, group_id, created_at, updated_at)
					VALUES (?, 'raced', 'managed_project', ?, 'seed', 'seed')`,
						f.key.destinationScopeId,
						f.key.groupId,
					);
				} else {
					await f.exec(
						`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
					VALUES (?, 'admin', 1, 'seed')`,
						f.key.destinationScopeId,
					);
				}
				const before = await f.snapshot();
				expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual(refusal("stale_approval"));
				expect(await f.snapshot()).toEqual(before);
			}),
	);
}

function verifyCreateSourceChurn(withBackend: WithBackend) {
	it("rechecks the approved source roles when the write transaction begins", () =>
		withBackend(async (backend) => {
			const f = await createFixture(backend, "create-churn", "4");
			await f.acknowledge();
			const changed = new SourceAttachmentOperations({
				all: (statement) => backend.all(statement),
				batch: async (statements) => {
					await f.exec(
						"UPDATE coordinator_scope_memberships SET role = 'owner' WHERE scope_id = ? AND device_id = 'sender'",
						f.key.sourceScopeId,
					);
					return backend.batch(statements);
				},
			});
			expect(await changed.commit(f.key, owner.adminDeviceId)).toEqual(refusal("stale_approval"));
			expect(await f.snapshot()).toEqual(emptyDestination);
		}));
}

function verifyExactGrantWrite(withBackend: WithBackend) {
	it("rolls back the new scope and receipt if the grants written differ from approval", () =>
		withBackend(async (backend) => {
			const f = await createFixture(backend, "create-grant-check", "5");
			await f.acknowledge();
			await f.exec(
				`CREATE TRIGGER attachment_test_wrong_created_role AFTER INSERT ON coordinator_scope_memberships
				WHEN NEW.scope_id = 'managed-project:${"5".repeat(64)}' AND NEW.device_id = 'sender'
				BEGIN
					UPDATE coordinator_scope_memberships SET role = 'owner'
					WHERE scope_id = NEW.scope_id AND device_id = NEW.device_id;
				END`,
			);
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual(
				refusal("changed_during_commit"),
			);
			expect(await f.snapshot()).toEqual(emptyDestination);
			expect(
				await f.query(`SELECT state FROM ${ATTEMPTS} WHERE attempt_id = ?`, f.key.attemptId),
			).toEqual([{ state: "prepared" }]);
		}));
}

type CreateFixture = Awaited<ReturnType<typeof createFixture>>;
type CreatedState = Awaited<ReturnType<CreateFixture["snapshot"]>>;

function assertCreated(f: CreateFixture, result: CreatedState) {
	const grants = f.approval.audience.source.members.map(([device_id, , , , role]) => ({
		device_id,
		role,
		status: "active",
		membership_epoch: 1,
		group_id: f.key.groupId,
		coordinator_id: "fixture-coordinator",
	}));
	expect(result.scope).toMatchObject([
		{
			scope_id: f.key.destinationScopeId,
			kind: "managed_project",
			status: "active",
			group_id: f.key.groupId,
			coordinator_id: "fixture-coordinator",
			membership_epoch: 1,
		},
	]);
	expect(result.grants).toMatchObject(grants);
	expect(result.audits).toMatchObject(
		grants.map((grant) => ({
			...grant,
			action: "grant",
			actor_id: owner.adminDeviceId,
			actor_type: "source_attachment",
			effect_id: `source-attachment:${f.key.destinationScopeId}:${grant.device_id}`,
		})),
	);
	expect(result.receipts).toMatchObject([
		{
			attempt_id: f.key.attemptId,
			assignment_id: f.key.assignmentId,
			source_scope_id: f.key.sourceScopeId,
			destination_scope_id: f.key.destinationScopeId,
		},
	]);
}

function verifyCreateRollbackAndReplay(withBackend: WithBackend) {
	it("rolls back scope, grants, audits and receipt on a late failure and creates them once on retry", () =>
		withBackend(async (backend) => {
			const f = await createFixture(backend, "create-replay", "6");
			await f.acknowledge();
			const broken = new SourceAttachmentOperations({
				all: (statement) => backend.all(statement),
				batch: (statements) =>
					backend.batch([
						...statements,
						{ sql: "SELECT json('late creation fixture failure')", values: [], read: true },
					]),
			});
			expect(await broken.commit(f.key, owner.adminDeviceId)).toEqual(
				refusal("changed_during_commit"),
			);
			expect(await f.snapshot()).toEqual(emptyDestination);
			expect(
				await f.query(`SELECT state FROM ${ATTEMPTS} WHERE attempt_id = ?`, f.key.attemptId),
			).toEqual([{ state: "prepared" }]);
			const request = {
				createDestination: true,
				recipientDeviceIds: [sender.deviceId, recipient.deviceId],
			};
			const commit = () => f.ops.commit(f.key, owner.adminDeviceId, request);
			const receipt = { kind: "committed", attachmentId: f.key.attemptId };
			expect(await Promise.all([commit(), commit()])).toEqual(
				expect.arrayContaining([
					{ ...receipt, repeated: false },
					{ ...receipt, repeated: true },
				]),
			);
			const committed = await f.snapshot();
			assertCreated(f, committed);
			expect(await commit()).toEqual({ ...receipt, repeated: true });
			expect(await f.snapshot()).toEqual(committed);
		}));
}

function verifyCreateWithExclusions(withBackend: WithBackend) {
	it("creates the Project without a filtered-out member, who still acknowledges as a sender", () =>
		withBackend(async (backend) => {
			const f = await createFixture(backend, "create-excluded", "e", {
				excluded: [recipient.deviceId],
			});
			const everyone = {
				createDestination: true,
				recipientDeviceIds: [sender.deviceId, recipient.deviceId],
			};
			expect(await f.ops.commit(f.key, owner.adminDeviceId, everyone)).toEqual(
				refusal("stale_approval"),
			);
			await listCapability(f.exec, f.key.groupId, sender.deviceId);
			await listCapability(f.exec, f.key.groupId, recipient.deviceId);
			expect(await f.ops.acknowledgeDrained(f.key, sender)).toEqual({ kind: "acknowledged" });
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual(
				refusal("missing_acknowledgments"),
			);
			expect(await f.ops.acknowledgeDrained(f.key, recipient)).toEqual({ kind: "acknowledged" });
			const request = { createDestination: true, recipientDeviceIds: [sender.deviceId] };
			expect(await f.ops.commit(f.key, owner.adminDeviceId, request)).toMatchObject({
				kind: "committed",
				repeated: false,
			});
			const created = await f.snapshot();
			expect(created.grants.map((grant) => (grant as { device_id: string }).device_id)).toEqual([
				sender.deviceId,
			]);
			const history = await f.ops.readSourceHistory(f.key.groupId, f.key.sourceScopeId);
			expect(history?.entries.at(-1)?.participantDeviceIds.toSorted()).toEqual(
				[recipient.deviceId, sender.deviceId].toSorted(),
			);
		}));

	it.each([
		["the initiator", [owner.adminDeviceId]],
		["a device outside the Space", ["stranger"]],
		["the same device twice", [recipient.deviceId, recipient.deviceId]],
	])("refuses to prepare an exclusion of %s", (_case, excluded) =>
		withBackend(async (backend) => {
			const { key: existingKey, ops } = await seed(backend, `create-bad-exclusion-${_case}`);
			const key = { ...existingKey, destinationScopeId: `managed-project:${"f".repeat(64)}` };
			const previewed = await ops.preview(key, owner.adminDeviceId, { createDestination: true });
			if (!previewed) throw new Error("expected preview for an unused destination");
			const approval = {
				...previewed,
				audience: { ...previewed.audience, excludedDeviceIds: excluded },
			};
			expect(await ops.prepareApproved(approval, owner)).toEqual(refusal("invalid_approval"));
		}),
	);
}

/*
 * A source member the coordinator may not authorize for scope sync. The created Project must
 * leave it out: preview leaves it off the roster, and the grants the commit copies from the
 * source are checked against that roster.
 */
type Outsider = { deviceId: string; keyId: string };
const REVOKE = `INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
	evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
	VALUES (?, ?, ?, 'g', 'admin', 'pk', 'fp', 'seed')`;
// Each case has its own device and key: D1 runs the cases in one database, and a revocation
// applies in every group.
const UNAUTHORIZED_MEMBERS: [string, (exec: Exec, outsider: Outsider) => Promise<unknown>][] = [
	["a revoked device", (exec, { deviceId }) => exec(REVOKE, "device_id", deviceId, deviceId)],
	["a revoked key", (exec, { keyId }) => exec(REVOKE, "ed25519_key", keyId, keyId)],
	[
		"a disabled enrollment",
		(exec, { deviceId }) =>
			exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?", deviceId),
	],
	[
		"a stale membership epoch",
		(exec, { deviceId }) =>
			exec(
				"UPDATE coordinator_scope_memberships SET membership_epoch = 0 WHERE device_id = ?",
				deviceId,
			),
	],
	[
		"a key that isn't SSH Ed25519",
		(exec, { deviceId }) =>
			exec("UPDATE enrolled_devices SET key_id = '' WHERE device_id = ?", deviceId),
	],
];

function verifyCreateWithoutUnauthorizedMember(withBackend: WithBackend) {
	it.each(UNAUTHORIZED_MEMBERS.map(([name, change], index) => [name, change, index] as const))(
		"creates the Project without a source member with %s",
		(name, change, index) =>
			withBackend(async (backend) => {
				// The fixture's group is named after it.
				const groupId = `create-unauthorized-${index}`;
				const outsider = {
					deviceId: `outsider-${index}`,
					keyId: String(index).padStart(64, "d"),
				};
				const f = await createFixture(backend, groupId, "89abc".charAt(index), {
					arrange: async (exec, sourceScopeId) => {
						await exec(
							`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, key_id, created_at)
							VALUES (?, ?, 'fixture-outsider', 'fp-outsider', ?, 'seed')`,
							groupId,
							outsider.deviceId,
							outsider.keyId,
						);
						await exec(
							`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
							VALUES (?, ?, 1, 'seed')`,
							sourceScopeId,
							outsider.deviceId,
						);
						await change(exec, outsider);
					},
				});
				expect(
					f.approval.audience.source.members.map(([id]) => id),
					name,
				).not.toContain(outsider.deviceId);
				await f.acknowledge();
				expect(await f.ops.commit(f.key, owner.adminDeviceId)).toMatchObject({
					kind: "committed",
				});
				const created = await f.snapshot();
				assertCreated(f, created);
				expect(created.grants.map((grant) => (grant as { device_id: string }).device_id)).toEqual([
					recipient.deviceId,
					sender.deviceId,
				]);
			}),
	);
}

export function registerAttachmentCommitContract(withBackend: WithBackend) {
	verifyCreateWithExclusions(withBackend);
	verifyAck(withBackend);
	verifyChanges(withBackend);
	verifyRoster(withBackend);
	verifyExpiry(withBackend);
	verifyAppend(withBackend);
	verifyReceiptConsistency(withBackend);
	verifyCreateApproval(withBackend);
	verifyDestinationRace(withBackend);
	verifyCreateSourceChurn(withBackend);
	verifyExactGrantWrite(withBackend);
	verifyCreateRollbackAndReplay(withBackend);
	verifyCreateWithoutUnauthorizedMember(withBackend);
}
