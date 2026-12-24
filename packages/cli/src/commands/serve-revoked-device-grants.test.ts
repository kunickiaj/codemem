import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BetterSqliteCoordinatorStore,
	commitRecipientPolicyEdges,
	connect,
	coordinatorRevokeScopeMembershipAction,
	MemoryStore,
	previewRecipientPolicyEdges,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "../../../core/src/coordinator-api.js";
import {
	type DeviceKey,
	deviceKey,
	NOW,
	signedHeaders,
} from "../../../core/src/coordinator-device-headless-link-test-fixtures.js";
import { ed25519KeyId } from "../../../core/src/coordinator-ed25519-key-id.js";
import { verifySignature } from "../../../core/src/sync-auth.js";
import {
	advancePendingProjectSharesOperation,
	reconcileRecipientPolicyProjectsOperation,
} from "../../../viewer-server/src/application/coordinator-maintenance.js";
import { deviceRenameRoutes } from "../../../viewer-server/src/routes/device-rename.js";
import {
	advanceProjectShareOperation,
	convertLegacyPairingAssignmentsOperation,
	createRecipientPolicyReconcilerEffects,
	reconcileConfiguredCoordinatorEnrollment,
} from "../../../viewer-server/src/routes/sync.js";
import { runServeCoordinatorMaintenance } from "./serve.js";

const AT = new Date(NOW).toISOString();
const ORIGIN = "https://coordinator.example.test";
const SECRET = "synthetic-admin";
const GROUP = "group-a";
const SPACE = "space-a";
const PROJECT = "https://git.example.test/fixture/project-a.git";

type Role = "owner" | "revoked" | "member" | "newcomer";
type DeviceIds = Record<Role, string>;
interface Person {
	role: Role;
	identity: string;
	key: DeviceKey;
}

/** The steps the Viewer's maintenance timer runs, with the same effects. */
const maintenance: Parameters<typeof runServeCoordinatorMaintenance>[1] = {
	advancePendingProjectShares: (store, options) =>
		advancePendingProjectSharesOperation(store, {
			...options,
			advanceOperation: advanceProjectShareOperation,
		}),
	reconcileConfiguredCoordinatorEnrollment,
	convertLegacyPairingAssignments: convertLegacyPairingAssignmentsOperation,
	reconcileRecipientPolicyProjects: (store, options) =>
		reconcileRecipientPolicyProjectsOperation(store, {
			...options,
			effects: createRecipientPolicyReconcilerEffects(store),
		}),
};

let directory: string;
let duringRefusal: () => void;
/** How many of the coordinator's next device listings fail. */
let failedDeviceListings: number;
const cleanups: (() => unknown)[] = [];

/** Saves the coordinator settings that every maintenance run reads. */
function writeCoordinatorConfig(changes: Record<string, unknown> = {}): void {
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			actor_id: "identity-owner",
			sync_enabled: true,
			sync_coordinator_url: ORIGIN,
			sync_coordinator_groups: [GROUP],
			sync_coordinator_admin_secret: SECRET,
			...changes,
		}),
	);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	directory = mkdtempSync(join(tmpdir(), "codemem-revoked-grants-"));
	const keysDir = join(directory, "keys");
	mkdirSync(keysDir);
	duringRefusal = () => undefined;
	failedDeviceListings = 0;
	writeCoordinatorConfig();
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});

