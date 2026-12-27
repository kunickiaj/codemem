/* A private memory reaches another device only through its author's personal Space. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toJson } from "./db.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";
import { applyReplicationOps, setSyncResetState } from "./sync-replication.js";
import { initTestSchemaWithPeers, pairedSender, pairedSnapshotSender } from "./test-utils.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

const MANAGED = "managed-project:only-me";
const PERSONAL = "personal:actor-1";
const NOW = "2026-01-01T00:00:00Z";

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, ["dev-remote"]);
});

afterEach(() => db.close());

/** Grants a coordinator Space to the devices with retained proofs, as a trusted refresh would. */
async function grantProvenScope(scopeId: string, deviceIds: string[]): Promise<void> {
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id, group_id,
		 membership_epoch, status, created_at, updated_at)
		 VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', 'group-1', 1, 'active', ?, ?)`,
	).run(scopeId, scopeId, NOW, NOW);
	for (const deviceId of deviceIds) {
		db.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES (?, ?, 'member', 'active', 1, ?)`,
		).run(scopeId, deviceId, NOW);
	}
	await refreshTestScopeRows(db);
}

function memoryPayload(scopeId: string, fields: Record<string, unknown>) {
	return {
		kind: "discovery",
		title: "Only me",
		body_text: "Remote body",
		confidence: 0.8,
		active: 1,
		created_at: NOW,
		updated_at: NOW,
		scope_id: scopeId,
		origin_device_id: "dev-remote",
		...fields,
	};
}

function privateOp(scopeId: string, fields: Record<string, unknown>): ReplicationOp {
	return {
		op_id: `op-${Math.random().toString(36).slice(2, 8)}`,
		entity_type: "memory_item",
		entity_id: "key:only-me",
		op_type: "upsert",
		payload_json: toJson(memoryPayload(scopeId, fields)),
		clock_rev: 1,
		clock_updated_at: NOW,
		clock_device_id: "dev-remote",
		device_id: "dev-remote",
		created_at: NOW,
		scope_id: scopeId,
	};
}

const snapshotSender = () => pairedSnapshotSender(db, "dev-local", "dev-remote");

const stored = (importKey: string) =>
	db.prepare("SELECT COUNT(*) FROM memory_items WHERE import_key = ?").pluck().get(importKey);
const logged = (opId: string) =>
	db.prepare("SELECT reason FROM sync_scope_rejections WHERE op_id = ?").pluck().get(opId);

function expectRefused(op: ReplicationOp, result: ReturnType<typeof applyReplicationOps>) {
	expect(result.applied).toBe(0);
	expect(result.rejected).toBe(1);
	expect(result.rejections[0]).toMatchObject({ op_id: op.op_id, reason: "scope_mismatch" });
	expect(logged(op.op_id)).toBe("scope_mismatch");
	expect(stored(op.entity_id)).toBe(0);
}

describe("a peer's op carrying a private memory", () => {
	it.each([
		["visibility private", { visibility: "private" }],
		["metadata visibility personal", { metadata_json: { visibility: "personal" } }],
	])("is refused from an authorized sender in a managed Space (%s)", async (_case, fields) => {
		await grantProvenScope(MANAGED, ["dev-remote", "dev-local"]);
		const op = privateOp(MANAGED, fields);

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: { peerDeviceId: "dev-remote" },
		});

		expectRefused(op, result);
	});

	it("is refused from a peer without scoped sync, which skips membership checks", async () => {
		await grantProvenScope(MANAGED, ["dev-remote", "dev-local"]);
		const op = privateOp(MANAGED, { visibility: "private" });

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: { peerDeviceId: "dev-remote", enabled: false },
		});

		expectRefused(op, result);
	});

	it("is applied through its author's personal Space", async () => {
		await grantProvenScope(PERSONAL, ["dev-remote", "dev-local"]);
		const op = privateOp(PERSONAL, { visibility: "private", actor_id: "actor-1" });

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: { peerDeviceId: "dev-remote" },
		});

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(stored(op.entity_id)).toBe(1);
	});
});

describe("a bootstrap snapshot holding a private memory", () => {
	beforeEach(() => {
		setSyncResetState(db, { generation: 1, snapshot_id: "snap-1", baseline_cursor: null });
	});

	const item = (key: string, scopeId: string, fields: Record<string, unknown>) =>
		({
			entity_id: key,
			op_type: "upsert",
			payload_json: toJson({
				...memoryPayload(scopeId, fields),
				metadata_json: { clock_device_id: "peer-dev" },
			}),
			clock_rev: 1,
			clock_updated_at: NOW,
			clock_device_id: "peer-dev",
		}) as SyncMemorySnapshotItem;
	const reset = (scopeId: string) => ({
		reset_required: true as const,
		reason: "generation_mismatch",
		generation: 2,
		snapshot_id: "snap-2",
		baseline_cursor: "2026-01-01T00:00:05Z|base-op",
		retained_floor_cursor: null,
		scope_id: scopeId,
	});

	it.each([
		{ name: "apply", bootstrap: applyBootstrapSnapshot },
		{ name: "merge", bootstrap: mergeBootstrapSnapshot },
	])("$name refuses it in a Space other than its author's personal Space", ({ bootstrap }) => {
		const items = [
			item("shared-key", MANAGED, { visibility: "shared" }),
			item("private-key", MANAGED, { visibility: "private" }),
		];

		expect(() => bootstrap(db, "dev-remote", items, reset(MANAGED))).toThrow("scope_mismatch");

		expect(stored("shared-key")).toBe(0);
		expect(stored("private-key")).toBe(0);
	});

	it("applies it from its author's own personal Space", () => {
		const items = [
			item("own-private-key", PERSONAL, {
				visibility: "private",
				actor_id: "actor-1",
				workspace_kind: "personal",
				workspace_id: PERSONAL,
			}),
		];

		const result = applyBootstrapSnapshot(
			db,
			"dev-remote",
			items,
			reset(PERSONAL),
			undefined,
			snapshotSender(),
		);

		expect(result.ok).toBe(true);
		expect(
			db
				.prepare(
					"SELECT scope_id, visibility FROM memory_items WHERE import_key = 'own-private-key'",
				)
				.get(),
		).toEqual({ scope_id: PERSONAL, visibility: "private" });
	});
});

describe("a private memory whose fields name another person's personal Space", () => {
	const ALICE = "personal:alice";
	const BLANK_ACTOR = { visibility: "private", actor_id: "", metadata_json: { actor_id: "bob" } };
	const CONFLICTS = [
		["a blank actor_id and metadata naming Bob", BLANK_ACTOR],
		[
			"a blank workspace_id and metadata naming Bob's Space",
			{
				visibility: "private",
				actor_id: "alice",
				workspace_id: "",
				metadata_json: { workspace_id: "personal:bob" },
			},
		],
		[
			"a whitespace workspace_id and metadata naming Bob's Space",
			{
				visibility: "private",
				actor_id: "alice",
				workspace_id: "  ",
				metadata_json: { workspace_id: "personal:bob" },
			},
		],
	] as const;
	const scoped = { peerDeviceId: "dev-remote" };
	const unscoped = { peerDeviceId: "dev-remote", enabled: false };

	beforeEach(async () => {
		await grantProvenScope(ALICE, ["dev-remote", "dev-local"]);
		setSyncResetState(db, { generation: 1, snapshot_id: "snap-1", baseline_cursor: null });
	});

	it.each(
		CONFLICTS.flatMap(([name, fields]) => [
			{ name, mode: "scoped", validation: scoped, fields },
			{ name, mode: "unscoped", validation: unscoped, fields },
		]),
	)("is refused through Alice's Space with $name ($mode sync)", ({ validation, fields }) => {
		const op = privateOp(ALICE, fields);

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: validation,
		});

		expectRefused(op, result);
	});

	it.each([
		{ name: "apply", bootstrap: applyBootstrapSnapshot },
		{ name: "merge", bootstrap: mergeBootstrapSnapshot },
	])(
		"$name refuses a bootstrap item with a blank actor_id and metadata naming Bob",
		({ bootstrap }) => {
			const op = privateOp(ALICE, BLANK_ACTOR);
			const item = {
				entity_id: "blank-actor-key",
				op_type: "upsert",
				payload_json: op.payload_json,
				clock_rev: 1,
				clock_updated_at: NOW,
				clock_device_id: "dev-remote",
			} as SyncMemorySnapshotItem;
			const reset = {
				reset_required: true as const,
				reason: "generation_mismatch",
				generation: 2,
				snapshot_id: "snap-2",
				baseline_cursor: "2026-01-01T00:00:05Z|base-op",
				retained_floor_cursor: null,
				scope_id: ALICE,
			};

			expect(() => bootstrap(db, "dev-remote", [item], reset, undefined, snapshotSender())).toThrow(
				"scope_mismatch",
			);
			expect(stored("blank-actor-key")).toBe(0);
		},
	);

	const PLACEHOLDER_METADATA = {
		visibility: "private",
		actor_id: "alice",
		workspace_id: ALICE,
		metadata_json: { actor_id: "local:local", workspace_id: "personal:local:local" },
	};

	it.each([
		{ mode: "scoped", validation: scoped },
		{ mode: "unscoped", validation: unscoped },
	])(
		"is applied when metadata only has the author from before identity setup ($mode sync)",
		({ validation }) => {
			const op = privateOp(ALICE, PLACEHOLDER_METADATA);

			const result = applyReplicationOps(db, [op], "dev-local", undefined, {
				...pairedSender(db, "dev-remote"),
				inboundScopeValidation: validation,
			});

			expect(result).toMatchObject({ applied: 1, rejected: 0 });
			expect(stored(op.entity_id)).toBe(1);
		},
	);

	it("is refused through a managed Space when metadata has the placeholder author", async () => {
		await grantProvenScope(MANAGED, ["dev-remote", "dev-local"]);
		const op = privateOp(MANAGED, PLACEHOLDER_METADATA);

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: scoped,
		});

		expectRefused(op, result);
	});

	it("is applied when blank top-level fields leave metadata naming Alice throughout", () => {
		const op = privateOp(ALICE, {
			visibility: "private",
			actor_id: "",
			workspace_id: " ",
			metadata_json: { actor_id: "alice", workspace_id: ALICE },
		});

		const result = applyReplicationOps(db, [op], "dev-local", undefined, {
			...pairedSender(db, "dev-remote"),
			inboundScopeValidation: scoped,
		});

		expect(result).toMatchObject({ applied: 1, rejected: 0 });
		expect(stored(op.entity_id)).toBe(1);
	});
});
