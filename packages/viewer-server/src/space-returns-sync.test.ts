import "../../core/src/exchange-off-test-fixtures.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@codemem/core";
import { serve } from "@hono/node-server";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeGroup } from "../../core/src/coordinator-group-access-gate-test-harness.js";
import { assign, newId } from "../../core/src/memory-author-test-fixtures.js";
import { confirmOwnDevice } from "../../core/src/own-device-grants.js";
import { createSyncApp } from "./index.js";
import { createGuardedSyncServer } from "./sync-listener-guard.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const GROUP = "group-a";
const SPACE = "space-a";
const TEAM = "team-a";
const target = { groupId: GROUP, scopeId: SPACE };
let directory = "";
let minute = 0;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "space-returns-"));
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

async function listen(options: Pick<Parameters<typeof serve>[0], "fetch" | "createServer">) {
	return new Promise<string>((resolve) => {
		const server = serve({ ...options, hostname: "127.0.0.1", port: 0 } as never, (info) =>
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
	// All devices run in this process, so the server's keys are set for each request.
	const storeFactory = () => {
		vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
		return store;
	};
	const app = createSyncApp({ storeFactory });
	const url = await listen({
		// As a released build listens: what a paired device asks for arrives over direct Noise.
		createServer: createGuardedSyncServer({ directNoise: { storeFactory, keysDir } }),
		fetch: (request) => app.fetch(request),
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
			`${newId(from.deviceId).slice(0, -12)}${String(minute).padStart(12, "0")}`,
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
	const options = { keysDir: from.keysDir, dbPath: from.dbPath, scanner: from.store.scanner };
	return (await core.syncOnce(from.db, to.deviceId, [to.url], options)).ok;
}

const sees = (from: Device, who: Device) =>
	core.getCachedScopeAuthorization(from.db, { deviceId: who.deviceId, scopeId: SPACE }).state;

/** A coordinator that can go on with a copy of its database. */
async function coordinatorHost() {
	const open = (dbPath: string) => {
		const store = new core.BetterSqliteCoordinatorStore(dbPath);
		cleanups.push(() => store.close());
		const runtime = { adminSecret: () => "fixture", now: () => new Date().toISOString() };
		return { store, app: core.createBetterSqliteCoordinatorApp({ dbPath, runtime }) };
	};
	let running = open(join(directory, "coordinator.sqlite"));
	const remoteUrl = await listen({ fetch: (request) => running.app.fetch(request) });
	return {
		remoteUrl,
		get store() {
			return running.store;
		},
		/** Copies the coordinator's database. The result makes the coordinator run on that copy. */
		async backUp() {
			const path = join(directory, "coordinator-backup.sqlite");
			await running.store.db.backup(path);
			return () => {
				running = open(path);
			};
		},
		/** Removes the device from the group, and stores what a sign-in with its own key stores. */
		async removeAndRejoin({ deviceId }: Device) {
			const { db } = running.store;
			const row = db.prepare("SELECT * FROM enrolled_devices WHERE device_id = ?").get(deviceId);
			expect(await running.store.removeDevice(GROUP, deviceId)).toBe(true);
			db.prepare(
				`UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_attempt_id = 'a'
				 WHERE device_id = ?`,
			).run(deviceId);
			const values = Object.values(row as Record<string, unknown>);
			db.prepare(`INSERT INTO enrolled_devices VALUES (${values.map(() => "?")})`).run(values);
		},
	};
}

/**
 * An adopted group. `p` has the Space by an entry of its own, and `x` through the Team. `y` belongs
 * to a person who isn't in the Team yet.
 */
async function group() {
	const host = await coordinatorHost();
	const { store: coordinator, remoteUrl } = host;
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
	const pairs = [p, x, y].flatMap((from) =>
		[p, x, y].filter((to) => to !== from).map((to) => [from, to] as const),
	);
	for (const [from, to] of pairs)
		from.db
			.prepare(
				`INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, public_key, created_at)
				 VALUES (?, ?, ?, 'then')`,
			)
			.run(to.deviceId, to.fingerprint, to.publicKey);

	const signedBy = { deviceId: p.deviceId, publicKey: p.publicKey };
	let revision = 0;
	type Audience = Exclude<
		Awaited<ReturnType<typeof coordinator.spaceAudiences.read>>,
		{ kind: "refused" }
	>;
	/** Previews and saves these entries. The devices in `returning` get the Space back. */
	async function save(audience: Audience, entries: Audience["entries"], returning: Device[]) {
		const { spaceAudiences } = host.store;
		const names = returning.map(({ deviceId }) => deviceId);
		const change = { ...target, revision: audience.revision, entries, returning: names };
		const plan = await spaceAudiences.preview(change);
		if (plan.kind === "refused") throw new Error(plan.reason);
		const review = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
		expect(await spaceAudiences.commit({ ...change, ...review })).toMatchObject({
			kind: "committed",
		});
	}
	return {
		host,
		p,
		x,
		y,
		async refresh({ db, keysDir, dbPath: path }: Device) {
			const options = { groupIds: [GROUP], remoteUrl, keysDir, dbPath: path };
			return (await core.refreshScopeMembershipCache(db, options)).groups[0]?.status;
		},
		async endAccess({ name, deviceId }: Device) {
			const ending = { effectId: `end-${name}`, ...target, deviceId };
			expect(await host.store.revokeScopeMembership(ending)).toBe(true);
		},
		/** Stores who has the Space, by entries of their own. Those in `returning` had lost it. */
		async edit(devices: Device[], returning: Device[] = []) {
			const { spaceAudiences } = host.store;
			const audience = await spaceAudiences.read(target);
			if (audience.kind === "refused") throw new Error(audience.reason);
			const listed = new Map(audience.devices.map((row) => [row.deviceId, row]));
			const entries = devices.map(({ deviceId, fingerprint: keyFingerprint }) => {
				const ownershipBindingId = listed.get(deviceId)?.ownershipBindingId ?? null;
				return { kind: "device" as const, deviceId, keyFingerprint, ownershipBindingId };
			});
			await save(audience, entries, returning);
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
			const { teamRosters } = host.store;
			const plan = await teamRosters.preview(edit);
			if (plan.kind === "refused") throw new Error(plan.reason);
			const review = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
			expect(await teamRosters.commit({ ...edit, ...review })).toMatchObject({ kind: "committed" });
			revision += 1;
		},
		/** Adds `x` back to the Space that the Team gives it. The entries stay as they are. */
		async giveBack() {
			const audience = await host.store.spaceAudiences.read(target);
			if (audience.kind === "refused") throw new Error(audience.reason);
			await save(audience, audience.entries, [x]);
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

const stored = ({ db }: Device) =>
	db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all();

/** One person uses all of these devices, and has confirmed that on each of them. */
function belongTogether(...devices: Device[]) {
	for (const { db, store, deviceId } of devices) {
		const { actorId } = store;
		db.prepare(
			`INSERT OR IGNORE INTO actors (actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, 'Person', 1, 'active', 'then', 'then')`,
		).run(actorId);
		for (const other of devices.filter((item) => item.deviceId !== deviceId)) {
			assign({ db, actorId }, other.deviceId);
			const shown = { localActorId: actorId, shownFingerprint: other.fingerprint };
			expect(confirmOwnDevice(db, { deviceId: other.deviceId, ...shown })).toBe(true);
		}
	}
}

it("sends a new device the memories of an own device that has left the Space", async () => {
	// Arrange: y has never been in the Space, and x wrote a memory there before leaving it.
	const { p, x, y, refresh, decide, endAccess } = await group();
	belongTogether(p, x, y);
	await decide("included", x);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	write(x, "by x");
	expect(await sync(p, x)).toBe(true);
	await endAccess(x);

	// Act
	await decide("included", x, y);
	for (const item of [p, y]) expect(await refresh(item)).toBe("refreshed");
	expect(await sync(y, p)).toBe(true);

	// Assert
	expect([shown(p), shown(y)]).toEqual([["by x"], ["by x"]]);
}, 60_000);

it.each(["nothing", "a memory that was forgotten"])(
	"sends a device that got a Space back the memories of an own device that has left the Space, when the sender wrote %s",
	async (written) => {
		// Arrange: x lost the Space and deleted the copy from y. Then y left the Space.
		const { p, x, y, refresh, decide, giveBack, endAccess } = await group();
		belongTogether(p, x, y);
		await decide("included", x, y);
		for (const item of [p, x, y]) expect(await refresh(item)).toBe("refreshed");
		write(y, "by y");
		if (written !== "nothing") {
			const memoryId = write(p, "by p");
			expect(await sync(x, p)).toBe(true);
			forget(p, memoryId);
		}
		for (const item of [p, x]) expect(await sync(item, y)).toBe(true);
		for (let round = 0; round < 2; round += 1) expect(await sync(x, p)).toBe(true);
		await decide("excluded", x, y);
		for (const item of [p, x, y]) expect(await refresh(item)).toBe("refreshed");
		await sync(x, y);
		expect(stored(x)).not.toContain("by y");
		await endAccess(y);

		// Act
		await decide("included", x, y);
		await giveBack();
		for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
		for (let round = 0; round < 3; round += 1) expect(await sync(x, p)).toBe(true);

		// Assert
		expect([shown(p), shown(x)]).toEqual([["by y"], ["by y"]]);
	},
	60_000,
);

it("syncs with a device that was removed, has rejoined, and was added back to the Space", async () => {
	const { p, x, y, refresh, edit, host } = await group();
	await edit([p, x]);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	write(p, "from before");
	write(x, "own");
	expect(await sync(x, p)).toBe(true);
	await host.removeAndRejoin(x);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	expect(sees(p, x)).toBe("revoked");
	await sync(x, p);
	expect(shown(x)).toEqual([]);
	write(p, "written while out");

	await edit([p, x, y], [x]);

	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	expect([sees(p, x), sees(p, y), sees(x, x)]).toEqual(Array(3).fill("authorized"));
	for (const [from, to] of [
		[x, p],
		[p, x],
	] as const)
		expect(await sync(from, to)).toBe(true);
	for (const item of [p, x])
		expect(shown(item)).toEqual(["from before", "own", "written while out"]);
	// A later edit and another loss still reach the other devices.
	await edit([p, y]);
	for (const item of [p, x]) expect(await refresh(item)).toBe("refreshed");
	expect([sees(p, x), sees(p, y)]).toEqual(["revoked", "authorized"]);
}, 60_000);

it("admits a device that is added back after the coordinator was restored from a backup", async () => {
	// Arrange: the backup is from before the device got the Space back and lost it again.
	const { p, x, y, refresh, edit, host } = await group();
	await edit([p]);
	const restore = await host.backUp();
	await edit([p, x], [x]);
	expect(await refresh(p)).toBe("refreshed");
	expect(sees(p, x)).toBe("authorized");
	await edit([p]);
	expect(await refresh(p)).toBe("refreshed");
	restore();
	expect(await refresh(p)).toBe("refreshed");

	// Act
	await edit([p, x, y], [x]);

	// Assert
	expect(await refresh(p)).toBe("refreshed");
	expect([sees(p, x), sees(p, y)]).toEqual(["authorized", "authorized"]);
}, 60_000);

type Group = Awaited<ReturnType<typeof group>>;
const block = async ({ host, x }: Group) =>
	expect(
		await host.store.createDeviceRevocation({ groupId: GROUP, actorId: "admin", ...x }),
	).toMatchObject({ kind: "revoked" });
const remove = async ({ host, x }: Group) =>
	expect(await host.store.removeDevice(GROUP, x.deviceId)).toBe(true);
const takeOut = ({ edit, p }: Group) => edit([p]);
const refuseForGood = async (opened: Group) => {
	await takeOut(opened);
	opened.host.store.db
		.prepare(
			"INSERT INTO coordinator_space_device_denials VALUES (?, ?, 'review', 'admin', 'then')",
		)
		.run(SPACE, opened.x.deviceId);
};

// The steps are in docs/cloudflare-coordinator-deployment.md, "Restore a backup".
it.each([
	["a block", block, block],
	["a removal", remove, remove],
	["a refusal for good, which can't be entered again", refuseForGood, takeOut],
])(
	"keeps a device out after a restore to before %s, once an admin has decided again",
	async (_what, decide, decideAgain) => {
		// Arrange
		const opened = await group();
		const { p, x, y, refresh, edit, host } = opened;
		await edit([p, x]);
		expect(await refresh(p)).toBe("refreshed");
		const restore = await host.backUp();
		await decide(opened);
		expect(await refresh(p)).toBe("refreshed");
		expect(sees(p, x)).toBe("revoked");
		restore();
		const members = async () => {
			const rows = await host.store.listScopeMemberships(SPACE);
			return rows.map(({ device_id }) => device_id).sort();
		};
		// The restore has erased the decision. No device may reach the coordinator yet.
		expect(await members()).toEqual([p.deviceId, x.deviceId].sort());

		// Act
		await decideAgain(opened);

		// Assert
		expect(await members()).toEqual([p.deviceId]);
		expect(await refresh(p)).toBe("refreshed");
		expect(sees(p, x)).toBe("revoked");
		await edit([p, y]);
		expect(await refresh(p)).toBe("refreshed");
		expect([sees(p, x), sees(p, y)]).toEqual(["revoked", "authorized"]);
	},
	60_000,
);

it("keeps a refused device out after a restore, also when the Space lists its Team and not the device", async () => {
	// Arrange: the refusal is newer than the backup, and no command enters it again.
	const opened = await group();
	const { p, x, y, refresh, decide, endAccess, host } = opened;
	await decide("included", x);
	expect(await refresh(p)).toBe("refreshed");
	const restore = await host.backUp();
	await refuseForGood(opened);
	expect(await refresh(p)).toBe("refreshed");
	expect(sees(p, x)).toBe("revoked");
	restore();

	// Act
	await endAccess(x);

	// Assert: a later change to the Team doesn't bring it back either.
	await decide("included", x, y);
	expect(await refresh(p)).toBe("refreshed");
	expect([sees(p, x), sees(p, y)]).toEqual(["revoked", "authorized"]);
}, 60_000);
