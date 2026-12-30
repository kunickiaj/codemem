import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database as DatabaseType, Statement } from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import {
	assertWithinD1Limits,
	setupStore,
	sqliteD1,
	workerSchemaSql,
} from "./coordinator-auth-store-test-fixtures.js";
import {
	COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES,
	type CoordinatorLegacyTeamCompletionManifestV1,
} from "./coordinator-legacy-team-completion.js";
import {
	coordinatorStoreContractRowEdits,
	runCoordinatorStoreContract,
} from "./coordinator-store-test-harness.js";
import {
	D1CoordinatorStore,
	type D1DatabaseLike,
	type D1PreparedStatementLike,
} from "./d1-coordinator-store.js";
import {
	deterministicPolicyTeamId,
	legacyTeamCandidateId,
} from "./recipient-policy-identifiers.js";

const adminWrites = [
	["archive", (store: D1CoordinatorStore) => store.archiveGroup("group")],
	["rename", (store: D1CoordinatorStore) => store.renameDevice("group", "device", "New name")],
	["disable", (store: D1CoordinatorStore) => store.setDeviceEnabled("group", "device", false)],
] as const;

const malformedReceipts = [
	{ success: false, meta: { changes: 1 } },
	{ success: true, meta: {} },
];

// Unarchiving reads the group first, so this runs on a working database.
it.each(malformedReceipts)(
	"D1 admin unarchive rejects malformed write receipt %j",
	async (receipt) => {
		const { store: seed, db } = setupStore("D1");
		try {
			await seed.createGroup("group");
			await seed.archiveGroup("group");
			const d1 = sqliteD1(db);
			const batch = vi.fn(async (statements: D1PreparedStatementLike[]) => {
				const results = await d1.batch?.(statements);
				return [...(results ?? []).slice(0, -1), receipt];
			});
			const store = new D1CoordinatorStore({ prepare: d1.prepare, batch });

			await expect(store.unarchiveGroup("group")).rejects.toThrow(
				"device_ownership_authorization_unavailable",
			);
			expect(batch).toHaveBeenCalledOnce();
		} finally {
			await seed.close();
			if (db.open) db.close();
		}
	},
);

describe.each(adminWrites)("D1 admin %s", (_action, write) => {
	it.each(malformedReceipts)("rejects malformed write receipt %j", async (receipt) => {
		const statement = {} as Pick<D1PreparedStatementLike, "bind" | "run">;
		const prepare = vi.fn(() => statement as D1PreparedStatementLike);
		statement.bind = vi.fn(prepare);
		statement.run = vi.fn(async () => receipt);
		const batch = vi.fn(async () => [receipt]);
		const store = new D1CoordinatorStore({ prepare, batch });

		await expect(write(store)).rejects.toThrow("device_ownership_authorization_unavailable");
		expect(batch).toHaveBeenCalledExactlyOnceWith([statement]);
		expect(statement.run).not.toHaveBeenCalled();
	});
});

class SqliteD1Statement implements D1PreparedStatementLike {
	private bound: unknown[] = [];

	constructor(private readonly statement: Statement) {}

	bind(...values: unknown[]): D1PreparedStatementLike {
		assertWithinD1Limits(this.statement.source, values);
		this.bound = values;
		return this;
	}

	async first<T = unknown>(): Promise<T | null> {
		return (this.statement.get(...this.bound) as T | undefined) ?? null;
	}

	async run(): Promise<unknown> {
		return this.executeRunSync();
	}

	executeRunSync(): unknown {
		if (this.statement.reader) {
			return { results: this.statement.all(...this.bound), meta: { changes: 0 } };
		}
		const result = this.statement.run(...this.bound);
		return { meta: { changes: result.changes } };
	}

	async all<T = unknown>(): Promise<{ results?: T[] }> {
		return { results: this.statement.all(...this.bound) as T[] };
	}

	async raw<T = unknown>(): Promise<T[]> {
		return this.statement.raw(true).all(...this.bound) as T[];
	}
}