/** A file-backed coordinator behind its real HTTP app, with every device enrolled and present. */
async function startCoordinator(people: Person[]) {
	const path = join(directory, "coordinator.sqlite");
	const open = () => new BetterSqliteCoordinatorStore(path);
	const app = createCoordinatorApp({
		storeFactory: open,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
		const request = new Request(...args);
		const url = new URL(request.url);
		if (url.origin !== ORIGIN) throw new Error("peer_unreachable");
		if (request.method === "GET" && url.pathname === "/v1/admin/devices" && failedDeviceListings) {
			failedDeviceListings -= 1;
			return Response.json({ error: "unavailable" }, { status: 503 });
		}
		const response = await app.request(request);
		if (response.status === 409) duringRefusal();
		return response;
	});
	const coordinator = open();
	cleanups.push(() => coordinator.close());
	await coordinator.createGroup(GROUP);
	for (const { identity, key } of people) {
		await coordinator.enrollDevice(GROUP, { ...key, identityId: identity });
		coordinator.db
			.prepare(
				`INSERT INTO coordinator_device_ownership_bindings
				 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
				 VALUES (?, ?, ?, 'coordinator-a', ?, 'owner_enrollment', ?, ?)`,
			)
			.run(
				key.deviceId,
				await ed25519KeyId(key.publicKey),
				identity,
				`binding-${key.deviceId}`,
				`source-${key.deviceId}`,
				AT,
			);
		const body = JSON.stringify({
			group_id: GROUP,
			addresses: ["http://127.0.0.1:9"],
			ttl_s: 3600,
			capabilities: { sync_capability: "scoped", sync_features: ["reassign_scope"] },
		});
		const headers = signedHeaders(key, "POST", "/v1/presence", body);
		const presence = await app.request(`${ORIGIN}/v1/presence`, { method: "POST", headers, body });
		expect(presence.status).toBe(200);
	}
	await coordinator.createScope({
		scopeId: SPACE,
		label: "Project A",
		kind: "managed_project",
		authorityType: "coordinator",
		coordinatorId: ORIGIN,
		groupId: GROUP,
		membershipEpoch: 1,
	});
	return coordinator;
}

/** The owner's own store, which knows every person and maps the Project to its Space. */
function openOwnerStore(people: Person[], owner: DeviceKey): MemoryStore {
	const keysDir = join(directory, "keys");
	const privateKey = owner.privateKey.export({ type: "pkcs8", format: "pem" });
	writeFileSync(join(keysDir, "device.key"), privateKey, { mode: 0o600 });
	writeFileSync(join(keysDir, "device.key.pub"), owner.publicKey, { mode: 0o600 });
	const path = join(directory, "owner.sqlite");
	const db = connect(path);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(owner.deviceId, owner.publicKey, owner.fingerprint, AT);
	for (const { role, identity, key } of people) {
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, ?, ?, 'active', ?, ?)`,
		).run(identity, role, role === "owner" ? 1 : 0, AT, AT);
		db.prepare(
			`INSERT INTO identity_devices(
			 device_id, identity_id, display_name, status, provenance, revision, migration_state,
			 idempotency_key, created_at, updated_at
			 ) VALUES (?, ?, ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
		).run(key.deviceId, identity, role, `device-${role}`, AT, AT);
	}
	db.prepare(
		`INSERT INTO replication_scopes(
		 scope_id, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
		 status, created_at, updated_at
		 ) VALUES (?, 'Project A', 'managed_project', 'coordinator', ?, ?, 1, 'active', ?, ?)`,
	).run(SPACE, ORIGIN, GROUP, AT, AT);
	db.prepare(
		`INSERT INTO project_scope_mappings(
		 workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at
		 ) VALUES (?, ?, ?, 1000, 'test', ?, ?)`,
	).run(PROJECT, PROJECT, SPACE, AT, AT);
	db.close();
	const store = new MemoryStore(path, { keysDir });
	cleanups.push(() => store.close());
	return store;
}

