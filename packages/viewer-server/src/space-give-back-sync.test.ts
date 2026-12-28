import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@codemem/core";
import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeGroup } from "../../core/src/coordinator-group-access-gate-test-harness.js";
import { createSyncApp } from "./index.js";

vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const GROUP = "group-a";
const SPACE = "space-a";
const TEAM = "team-a";
const target = { groupId: GROUP, scopeId: SPACE };
let directory = "";
let minute = 0;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "give-back-"));
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const nextTime = () => new Date(Date.UTC(2026, 0, 2, 0, minute++)).toISOString();

async function listen(fetch: (request: Request) => Response | Promise<Response>) {
	return new Promise<string>((resolve) => {
		const server = serve({ fetch, hostname: "127.0.0.1", port: 0 }, (info) =>
			resolve(`http://127.0.0.1:${info.port}`),
		);
		cleanups.push(() => new Promise((done) => server.close(done)));
	});
}

async function device(name: string) {
	const keysDir = join(directory, `${name}-keys`);
	const dbPath = join(directory, `${name}.sqlite`);
	const raw = new Database(dbPath);
	core.initTestSchema(raw);
	const [deviceId, fingerprint] = core.ensureDeviceIdentity(raw, { keysDir, dbPath });
	raw.close();
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	const store = new core.MemoryStore(dbPath);
	cleanups.push(() => store.close());
	const app = createSyncApp({ storeFactory: () => store });
	const url = await listen((request) => {
		// All devices run in this process, so the server's keys are set for each request.
		vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
		return app.fetch(request);
	});
	const publicKey = core.loadPublicKey(keysDir) ?? "";
	const session = core.insertTestSession(store.db);
	return {
		name,
		store,
		db: store.db,
		keysDir,
		dbPath,
		deviceId,
		fingerprint,
		publicKey,
		url,
		session,
	};
}
type Device = Awaited<ReturnType<typeof device>>;

function write(from: Device, title: string) {
	const at = nextTime();
	const { lastInsertRowid } = from.db
		.prepare(
			`INSERT INTO memory_items (session_id, kind, title, body_text, confidence, tags_text, active,
			  created_at, updated_at, metadata_json, actor_id, actor_display_name, visibility,
			  workspace_id, workspace_kind, origin_device_id, origin_source, trust_state, rev, import_key,
			  scope_id)
			 VALUES (?, 'discovery', ?, 'body', 0.5, '', 1, ?, ?, ?, ?, 'Person', 'shared',
			  'shared:default', 'shared', ?, 'test', 'trusted', 1, ?, ?)`,
		)
		.run(
			from.session,
			title,
			at,
			at,
			JSON.stringify({ clock_device_id: from.deviceId }),
			`local:${from.deviceId}`,
			from.deviceId,
			`${from.deviceId}-${title}`,
			SPACE,
		);
	const memoryId = Number(lastInsertRowid);
	core.recordReplicationOp(from.db, { memoryId, opType: "upsert", deviceId: from.deviceId });
	return memoryId;
}

function forget(from: Device, memoryId: number) {
	const at = nextTime();
	from.db
		.prepare(
			"UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ?",
		)
		.run(at, at, memoryId);
	core.recordReplicationOp(from.db, { memoryId, opType: "delete", deviceId: from.deviceId });
}

/** The titles that the device shows its user. */
function shown({ store, keysDir }: Device) {
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	return store
		.recent(50)
		.map(({ title }) => title)
		.sort();
}

async function sync(from: Device, to: Device) {
	const options = { keysDir: from.keysDir, scanner: from.store.scanner };
	return (await core.syncOnce(from.db, to.deviceId, [to.url], options)).ok;
}

const sees = (from: Device, who: Device) =>
	core.getCachedScopeAuthorization(from.db, { deviceId: who.deviceId, scopeId: SPACE }).state;

/**
 * An adopted group. `p` has the Space by an entry of its own, and `x` through the Team. `y` belongs
 * to a person who isn't in the Team yet.
 */