class SqliteD1Database implements D1DatabaseLike {
	constructor(protected readonly db: DatabaseType) {}

	prepare(query: string): D1PreparedStatementLike {
		assertWithinD1Limits(query);
		return new SqliteD1Statement(this.db.prepare(query));
	}

	async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
		return this.db.transaction(() => {
			const results: unknown[] = [];
			for (const statement of statements) {
				if (!(statement instanceof SqliteD1Statement)) {
					throw new Error("Unsupported D1 statement test double.");
				}
				results.push(statement.executeRunSync());
			}
			return results;
		})();
	}
}

class TrackingCompletionD1Database extends SqliteD1Database {
	completionRowsMaterialized = false;

	override prepare(query: string): D1PreparedStatementLike {
		if (query.includes("SELECT group_id, manifest_json FROM coordinator_legacy_team_completions")) {
			this.completionRowsMaterialized = true;
		}
		return super.prepare(query);
	}
}

class RacingReciprocalApprovalStatement implements D1PreparedStatementLike {
	private bound: unknown[] = [];
	private injected = false;

	constructor(
		private readonly db: DatabaseType,
		private readonly query: string,
	) {}

	bind(...values: unknown[]): D1PreparedStatementLike {
		this.bound = values;
		return this;
	}

	async first<T = unknown>(): Promise<T | null> {
		return (this.db.prepare(this.query).get(...this.bound) as T | undefined) ?? null;
	}

	async run(): Promise<unknown> {
		if (!this.injected) {
			this.injected = true;
			const [, groupId, requestingDeviceId, requestedDeviceId, low, high, createdAt] = this
				.bound as [string, string, string, string, string, string, string];
			this.db
				.prepare(`INSERT INTO coordinator_reciprocal_approvals(
					request_id,
					group_id,
					requesting_device_id,
					requested_device_id,
					pending_pair_low_device_id,
					pending_pair_high_device_id,
					status,
					created_at,
					resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`)
				.run("race-existing", groupId, requestedDeviceId, requestingDeviceId, low, high, createdAt);
		}
		const result = this.db.prepare(this.query).run(...this.bound);
		return { meta: { changes: result.changes } };
	}

	async all<T = unknown>(): Promise<{ results?: T[] }> {
		return { results: this.db.prepare(this.query).all(...this.bound) as T[] };
	}

	async raw<T = unknown>(): Promise<T[]> {
		return this.db
			.prepare(this.query)
			.raw(true)
			.all(...this.bound) as T[];
	}
}

class RacingSqliteD1Database extends SqliteD1Database {
	override prepare(query: string): D1PreparedStatementLike {
		if (query.includes("INSERT INTO coordinator_reciprocal_approvals(")) {
			return new RacingReciprocalApprovalStatement(this.db, query);
		}
		return super.prepare(query);
	}
}

class FailingAuditBatchD1Database extends SqliteD1Database {
	override async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
		return this.db.transaction(() => {
			const [mutation] = statements;
			if (!(mutation instanceof SqliteD1Statement)) {
				throw new Error("Unsupported D1 statement test double.");
			}
			mutation.executeRunSync();
			throw new Error("audit insert failed");
		})();
	}
}

class FailingDeviceRemovalBatchD1Database extends SqliteD1Database {
	override async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
		return this.db.transaction(() => {
			// Run the tombstone insert and every delete, then fail before the batch
			// ends so the rollback restores all three row types.
			const results: unknown[] = [];
			for (const statement of statements.slice(0, -1)) {
				if (!(statement instanceof SqliteD1Statement)) {
					throw new Error("Unsupported D1 statement test double.");
				}
				results.push(statement.executeRunSync());
			}
			throw new Error("device removal batch failed");
		})();
	}
}

class RacingRevokeBatchD1Database extends SqliteD1Database {
	private injected = false;