async function setup(deviceIds: DeviceIds) {
	const person = (role: Role): Person => ({
		role,
		identity: `identity-${role}`,
		key: deviceKey(deviceIds[role]),
	});
	const owner = person("owner");
	const people = [owner, person("revoked"), person("member"), person("newcomer")];
	const coordinator = await startCoordinator(people);
	const store = openOwnerStore(people, owner.key);
	const roleOf = new Map(people.map(({ role, key }) => [key.deviceId, role]));
	return {
		approve(role: Role) {
			const at = new Date().toISOString();
			store.db
				.prepare(
					`INSERT INTO project_recipients(
					 canonical_project_identity, recipient_kind, recipient_id, status, provenance,
					 policy_revision, migration_state, idempotency_key, created_at, updated_at
					 ) VALUES (?, 'identity', ?, 'active', 'test', '1', 'native', ?, ?, ?)`,
				)
				.run(PROJECT, `identity-${role}`, `recipient-${role}`, at, at);
		},
		withdraw(role: Role) {
			store.db
				.prepare("UPDATE project_recipients SET status = 'revoked' WHERE recipient_id = ?")
				.run(`identity-${role}`);
		},
		/** The owner's reviewed change: takes one person off and adds one who hasn't joined yet. */
		replaceWithPendingPerson(role: Role) {
			const at = new Date().toISOString();
			store.db
				.prepare(
					`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
					 VALUES ('identity-pending', 'Pending', 0, 'pending', ?, ?)`,
				)
				.run(at, at);
			const change = (action: "add" | "remove", identityId: string) => ({
				canonicalProjectIdentity: PROJECT,
				recipient: { recipientKind: "identity", identityId },
				action,
			});
			const request = {
				version: 1,
				changes: [change("remove", `identity-${role}`), change("add", "identity-pending")],
			};
			const { reviewedPolicyDigest } = previewRecipientPolicyEdges(store.db, request);
			const committed = commitRecipientPolicyEdges(store.db, { ...request, reviewedPolicyDigest });
			expect(committed.status).toBe("applied");
		},
		/**
		 * Moves a person's device to someone else at the coordinator, as a finished rebind leaves it.
		 * A rebind writes a device's first ownership record, and this one was enrolled with a record.
		 */
		rebindAtCoordinator(role: Role, target: Role) {
			coordinator.db.exec("DROP TRIGGER coordinator_device_ownership_immutable_update");
			for (const table of ["enrolled_devices", "coordinator_device_ownership_bindings"]) {
				const moved = coordinator.db
					.prepare(`UPDATE ${table} SET identity_id = ? WHERE device_id = ?`)
					.run(`identity-${target}`, deviceIds[role]);
				expect(moved.changes).toBe(1);
			}
		},
		/** Drops the seeded binding, so the next enrollment check binds the device itself. */
		unbind(role: Role) {
			const dropped = store.db
				.prepare("DELETE FROM identity_devices WHERE device_id = ?")
				.run(deviceIds[role]);
			expect(dropped.changes).toBe(1);
		},
		async renameInDevices(role: Role, name: string) {
			const path = `/api/sync/recipient-policy/v1/devices/${deviceIds[role]}/rename`;
			const response = await deviceRenameRoutes(() => store).request(path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ display_name: name }),
			});
			expect(response.status).toBe(200);
		},
		async renameAtCoordinator(role: Role, name: string) {
			expect(await coordinator.renameDevice(GROUP, deviceIds[role], name)).toBe(true);
		},
		nameOf(role: Role) {
			return store.db
				.prepare("SELECT display_name FROM identity_devices WHERE device_id = ?")
				.pluck()
				.get(deviceIds[role]);
		},
		/** Who this device's own records say has the person's device. */
		holderOf(role: Role) {
			return store.db
				.prepare("SELECT identity_id FROM identity_devices WHERE device_id = ?")
				.pluck()
				.get(deviceIds[role]);
		},
		/** One timer run, late enough that the retry delay after the last one has passed. */
		async runTimer(signal?: AbortSignal) {
			vi.setSystemTime(Date.now() + 120_000);
			await runServeCoordinatorMaintenance(store, maintenance, { signal });
		},
		async access() {
			const rows = await coordinator.listScopeMemberships(SPACE, true);
			return Object.fromEntries(
				rows.map((row) => [roleOf.get(row.device_id), `${row.status}@${row.membership_epoch}`]),
			);
		},
		/** Who the owner's local cache lets it send this Space to. */
		sendsTo() {
			const rows = store.db
				.prepare("SELECT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active'")
				.pluck()
				.all(SPACE) as string[];
			return rows.map((deviceId) => roleOf.get(deviceId)).toSorted();
		},
		denied() {
			const rows = store.db
				.prepare("SELECT device_id FROM recipient_policy_deny_overlays")
				.pluck()
				.all() as string[];
			return rows.map((deviceId) => roleOf.get(deviceId));
		},
		project() {
			return store.db
				.prepare("SELECT authority_state, safe_error_code FROM recipient_policy_authority_states")
				.get();
		},
	};
}

const REFUSED = {
	authority_state: "rolled_back",
	safe_error_code: "recipient_policy_grant_revoked",
};

const REVOKED_FIRST: DeviceIds = {
	owner: "device-0",
	revoked: "device-1",
	member: "device-2",
	newcomer: "device-3",
};
const REVOKED_LAST: DeviceIds = {
	owner: "device-0",
	member: "device-1",
	newcomer: "device-2",
	revoked: "device-3",
};

