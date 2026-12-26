import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	type ClosedState,
	closeGroup,
	refusalCode,
} from "./coordinator-group-access-gate-test-harness.js";
import {
	preview,
	seed,
	type WithBackend,
} from "./coordinator-source-attachment-attempt-test-harness.js";
import {
	createFixture,
	emptyDestination,
} from "./coordinator-source-attachment-commit-test-harness.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import {
	ATTACHMENTS,
	ATTEMPTS,
	SOURCE_ATTACHMENT_FEATURE,
} from "./coordinator-source-attachment-sql.js";

const owner = { adminDeviceId: "admin", expiresAtMs: Date.UTC(2099, 0) };
const sender = { deviceId: "sender", keyId: "b".repeat(64), sourceGeneration: 1 };
const committed = { kind: "committed", repeated: false };

async function fixture(backend: DeviceRemovalBackend, groupId: string) {
	const { key, ops } = await seed(backend, groupId);
	const exec = (sql: string, ...values: string[]) => backend.batch([{ sql, values }]);
	const rows = async (sql: string, ...values: string[]) =>
		((await backend.all({ sql, values, read: true })) as { results: unknown[] }).results;
	return {
		key,
		ops,
		close: (state: ClosedState) => closeGroup(exec, groupId, state),
		reopen: () => exec("DELETE FROM coordinator_group_access WHERE group_id = ?", groupId),
		async prepare() {
			expect(await ops.prepareApproved(await preview(ops, key), owner)).toEqual({
				kind: "prepared",
			});
			await exec(
				`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at,
				capabilities_json) VALUES (?, 'sender', '[]', 'seed', '2099-01-01T00:00:00.000Z', ?)`,
				groupId,
				JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
			);
			expect(await ops.acknowledgeDrained(key, sender)).toEqual({ kind: "acknowledged" });
		},
		/** Everything an attachment can write. */
		written: () =>
			Promise.all([
				rows(`SELECT * FROM ${ATTEMPTS} WHERE group_id = ? ORDER BY attempt_id`, groupId),
				rows(`SELECT attempt_id FROM ${ATTACHMENTS} WHERE attempt_id = ?`, key.attemptId),
				rows("SELECT scope_id FROM coordinator_scopes WHERE group_id = ? ORDER BY 1", groupId),
				rows(
					`SELECT scope_id, device_id, status FROM coordinator_scope_memberships
					WHERE scope_id LIKE ? ORDER BY 1, 2`,
					`${groupId}-%`,
				),
			]),
	};
}

/** The backend, with a change that lands after the operation's reads and before its batch. */
function racing(backend: DeviceRemovalBackend, beforeBatch: () => Promise<unknown>) {
	let called = false;
	return new SourceAttachmentOperations({
		all: (statement) => backend.all(statement),
		batch: async (statements) => {
			if (!called) {
				called = true;
				await beforeBatch();
			}
			return backend.batch(statements);
		},
	});
}

/** The backend must have the group access tables. */
export function registerAttachmentGroupAccess(withBackend: WithBackend) {
	registerPrepareRefusals(withBackend);
	registerCommitRefusals(withBackend);
}

function registerPrepareRefusals(withBackend: WithBackend) {
	it.each(["frozen", "adopted"] as const)(
		"neither previews nor prepares an attachment in a group that is %s",
		(state) =>
			withBackend(async (backend) => {
				const f = await fixture(backend, `access-prepare-${state}`);
				const refused = { kind: "refused", reason: refusalCode(state) };
				const approval = await preview(f.ops, f.key);
				const candidate = { key: f.key, createDestination: false } as const;
				const admin = { deviceId: "admin", keyId: "a".repeat(64) };
				const before = await f.written();

				expect(
					await racing(backend, () => f.close(state)).prepareApproved(approval, owner),
				).toEqual(refused);

				expect(await f.ops.prepareApproved(approval, owner)).toEqual(refused);
				for (const request of [
					{ ...candidate, action: "preview" as const },
					{ ...candidate, action: "prepare" as const, approvedManifest: "{}" },
				])
					expect(await f.ops.previewOrPrepareCandidate(request, admin)).toEqual(refused);
				expect(await f.written()).toEqual(before);
			}),
	);
}

function registerCommitRefusals(withBackend: WithBackend) {
	it("commits no attempt that was prepared before a freeze, until the freeze is cancelled", () =>
		withBackend(async (backend) => {
			const f = await fixture(backend, "access-commit");
			await f.prepare();
			const before = await f.written();
			const refused = { kind: "refused", reason: "group_access_frozen" };

			expect(
				await racing(backend, () => f.close("frozen")).commit(f.key, owner.adminDeviceId),
			).toEqual(refused);
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual(refused);
			expect(await f.written()).toEqual(before);

			await f.reopen();
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toMatchObject(committed);
		}));

	it("creates no Project for an attempt that was prepared before a freeze", () =>
		withBackend(async (backend) => {
			const groupId = "access-create";
			const f = await createFixture(backend, groupId, "f");
			await f.acknowledge();
			await closeGroup(f.exec, groupId, "frozen");

			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toEqual({
				kind: "refused",
				reason: "group_access_frozen",
			});
			expect(await f.snapshot()).toEqual(emptyDestination);

			await f.exec("DELETE FROM coordinator_group_access WHERE group_id = ?", groupId);
			expect(await f.ops.commit(f.key, owner.adminDeviceId)).toMatchObject(committed);
		}));

	it.each(["frozen", "adopted"] as const)(
		"still answers a repeat of a committed attachment in a group that is %s",
		(state) =>
			withBackend(async (backend) => {
				const f = await fixture(backend, `access-repeat-${state}`);
				await f.prepare();
				expect(await f.ops.commit(f.key, owner.adminDeviceId)).toMatchObject(committed);
				const before = await f.written();
				await f.close(state);

				expect(await f.ops.commit(f.key, owner.adminDeviceId)).toMatchObject({
					kind: "committed",
					repeated: true,
				});
				expect(await f.written()).toEqual(before);
			}),
	);
}