	override async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
		if (!this.injected) {
			this.injected = true;
			this.db
				.prepare(`UPDATE coordinator_scope_memberships
					SET status = 'revoked', membership_epoch = membership_epoch + 1, updated_at = ?
					WHERE scope_id = ? AND device_id = ?`)
				.run("2026-05-02T00:00:00.000Z", "scope-acme", "device-a");
		}
		return await super.batch(statements);
	}
}

class RacingCompletionInsertStatement implements D1PreparedStatementLike {
	private injected = false;

	constructor(
		private readonly db: DatabaseType,
		readonly statement: D1PreparedStatementLike,
	) {}

	bind(...values: unknown[]): D1PreparedStatementLike {
		this.statement.bind(...values);
		return this;
	}

	async first<T = unknown>(): Promise<T | null> {
		return await this.statement.first<T>();
	}

	/** Enrolls a second device in the group, once. */
	inject(): void {
		if (this.injected) return;
		this.injected = true;
		this.db
			.prepare(`INSERT INTO enrolled_devices(
				group_id, device_id, public_key, fingerprint, enabled, created_at
			) VALUES (?, ?, ?, ?, 1, ?)`)
			.run("g1", "device-b", "device-b-public-key", "2".repeat(64), "2026-09-01T00:00:00.000Z");
	}

	async run(): Promise<unknown> {
		this.inject();
		return await this.statement.run();
	}

	async all<T = unknown>(): Promise<{ results?: T[] }> {
		return await this.statement.all<T>();
	}

	async raw<T = unknown>(): Promise<T[]> {
		return await this.statement.raw<T>();
	}
}

class RacingCompletionD1Database extends SqliteD1Database {
	override prepare(query: string): D1PreparedStatementLike {
		const statement = super.prepare(query);
		return query.includes("INSERT OR IGNORE INTO coordinator_legacy_team_completions(")
			? new RacingCompletionInsertStatement(this.db, statement)
			: statement;
	}

	// The INSERT runs in one batch behind the capture's guards; nothing can write inside
	// it, so the roster changes just before the batch starts.
	override async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
		const unwrapped = statements.map((statement) => {
			if (!(statement instanceof RacingCompletionInsertStatement)) return statement;
			statement.inject();
			return statement.statement;
		});
		return super.batch(unwrapped);
	}
}

function legacyTeamCompletion(): CoordinatorLegacyTeamCompletionManifestV1 {
	const candidateRef = legacyTeamCandidateId("coord-a", "g1");
	return {
		version: 1,
		coordinator_id: "coord-a",
		candidate_ref: candidateRef,
		candidate_digest: "a".repeat(64),
		team_id: deterministicPolicyTeamId(candidateRef),
		team_digest: "b".repeat(64),
		source_digest: "c".repeat(64),
		finish_digest: "d".repeat(64),
		access_delta_digest: "e".repeat(64),
		team: {
			display_name: "Core Team",
			policy_revision: "f".repeat(64),
			device_eligibility_mode: "reviewed_allowlist",
		},
		memberships: [{ identity_id: "identity-a", role: "member" }],
		device_decisions: [
			{
				device_id: "device-a",
				key_fingerprint: "1".repeat(64),
				enabled: true,
				identity_id: "identity-a",
				decision: "included",
			},
		],
		project_mappings: [],
		project_recipients: [],
		completed_at: "2026-09-01T00:00:00.000Z",
	};
}