/** Three devices share an active Project, an administrator revokes one, and a fourth is approved. */
async function setupRefusal(deviceIds: DeviceIds) {
	const f = await setup(deviceIds);
	for (const role of ["owner", "revoked", "member"] as const) f.approve(role);
	for (let run = 0; run < 3; run += 1) await f.runTimer();
	expect(f.project()).toEqual({ authority_state: "active", safe_error_code: null });
	await coordinatorRevokeScopeMembershipAction({
		effectId: "admin-withdrawal",
		groupId: GROUP,
		scopeId: SPACE,
		deviceId: deviceIds.revoked,
		remoteUrl: ORIGIN,
		adminSecret: SECRET,
	});
	f.approve("newcomer");
	return f;
}

it.each<[string, DeviceIds]>([
	["before", REVOKED_FIRST],
	["after", REVOKED_LAST],
])("grants a new device when a revoked device sorts %s it", async (_order, deviceIds) => {
	const f = await setupRefusal(deviceIds);

	// Act and assert: the first run grants the new device, and retries change nothing.
	for (let run = 0; run < 3; run += 1) {
		await f.runTimer();
		expect(await f.access()).toEqual({
			owner: "active@1",
			member: "active@1",
			newcomer: "active@1",
			revoked: "revoked@2",
		});
		expect(f.sendsTo()).toEqual(["member", "newcomer", "owner"]);
		expect(f.project()).toEqual(REFUSED);
	}

	// Act and assert: withdrawing the new device still works while the other one is refused.
	f.withdraw("newcomer");
	await f.runTimer();
	expect(await f.access()).toMatchObject({ newcomer: "revoked@2", revoked: "revoked@2" });
	expect(f.sendsTo()).toEqual(["member", "owner"]);
	expect(f.project()).toEqual(REFUSED);

	// Act and assert: the Project becomes active again only after the revoked device is withdrawn.
	f.withdraw("revoked");
	for (let run = 0; run < 3; run += 1) await f.runTimer();
	expect(await f.access()).toMatchObject({ owner: "active@1", member: "active@1" });
	expect(f.project()).toEqual({ authority_state: "active", safe_error_code: null });
});

it.each<["newcomer" | "member"]>([["newcomer"], ["member"]])(
	"stops sending to the %s when it is withdrawn during the last refusal",
	async (withdrawn) => {
		// Arrange
		const f = await setupRefusal(REVOKED_LAST);
		duringRefusal = () => f.withdraw(withdrawn);

		// Act
		await f.runTimer();

		// Assert: the coordinator still lists the device, but the owner no longer sends to it.
		expect(await f.access()).toMatchObject({ [withdrawn]: "active@1" });
		expect(f.denied()).toEqual([withdrawn]);
		expect(f.sendsTo()).not.toContain("newcomer");
		expect(f.project()).toEqual(REFUSED);

		// Act and assert: the next run revokes that device and catches up on the other one.
		await f.runTimer();
		const kept = withdrawn === "newcomer" ? "member" : "newcomer";
		expect(await f.access()).toMatchObject({ [withdrawn]: "revoked@2", [kept]: "active@1" });
		expect(f.sendsTo()).toEqual([kept, "owner"].toSorted());
		expect(f.project()).toEqual(REFUSED);
	},
);

it.each<[string, Record<string, unknown>]>([
	["the admin secret is removed", { sync_coordinator_admin_secret: "" }],
	["the groups change", { sync_coordinator_groups: ["group-b", GROUP] }],
])("grants nothing more when %s during a refusal", async (_name, changes) => {
	// Arrange
	const f = await setupRefusal(REVOKED_FIRST);
	duringRefusal = () => writeCoordinatorConfig(changes);

	// Act
	await f.runTimer();

	// Assert
	expect((await f.access()).newcomer).toBeUndefined();
	expect(f.project()).toEqual({
		authority_state: "rolled_back",
		safe_error_code: "recipient_policy_effect_failed",
	});

	// Act and assert: the grant goes out once the original settings are back.
	duringRefusal = () => undefined;
	writeCoordinatorConfig();
	await f.runTimer();
	expect(await f.access()).toMatchObject({ newcomer: "active@1" });
	expect(f.project()).toEqual(REFUSED);
});