async function group() {
	const dbPath = join(directory, "coordinator.sqlite");
	const coordinator = new core.BetterSqliteCoordinatorStore(dbPath);
	cleanups.push(() => coordinator.close());
	const runtime = { adminSecret: () => "fixture", now: () => new Date().toISOString() };
	const app = core.createBetterSqliteCoordinatorApp({ dbPath, runtime });
	const remoteUrl = await listen((request) => app.fetch(request));
	const [p, x, y] = [await device("p"), await device("x"), await device("y")];
	await coordinator.createGroup(GROUP);
	for (const item of [p, x, y]) await coordinator.enrollDevice(GROUP, item);
	await coordinator.createScope({ ...target, label: "Space", coordinatorId: "coordinator" });
	for (const { name, deviceId } of [p, x])
		await coordinator.grantScopeMembership({ effectId: `grant-${name}`, ...target, deviceId });
	const run = async (sql: string, ...values: unknown[]) => coordinator.db.prepare(sql).run(values);
	for (const { name, deviceId } of [x, y]) {
		const person = `person-${name}`;
		await run("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?", person, deviceId);
		await run(
			`INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
			  coordinator_id, binding_id, provenance, source_ref, bound_at)
			 SELECT device_id, key_id, identity_id, 'coordinator', ?, 'owner_enrollment', 's', 'then'
			 FROM enrolled_devices WHERE device_id = ?`,
			`record-${name}`,
			deviceId,
		);
	}
	await closeGroup(run, GROUP, "adopted");
	await run("INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)", SPACE, GROUP);
	await run(
		"INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')",
		TEAM,
		GROUP,
	);
	const addEntry = "INSERT INTO coordinator_space_audience_entries VALUES (?, ?, ?, ?, NULL)";
	await run(addEntry, SPACE, "team", TEAM, null);
	await run(addEntry, SPACE, "device", p.deviceId, p.fingerprint);
	for (const [from, to] of [
		[p, x],
		[x, p],
	] as const)
		from.db
			.prepare(
				`INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, public_key, created_at)
				 VALUES (?, ?, ?, 'then')`,
			)
			.run(to.deviceId, to.fingerprint, to.publicKey);

	const signedBy = { deviceId: p.deviceId, publicKey: p.publicKey };
	const { teamRosters, spaceAudiences } = coordinator;
	let revision = 0;
	return {
		p,
		x,
		y,
		async refresh({ db, keysDir, dbPath: path }: Device) {
			const options = { groupIds: [GROUP], remoteUrl, keysDir, dbPath: path };
			return (await core.refreshScopeMembershipCache(db, options)).groups[0]?.status;
		},
		/** Stores the Team with these people, and what it says about `x`. */
		async decide(decision: "included" | "excluded", ...people: Device[]) {
			const contents = {
				deviceMode: "person_all_devices" as const,
				memberIdentityIds: people.map(({ name }) => `person-${name}`),
				deviceChoices: [
					{
						deviceId: x.deviceId,
						ownershipBindingId: "record-x",
						keyFingerprint: x.fingerprint,
						decision,
					},
				],
			};
			const edit = { groupId: GROUP, teamId: TEAM, revision, contents };
			const plan = await teamRosters.preview(edit);
			if (plan.kind === "refused") throw new Error(plan.reason);
			const review = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
			expect(await teamRosters.commit({ ...edit, ...review })).toMatchObject({ kind: "committed" });
			revision += 1;
		},
		async giveBack() {
			const plan = await spaceAudiences.previewGiveBack(target);
			if (plan.kind === "refused") throw new Error(plan.reason);
			const reviewed = { ...target, revision: plan.revision, deviceIds: [x.deviceId] };
			const review = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
			expect(await spaceAudiences.commitGiveBack({ ...reviewed, ...review })).toMatchObject({
				kind: "committed",
			});
		},
	};
}

it("lets a device that got a Space back sync it again, and admits a new device in the same refresh", async () => {
	const { p, x, y, refresh, decide, giveBack } = await group();
	await decide("included", x);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	const forgotten = write(p, "forgotten while out");
	write(p, "from before");
	write(x, "own");
	expect(await sync(x, p)).toBe(true);
	expect(shown(x)).toEqual(["forgotten while out", "from before", "own"]);

	await decide("excluded", x);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	expect(sees(p, x)).toBe("revoked");
	write(p, "written while out");
	forget(p, forgotten);
	await sync(x, p);
	expect(shown(x)).toEqual([]);

	await decide("included", x, y);
	await giveBack();
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	expect([sees(p, x), sees(p, y), sees(x, x)]).toEqual(Array(3).fill("authorized"));
	expect(await sync(x, p)).toBe(true);
	expect(await sync(p, x)).toBe(true);
	for (const item of [p, x])
		expect(shown(item)).toEqual(["from before", "own", "written while out"]);
}, 60_000);