describe("D1CoordinatorStore", () => {
	function setupStore() {
		const tmpDir = mkdtempSync(join(tmpdir(), "d1-coord-test-"));
		const db = connectCoordinator(join(tmpDir, "coordinator.sqlite"));
		db.exec(`
			DROP TABLE IF EXISTS coordinator_legacy_team_completions;
			DROP TABLE IF EXISTS coordinator_scope_membership_effect_receipts;
			DROP TABLE IF EXISTS coordinator_scope_membership_audit_log;
			DROP TABLE IF EXISTS coordinator_scope_memberships;
			DROP TABLE IF EXISTS coordinator_scopes;
			DROP TABLE IF EXISTS coordinator_reciprocal_approvals;
			DROP TABLE IF EXISTS coordinator_join_requests;
			DROP TABLE IF EXISTS coordinator_invites;
			DROP TABLE IF EXISTS request_nonces;
			DROP TABLE IF EXISTS presence_records;
			DROP TABLE IF EXISTS enrolled_devices;
			DROP TABLE IF EXISTS groups;
		`);
		// Re-create the dropped tables from the Worker schema; SQLite startup already
		// installed the account extension that the schema's last block adds.
		db.exec(workerSchemaSql("v2"));
		const store = new D1CoordinatorStore(new SqliteD1Database(db));
		return {
			store,
			db,
			cleanup: async () => {
				await store.close();
				db.close();
				rmSync(tmpDir, { recursive: true, force: true });
			},
		};
	}

	runCoordinatorStoreContract("contract", () => {
		const { store, db, cleanup } = setupStore();
		return {
			store,
			...coordinatorStoreContractRowEdits((sql, ...values) => db.prepare(sql).run(...values)),
			cleanup,
		};
	});

	it("rejects an oversized completion before materializing D1 result rows", async () => {
		const { db, cleanup } = setupStore();
		const trackedDb = new TrackingCompletionD1Database(db);
		const trackedStore = new D1CoordinatorStore(trackedDb);
		try {
			db.prepare("INSERT INTO groups(group_id, display_name, created_at) VALUES (?, NULL, ?)").run(
				"g1",
				"2026-09-01T00:00:00.000Z",
			);
			db.prepare(`INSERT INTO coordinator_legacy_team_completions(
				group_id, candidate_ref, manifest_version, manifest_json, completed_at, created_at
			) VALUES (?, ?, 1, ?, ?, ?)`).run(
				"g1",
				"legacy-team-candidate:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				"x".repeat(COORDINATOR_LEGACY_TEAM_COMPLETION_MAX_BYTES + 1),
				"2026-09-01T00:00:00.000Z",
				"2026-09-01T00:00:00.000Z",
			);

			await expect(trackedStore.listLegacyTeamCompletions(["g1"])).rejects.toThrow(
				"completion_results_too_large",
			);
			expect(trackedDb.completionRowsMaterialized).toBe(false);
		} finally {
			await trackedStore.close();
			await cleanup();
		}
	});

	it("converges to completed when a reverse pending row appears during insert", async () => {
		const { db, cleanup } = setupStore();
		const racingStore = new D1CoordinatorStore(new RacingSqliteD1Database(db));
		try {
			await racingStore.createGroup("g1");
			const result = await racingStore.createReciprocalApproval({
				groupId: "g1",
				requestingDeviceId: "d1",
				requestedDeviceId: "d2",
			});
			expect(result).toEqual(
				expect.objectContaining({
					request_id: "race-existing",
					status: "completed",
					requesting_device_id: "d2",
					requested_device_id: "d1",
				}),
			);
			await racingStore.close();
		} finally {
			await cleanup();
		}
	});

	it("does not publish a completion when the D1 enrollment roster changes during insert", async () => {
		const { db, cleanup } = setupStore();
		const racingStore = new D1CoordinatorStore(new RacingCompletionD1Database(db));
		try {
			await racingStore.createGroup("g1");
			await racingStore.enrollDevice("g1", {
				deviceId: "device-a",
				fingerprint: "1".repeat(64),
				publicKey: "device-a-public-key",
			});
			const manifest = legacyTeamCompletion();

			await expect(racingStore.createLegacyTeamCompletion("g1", manifest)).rejects.toThrow(
				"completion_manifest_unavailable",
			);
			expect(await racingStore.getLegacyTeamCompletion("g1", manifest.candidate_ref)).toBeNull();
		} finally {
			await racingStore.close();
			await cleanup();
		}
	});

	it("dedupes mirrored pending rows before creating the pending-pair unique index", async () => {
		const { db, cleanup } = setupStore();
		const migrationPath = join(
			import.meta.dirname,
			"../../cloudflare-coordinator-worker/migrations/0003_harden_reciprocal_approval_pending_pairs.sql",
		);
		try {
			if (!existsSync(migrationPath)) {
				throw new Error(`missing migration fixture: ${migrationPath}`);
			}
			db.exec("DROP TABLE IF EXISTS coordinator_reciprocal_approvals");
			db.exec(`
				CREATE TABLE coordinator_reciprocal_approvals (
					request_id TEXT PRIMARY KEY,
					group_id TEXT NOT NULL,
					requesting_device_id TEXT NOT NULL,
					requested_device_id TEXT NOT NULL,
					status TEXT NOT NULL,
					created_at TEXT NOT NULL,
					resolved_at TEXT
				)
			`);
			db.prepare(
				`INSERT INTO coordinator_reciprocal_approvals(
					request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run("req-a", "g1", "d1", "d2", "pending", "2026-03-29T00:00:00Z", null);
			db.prepare(
				`INSERT INTO coordinator_reciprocal_approvals(
					request_id, group_id, requesting_device_id, requested_device_id, status, created_at, resolved_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run("req-b", "g1", "d2", "d1", "pending", "2026-03-29T00:00:01Z", null);

			db.exec(readFileSync(migrationPath, "utf8"));

			const migratedRows = db
				.prepare(
					`SELECT request_id, status, pending_pair_low_device_id, pending_pair_high_device_id, resolved_at
					 FROM coordinator_reciprocal_approvals ORDER BY request_id ASC`,
				)
				.all() as Array<Record<string, unknown>>;
			expect(migratedRows).toEqual([
				expect.objectContaining({
					request_id: "req-a",
					status: "completed",
					pending_pair_low_device_id: "d1",
					pending_pair_high_device_id: "d2",
					resolved_at: "2026-03-29T00:00:00Z",
				}),
				expect.objectContaining({
					request_id: "req-b",
					status: "completed",
					pending_pair_low_device_id: "d1",
					pending_pair_high_device_id: "d2",
					resolved_at: "2026-03-29T00:00:01Z",
				}),
			]);
			const indexInfo = db
				.prepare(`PRAGMA index_list('coordinator_reciprocal_approvals')`)
				.all() as Array<Record<string, unknown>>;
			expect(indexInfo).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: "idx_coordinator_reciprocal_pending_pair", unique: 1 }),
				]),
			);
		} finally {
			await cleanup();
		}
	});

	it("normalizes and validates bootstrap grant input consistently", async () => {
		const { store, cleanup } = setupStore();
		try {
			const grant = await store.createBootstrapGrant({
				groupId: " g1 ",
				seedDeviceId: " seed-1 ",
				workerDeviceId: " worker-1 ",
				expiresAt: " 2099-01-01T00:00:00Z ",
				createdBy: " admin ",
			});
			expect(grant).toEqual(
				expect.objectContaining({
					group_id: "g1",
					seed_device_id: "seed-1",
					worker_device_id: "worker-1",
					expires_at: "2099-01-01T00:00:00Z",
					created_by: "admin",
				}),
			);

			await expect(
				store.createBootstrapGrant({
					groupId: "   ",
					seedDeviceId: "seed-1",
					workerDeviceId: "worker-1",
					expiresAt: "2099-01-01T00:00:00Z",
				}),
			).rejects.toThrow("groupId, seedDeviceId, workerDeviceId, and expiresAt are required.");
		} finally {
			await cleanup();
		}
	});

	it("rolls back D1 membership changes when the audit batch fails", async () => {
		const { db, cleanup } = setupStore();
		const normalStore = new D1CoordinatorStore(new SqliteD1Database(db));
		const failingStore = new D1CoordinatorStore(new FailingAuditBatchD1Database(db));
		try {
			await normalStore.createGroup("group-a");
			await normalStore.enrollDevice("group-a", {
				deviceId: "device-a",
				fingerprint: "fp-a",
				publicKey: "pk-a",
			});
			await normalStore.createScope({
				scopeId: "scope-acme",
				label: "Acme Work",
				groupId: "group-a",
			});

			await expect(
				failingStore.grantScopeMembership({
					effectId: "d1:failed-audit:grant",
					scopeId: "scope-acme",
					deviceId: "device-a",
				}),
			).rejects.toThrow("audit insert failed");
			expect(await normalStore.listScopeMemberships("scope-acme", true)).toEqual([]);

			await normalStore.grantScopeMembership({
				effectId: "d1:failed-audit:baseline-grant",
				scopeId: "scope-acme",
				deviceId: "device-a",
			});
			await expect(
				failingStore.revokeScopeMembership({
					effectId: "d1:failed-audit:revoke",
					scopeId: "scope-acme",
					deviceId: "device-a",
				}),
			).rejects.toThrow("audit insert failed");
			expect(await normalStore.listScopeMemberships("scope-acme", true)).toEqual([
				expect.objectContaining({ device_id: "device-a", status: "active" }),
			]);
			expect(await normalStore.listScopeMembershipAuditEvents({ scopeId: "scope-acme" })).toEqual([
				expect.objectContaining({ action: "grant", device_id: "device-a" }),
			]);
		} finally {
			await failingStore.close();
			await normalStore.close();
			await cleanup();
		}
	});

	it("keeps its own record, and ends access once, when another revoke commits first", async () => {
		const { db, cleanup } = setupStore();
		const normalStore = new D1CoordinatorStore(new SqliteD1Database(db));
		const racingStore = new D1CoordinatorStore(new RacingRevokeBatchD1Database(db));
		try {
			await normalStore.createGroup("group-a");
			await normalStore.enrollDevice("group-a", {
				deviceId: "device-a",
				fingerprint: "fp-a",
				publicKey: "pk-a",
			});
			await normalStore.createScope({
				scopeId: "scope-acme",
				label: "Acme Work",
				groupId: "group-a",
			});
			await normalStore.grantScopeMembership({
				effectId: "d1:race:baseline-grant",
				scopeId: "scope-acme",
				deviceId: "device-a",
			});
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-05-02T00:00:00.000Z"));

			await expect(
				racingStore.revokeScopeMembership({
					effectId: "d1:race:revoke",
					scopeId: "scope-acme",
					deviceId: "device-a",
				}),
			).resolves.toBe(true);
			vi.useRealTimers();

			expect(await normalStore.listScopeMemberships("scope-acme", true)).toMatchObject([
				{ device_id: "device-a", status: "revoked", membership_epoch: 1 },
			]);
			expect(
				await normalStore.listScopeMembershipAuditEvents({ scopeId: "scope-acme" }),
			).toMatchObject([
				{ action: "grant", device_id: "device-a" },
				{ action: "revoke", effect_id: "d1:race:revoke", status: "revoked", membership_epoch: 1 },
			]);
		} finally {
			vi.useRealTimers();
			await racingStore.close();
			await normalStore.close();
			await cleanup();
		}
	});

	it("converges concurrent identical D1 effects to one receipt and one audit event", async () => {
		const { db, cleanup } = setupStore();
		const firstStore = new D1CoordinatorStore(new SqliteD1Database(db));
		const secondStore = new D1CoordinatorStore(new SqliteD1Database(db));
		try {
			await firstStore.createScope({ scopeId: "scope-effect-race", label: "Effect race" });
			const request = {
				effectId: "d1:effect-race:grant",
				scopeId: "scope-effect-race",
				deviceId: "device-a",
				membershipEpoch: 3,
			};

			const [first, second] = await Promise.all([
				firstStore.grantScopeMembership(request),
				secondStore.grantScopeMembership(request),
			]);

			expect(second).toEqual(first);
			expect(
				await firstStore.listScopeMembershipAuditEvents({ scopeId: "scope-effect-race" }),
			).toEqual([expect.objectContaining({ effect_id: request.effectId, membership_epoch: 3 })]);
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS count FROM coordinator_scope_membership_effect_receipts WHERE effect_id = ?",
					)
					.get(request.effectId),
			).toEqual({ count: 1 });
		} finally {
			await secondStore.close();
			await firstStore.close();
			await cleanup();
		}
	});

	it("removes presence, reciprocal approvals, and enrollment atomically", async () => {
		const { db, cleanup } = setupStore();
		const store = new D1CoordinatorStore(new SqliteD1Database(db));
		try {
			await store.createGroup("g1");
			await store.enrollDevice("g1", { deviceId: "d1", fingerprint: "fp1", publicKey: "pk1" });
			await store.enrollDevice("g1", { deviceId: "d2", fingerprint: "fp2", publicKey: "pk2" });
			await store.upsertPresence({
				groupId: "g1",
				deviceId: "d1",
				addresses: ["http://localhost:9000"],
				ttlS: 300,
			});
			await store.createReciprocalApproval({
				groupId: "g1",
				requestingDeviceId: "d1",
				requestedDeviceId: "d2",
			});

			expect(await store.removeDevice("g1", "d1")).toBe(true);

			expect(await store.getEnrollment("g1", "d1")).toBeNull();
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM presence_records WHERE group_id = ? AND device_id = ?",
					)
					.get("g1", "d1"),
			).toEqual({ n: 0 });
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM coordinator_reciprocal_approvals WHERE group_id = ? AND (requesting_device_id = ? OR requested_device_id = ?)",
					)
					.get("g1", "d1", "d1"),
			).toEqual({ n: 0 });
		} finally {
			await store.close();
			await cleanup();
		}
	});

	it("returns false when removing a non-existent device", async () => {
		const { db, cleanup } = setupStore();
		const store = new D1CoordinatorStore(new SqliteD1Database(db));
		try {
			await store.createGroup("g1");
			expect(await store.removeDevice("g1", "ghost")).toBe(false);
		} finally {
			await store.close();
			await cleanup();
		}
	});

	it("leaves no partial deletion when the device removal batch fails mid-way", async () => {
		const { db, cleanup } = setupStore();
		const normalStore = new D1CoordinatorStore(new SqliteD1Database(db));
		const failingStore = new D1CoordinatorStore(new FailingDeviceRemovalBatchD1Database(db));
		try {
			await normalStore.createGroup("g1");
			await normalStore.enrollDevice("g1", {
				deviceId: "d1",
				fingerprint: "fp1",
				publicKey: "pk1",
			});
			await normalStore.enrollDevice("g1", {
				deviceId: "d2",
				fingerprint: "fp2",
				publicKey: "pk2",
			});
			await normalStore.upsertPresence({
				groupId: "g1",
				deviceId: "d1",
				addresses: ["http://localhost:9000"],
				ttlS: 300,
			});
			await normalStore.createReciprocalApproval({
				groupId: "g1",
				requestingDeviceId: "d1",
				requestedDeviceId: "d2",
			});

			await expect(failingStore.removeDevice("g1", "d1")).rejects.toThrow(
				"device_removal_incomplete",
			);

			// All-or-nothing: the enrollment, presence, and reciprocal approval rows
			// must all survive the rolled-back batch.
			expect(await normalStore.getEnrollment("g1", "d1")).not.toBeNull();
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM presence_records WHERE group_id = ? AND device_id = ?",
					)
					.get("g1", "d1"),
			).toEqual({ n: 1 });
			expect(
				db
					.prepare(
						"SELECT COUNT(*) AS n FROM coordinator_reciprocal_approvals WHERE group_id = ? AND (requesting_device_id = ? OR requested_device_id = ?)",
					)
					.get("g1", "d1", "d1"),
			).toEqual({ n: 1 });
		} finally {
			await failingStore.close();
			await normalStore.close();
			await cleanup();
		}
	});

	it("stores a non-canonical invite expiry in canonical UTC form", async () => {
		const { store, cleanup } = setupStore();
		try {
			await store.createGroup("g1", "Team Alpha");
			const offsetInvite = await store.createInvite({
				groupId: "g1",
				policy: "auto_admit",
				expiresAt: "2099-07-01T00:00:00+00:00",
			});
			expect(offsetInvite.expires_at).toBe("2099-07-01T00:00:00.000Z");

			const dateOnlyInvite = await store.createInvite({
				groupId: "g1",
				policy: "auto_admit",
				expiresAt: "2099-07-01",
			});
			expect(dateOnlyInvite.expires_at).toBe("2099-07-01T00:00:00.000Z");
		} finally {
			await cleanup();
		}
	});

	it("rejects an unparseable invite expiry", async () => {
		const { store, cleanup } = setupStore();
		try {
			await store.createGroup("g1");
			await expect(
				store.createInvite({ groupId: "g1", policy: "auto_admit", expiresAt: "not-a-date" }),
			).rejects.toThrow("expiresAt must be a valid date.");
			await expect(
				store.createInvite({ groupId: "g1", policy: "auto_admit", expiresAt: "   " }),
			).rejects.toThrow("expiresAt must be a valid date.");
		} finally {
			await cleanup();
		}
	});

	it("excludes expired invites and includes unexpired ones by token", async () => {
		const { store, cleanup } = setupStore();
		try {
			await store.createGroup("g1");
			const liveInvite = await store.createInvite({
				groupId: "g1",
				policy: "auto_admit",
				// Future, supplied with a non-canonical offset to confirm the stored
				// canonical form compares correctly against nowISO().
				expiresAt: "2099-01-01T00:00:00+00:00",
			});
			expect(await store.getInviteByToken(liveInvite.token as string)).not.toBeNull();

			const expiredInvite = await store.createInvite({
				groupId: "g1",
				policy: "auto_admit",
				expiresAt: "2000-01-01T00:00:00+00:00",
			});
			expect(await store.getInviteByToken(expiredInvite.token as string)).toBeNull();
		} finally {
			await cleanup();
		}
	});
});

