import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { registerCoordinatorPresence } from "./coordinator-runtime.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { managedProjectScopeId } from "./managed-project-scope.js";
import { projectMoveAdminEffects, runProjectMoves } from "./project-move-admin.js";
import { restampLocalProjectMoves } from "./project-move-device.js";
import { refreshConfiguredScopeMembershipCache } from "./scope-membership-cache.js";
import { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot } from "./sync-bootstrap.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { getSyncResetState, loadMemorySnapshotPageForPeer } from "./sync-replication.js";

/*
 * A Project move that a 0.50.0 beta coordinator logged, carried through a real coordinator
 * app: the admin device recovers it from the signed move log, the teammate restamps its
 * memories, and a snapshot carries them to the admin device on the boundary.
 */

const group = "group";
const source = "older";
const url = "https://coordinator.example";
const secret = "test-admin";
const now = "2026-11-29T12:00:00.000Z";
const config = () =>
	readCoordinatorSyncConfig({
		sync_coordinator_url: url,
		sync_coordinator_group: group,
		sync_coordinator_admin_secret: secret,
		sync_boundary_migration: "on",
	});

async function device(root: string, name: string, coordinator: BetterSqliteCoordinatorStore) {
	const keysDir = join(root, `${name}-keys`);
	const dbPath = join(root, `${name}.sqlite`);
	let store = new MemoryStore(dbPath, { keysDir });
	const [id, fingerprint] = ensureDeviceIdentity(store.db, { keysDir });
	store.close();
	store = new MemoryStore(dbPath, { keysDir });
	await coordinator.enrollDevice(group, {
		deviceId: id,
		publicKey: loadPublicKey(keysDir) ?? "",
		fingerprint,
	});
	await coordinator.grantScopeMembership({
		scopeId: source,
		deviceId: id,
		membershipEpoch: 1,
		effectId: name,
	});
	await registerCoordinatorPresence(store, config(), { keysDir });
	const refresh = () =>
		refreshConfiguredScopeMembershipCache(store.db, config(), { keysDir, dbPath: store.dbPath });
	return { store, id, keysDir, refresh };
}