it("grants nothing more when the Viewer starts shutting down during a refusal", async () => {
	// Arrange: the store stays open, as it does while the Viewer closes its listeners.
	const f = await setupRefusal(REVOKED_FIRST);
	const shutdown = new AbortController();
	duringRefusal = () => shutdown.abort();

	// Act
	await f.runTimer(shutdown.signal);

	// Assert
	expect((await f.access()).newcomer).toBeUndefined();
	expect(f.project()).toEqual(REFUSED);

	// Act and assert: the next start grants the device.
	await f.runTimer(new AbortController().signal);
	expect(await f.access()).toMatchObject({ newcomer: "active@1" });
});

const BLOCKED = {
	authority_state: "rolled_back",
	safe_error_code: "recipient_policy_desired_state_invalid",
};

/** Everyone but `revoked` has the Project, until the owner removes `member` and adds a pending person. */
async function setupRemovalWhileBlocked() {
	const f = await setup(REVOKED_FIRST);
	f.unbind("member");
	for (const role of ["owner", "member", "newcomer"] as const) f.approve(role);
	for (let run = 0; run < 3; run += 1) await f.runTimer();
	expect(f.project()).toEqual({ authority_state: "active", safe_error_code: null });
	f.replaceWithPendingPerson("member");
	return f;
}

it("revokes a removed person's device while a pending person blocks the Project", async () => {
	// Arrange
	const f = await setupRemovalWhileBlocked();

	// Act and assert: the first run revokes only that device, and later runs keep the blocker.
	for (let run = 0; run < 3; run += 1) {
		await f.runTimer();
		expect(await f.access()).toEqual({
			owner: "active@1",
			newcomer: "active@1",
			member: "revoked@2",
		});
		expect(f.sendsTo()).toEqual(["newcomer", "owner"]);
		expect(f.project()).toEqual(BLOCKED);
	}
});

it.each([
	["in Devices", "renameInDevices"],
	["at the coordinator", "renameAtCoordinator"],
] as const)(
	"revokes a removed person's device that was renamed %s after the removal",
	async (_name, rename) => {
		const f = await setupRemovalWhileBlocked();
		vi.setSystemTime(Date.now() + 1_000);
		await f[rename]("member", "Travel laptop");

		await f.runTimer();

		expect(f.nameOf("member")).toBe("Travel laptop");
		expect(await f.access()).toEqual({
			owner: "active@1",
			newcomer: "active@1",
			member: "revoked@2",
		});
		expect(f.project()).toEqual(BLOCKED);
	},
);

const EVERYONE = { owner: "active@1", newcomer: "active@1", member: "active@1" };

it("keeps a removed person's former device that the coordinator already moved", async () => {
	// Arrange: the device now belongs to an approved person, but this device hasn't learned that.
	const f = await setupRemovalWhileBlocked();
	f.rebindAtCoordinator("member", "newcomer");

	// Act and assert: the enrollment check fails, and the policies still run after it.
	failedDeviceListings = 1;
	await expect(f.runTimer()).rejects.toThrow("coordinator enrollment maintenance failed");
	expect(failedDeviceListings).toBe(0);
	expect(f.holderOf("member")).toBe("identity-member");
	expect(await f.access()).toEqual(EVERYONE);
	expect(f.denied()).toEqual([]);
	expect(f.project()).toEqual(BLOCKED);

	// Act and assert: the next check succeeds and moves the device here too.
	await f.runTimer();
	expect(f.holderOf("member")).toBe("identity-newcomer");
	expect(await f.access()).toEqual(EVERYONE);
	expect(f.sendsTo()).toEqual(["member", "newcomer", "owner"]);
	expect(f.project()).toEqual(BLOCKED);
});

it("waits to revoke a removed person's device until the coordinator lists devices again", async () => {
	const f = await setupRemovalWhileBlocked();

	// Act and assert: both the enrollment check and the policies fail to read the listing.
	failedDeviceListings = 2;
	await expect(f.runTimer()).rejects.toThrow("coordinator enrollment maintenance failed");
	expect(failedDeviceListings).toBe(0);
	expect(await f.access()).toEqual(EVERYONE);
	expect(f.denied()).toEqual([]);
	expect(f.project()).toEqual(BLOCKED);

	// Act and assert
	await f.runTimer();
	expect(await f.access()).toEqual({ ...EVERYONE, member: "revoked@2" });
	expect(f.project()).toEqual(BLOCKED);
});