it.each([
	["returns the saved outcome when an identical revoke", 5],
	["reports a conflict when another revoke with the same effect ID", 6],
])("%s commits between its reads", async (_name, committedEpoch) => {
	const db = connectCoordinator(":memory:");
	const d1 = new SqliteD1Database(db);
	const store = new D1CoordinatorStore(d1);
	const request = { effectId: "revoke", scopeId: "scope-acme", deviceId: "device-a" };
	const revoke = { ...request, membershipEpoch: 5 };
	let raced = false;
	const racing = new D1CoordinatorStore({
		prepare: (sql) => {
			const statement = d1.prepare(sql);
			if (!sql.includes("FROM coordinator_scope_memberships")) return statement;
			const first = statement.first.bind(statement);
			statement.first = async <T>() => {
				if (!raced) {
					raced = true;
					await store.revokeScopeMembership({ ...revoke, membershipEpoch: committedEpoch });
				}
				return await first<T>();
			};
			return statement;
		},
		batch: d1.batch.bind(d1),
	});
	try {
		await store.createScope({ scopeId: "scope-acme", label: "Acme Work" });
		await store.grantScopeMembership({ ...request, effectId: "grant" });
		const outcome = racing.revokeScopeMembership(revoke);
		if (committedEpoch === revoke.membershipEpoch) expect(await outcome).toBe(true);
		else await expect(outcome).rejects.toThrow("scope_membership_effect_conflict");
		expect(raced).toBe(true);
		expect(await store.listScopeMembershipAuditEvents({ scopeId: "scope-acme" })).toHaveLength(2);
	} finally {
		await store.close();
		db.close();
	}
});