function bind(store: MemoryStore, id: string, name: string) {
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, status, created_at, updated_at)
		VALUES (?, ?, 'active', ?, ?)`)
		.run(name, name, now, now);
	store.db
		.prepare(`INSERT INTO identity_devices(device_id, identity_id, display_name, status,
		provenance, revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`)
		.run(id, name, name, id, now, now);
}

function write(store: MemoryStore, deviceId: string, project: string, key: string) {
	store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?)`)
		.run(project, project, source, now, now);
	const session = store.db
		.prepare("INSERT INTO sessions(project, git_remote, started_at) VALUES ('api', ?, ?)")
		.run(project, now);
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at, updated_at,
		rev, scope_id, import_key, origin_device_id, visibility)
		VALUES (?, 'discovery', 'Fixture', 'Body', 1, ?, ?, 1, ?, ?, ?, 'shared')`)
		.run(session.lastInsertRowid, now, now, source, key, deviceId);
}

function transfer(
	from: Awaited<ReturnType<typeof device>>,
	to: Awaited<ReturnType<typeof device>>,
	scopeId: string,
) {
	const state = getSyncResetState(from.store.db, scopeId);
	const page = loadMemorySnapshotPageForPeer(from.store.db, {
		peerDeviceId: to.id,
		scopeId,
		generation: state.generation,
		snapshotId: state.snapshot_id,
		baselineCursor: state.baseline_cursor,
	});
	applyBootstrapSnapshot(to.store.db, from.id, page.items, {
		...state,
		reset_required: true,
		reason: "generation_mismatch",
		scope_id: scopeId,
	});
}

/**
 * What a beta coordinator's move wrote in one transaction: the boundary scope, the granted
 * members of the older scope, and the log row. The coordinator no longer writes these itself.
 */
function logMove(
	coordinator: BetterSqliteCoordinatorStore,
	project: string,
	committedBy: string,
	granted: string[],
	excluded: string[] = [],
) {
	const boundary = managedProjectScopeId(group, project);
	coordinator.db
		.prepare(`INSERT INTO coordinator_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'managed_project', 'coordinator', ?, ?, 1, 'active', ?, ?)`)
		.run(boundary, boundary, url, group, now, now);
	const grant =
		coordinator.db.prepare(`INSERT INTO coordinator_scope_memberships(scope_id, device_id,
		role, status, membership_epoch, coordinator_id, group_id, updated_at)
		VALUES (?, ?, 'member', 'active', 1, ?, ?, ?)`);
	for (const deviceId of granted) grant.run(boundary, deviceId, url, group, now);
	coordinator.db
		.prepare(`INSERT INTO coordinator_project_moves(boundary_scope_id, group_id, source_scope_id,
		committed_by_device_id, granted_devices_json, excluded_devices_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`)
		.run(
			boundary,
			group,
			source,
			committedBy,
			JSON.stringify(granted.toSorted().map((device_id) => ({ device_id, role: "member" }))),
			JSON.stringify(excluded.toSorted()),
			now,
		);
	return boundary;
}

/** The admin device asked for the move and lost the reply after the coordinator logged it. */
async function moveFromTeammate(
	coordinator: BetterSqliteCoordinatorStore,
	admin: Awaited<ReturnType<typeof device>>,
	author: Awaited<ReturnType<typeof device>>,
	project: string,
	key: string,
) {
	write(author.store, author.id, project, key);
	await author.refresh();
	expect(await coordinator.listProjectInventory(group)).toEqual([
		expect.objectContaining({ address: project, device_id: author.id, source_scope_id: source }),
	]);
	await admin.refresh();
	const boundary = managedProjectScopeId(group, project);
	admin.store.db
		.prepare(`INSERT INTO project_boundary_migrations(boundary_scope_id, source_scope_id, state,
		generation, admin_intent_json, created_at, updated_at) VALUES (?, ?, 'requested', 1, ?, ?, ?)`)
		.run(boundary, source, JSON.stringify(project), now, now);
	logMove(coordinator, project, admin.id, [admin.id, author.id]);
	const intent = () =>
		admin.store.db
			.prepare(`SELECT source_scope_id, state, admin_intent_json
				FROM project_boundary_migrations WHERE boundary_scope_id = ?`)
			.get(boundary);
	expect(await coordinator.listProjectInventory(group)).toEqual([]);
	// The admin device reads the move log through the signed GET, with its own key.
	vi.stubEnv("CODEMEM_KEYS_DIR", admin.keysDir);
	await runProjectMoves(admin.store.db, config(), admin.id, projectMoveAdminEffects(config()));
	expect(intent()).toMatchObject({ state: "committed", admin_intent_json: null });
	await author.refresh();
	await admin.refresh();
	await restampLocalProjectMoves(author.store);
	transfer(author, admin, boundary);
	for (const { store, name } of [
		{ store: author.store, name: "author" },
		{ store: admin.store, name: "admin" },
	])
		expect(
			store.db.prepare("SELECT scope_id FROM memory_items WHERE import_key = ?").pluck().all(key),
			name,
		).toEqual([boundary]);
}

it.each(["teammate-only and newly opened Projects", "a reporter excluded from a move"])(
	"%s",
	async (scenario) => {
		const root = mkdtempSync(join(tmpdir(), "project-inventory-"));
		const coordinator = new BetterSqliteCoordinatorStore(join(root, "coordinator.sqlite"));
		const app = createBetterSqliteCoordinatorApp({
			dbPath: coordinator.path,
			runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
		});
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((url, init) => app.request(new Request(url, init)));
		const stores: MemoryStore[] = [];
		vi.stubEnv("CODEMEM_SYNC_BOUNDARY_MIGRATION", "on");
		try {
			await coordinator.createGroup(group);
			await coordinator.createScope({
				scopeId: source,
				groupId: group,
				kind: "org",
				label: "Older setup",
				authorityType: "coordinator",
				coordinatorId: url,
				membershipEpoch: 1,
			});
			const admin = await device(root, "Admin", coordinator);
			stores.push(admin.store);
			const author = await device(root, "Teammate", coordinator);
			stores.push(author.store);
			bind(admin.store, admin.id, "admin");
			bind(admin.store, author.id, "teammate");
			if (scenario === "a reporter excluded from a move") {
				await checkExcludedReporter(coordinator, admin, author);
				return;
			}
			await moveFromTeammate(
				coordinator,
				admin,
				author,
				"https://git.example/one/api.git",
				"first",
			);
			await moveFromTeammate(
				coordinator,
				admin,
				author,
				"https://git.example/two/api.git",
				"second",
			);
		} finally {
			fetch.mockRestore();
			vi.unstubAllEnvs();
			for (const store of stores) store.close();
			await coordinator.close();
			rmSync(root, { recursive: true, force: true });
		}
	},
);

async function checkExcludedReporter(
	coordinator: BetterSqliteCoordinatorStore,
	admin: Awaited<ReturnType<typeof device>>,
	author: Awaited<ReturnType<typeof device>>,
) {
	const project = "https://git.example/org/api.git";
	write(author.store, author.id, project, "excluded");
	await author.refresh();
	expect(await coordinator.listProjectInventory(group)).toHaveLength(1);
	logMove(coordinator, project, admin.id, [admin.id], [author.id]);
	expect.soft(await coordinator.listProjectInventory(group)).toEqual([]);
	await author.refresh();
	expect(
		author.store.db.prepare("SELECT count(*) FROM project_boundary_migrations").pluck().get(),
	).toBe(0);
	expect(
		coordinator.db
			.prepare("SELECT projects_json FROM coordinator_project_inventory WHERE device_id = ?")
			.pluck()
			.get(author.id),
	).toBe("[]");
}
