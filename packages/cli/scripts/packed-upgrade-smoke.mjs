import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installPublishedRelease, OLDEST_UPGRADE_VERSION } from "./locked-published-cli.mjs";
import { assertOwnPort, ownPort } from "./own-ports.mjs";

const PEER_NAME = "Upgrade peer";
const ALPHA = "upgrade-alpha";
const BETA = "upgrade-beta";
const MEMORIES = [
	{ title: "upgrade alpha shared", project: ALPHA, private: false },
	{ title: "upgrade alpha private", project: ALPHA, private: true },
	{ title: "upgrade beta shared", project: BETA, private: false },
];
const MAPPINGS = [
	{
		workspace_identity: `/work/acme/${ALPHA}`,
		project_pattern: `/work/acme/${ALPHA}`,
		scope_id: "local-default",
		priority: 700,
	},
	{ workspace_identity: null, project_pattern: "github.com/acme/upgrade-*", scope_id: "local-default", priority: 300 },
];
const PEER_COLUMNS = [
	"peer_device_id",
	"name",
	"pinned_fingerprint",
	"public_key",
	"addresses_json",
	"projects_include_json",
	"projects_exclude_json",
];
const MEMORY_COLUMNS = ["id", "kind", "title", "body_text", "project", "visibility", "scope_id", "active"];
const MAPPING_COLUMNS = ["id", "workspace_identity", "project_pattern", "scope_id", "priority", "source"];

function runChild(command, args, { cwd, env, label }) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => {
			stdout += data;
		});
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
		}, 90_000);
		child.once("error", reject);
		child.once("close", (status) => {
			clearTimeout(timeout);
			if (status !== 0) reject(new Error(`${label} failed (${status})\n${stdout}\n${stderr}`));
			else resolvePromise(stdout);
		});
	});
}

function cliPath(installDir) {
	return join(installDir, "node_modules/codemem/dist/index.js");
}

/**
 * A device's environment. Its config gets a sync port of its own on loopback the first time,
 * before any command runs, so that no pairing or listener uses the default port.
 */
async function deviceEnv(runtimeEnv, isolatedRoot, name) {
	const env = {
		...runtimeEnv(join(isolatedRoot, `upgrade-${name}`)),
		CODEMEM_EMBEDDING_DISABLED: "1",
		CODEMEM_SYNC_KEY_STORE: "file",
	};
	assertOwnPort(env.CODEMEM_VIEWER_PORT, `${name} Viewer`);
	if (!existsSync(env.CODEMEM_CONFIG)) {
		const config = { sync_host: "127.0.0.1", sync_port: await ownPort() };
		writeFileSync(env.CODEMEM_CONFIG, JSON.stringify(config));
	}
	return env;
}

/** The one address a device can be reached on: loopback, at its own sync port. */
function deviceAddress(env) {
	const config = JSON.parse(readFileSync(env.CODEMEM_CONFIG, "utf8"));
	return `127.0.0.1:${assertOwnPort(config.sync_port, "a device's sync_port")}`;
}

async function cli(installDir, env, args, label) {
	return runChild(process.execPath, [cliPath(installDir), ...args], { cwd: installDir, env, label });
}

async function fixture(installDir, env, step, label, extraArgs = []) {
	const stdout = await runChild(
		process.execPath,
		[fileURLToPath(import.meta.url), "--installed-fixture", installDir, step, ...extraArgs],
		{ cwd: installDir, env, label },
	);
	return JSON.parse(stdout);
}

/** Build a store with the published release: memories, Project mappings and one pairing. */
async function seedPublishedStore(oldInstall, deviceA, deviceB, from) {
	await cli(oldInstall, deviceB, ["sync", "enable", "--json"], `${from} sync enable (peer)`);
	const payload = (
		await cli(oldInstall, deviceB, ["sync", "pair", "--payload-only"], `${from} pairing payload`)
	).trim();
	await cli(oldInstall, deviceA, ["sync", "enable", "--json"], `${from} sync enable`);
	for (const memory of MEMORIES) {
		await cli(
			oldInstall,
			deviceA,
			[
				"memory",
				"remember",
				"-k",
				"decision",
				"-t",
				memory.title,
				"-b",
				`${memory.title} body`,
				"--project",
				memory.project,
			],
			`${from} remember ${memory.title}`,
		);
	}
	await fixture(oldInstall, deviceA, "seed", `${from} private memory and Project mappings`, [from]);
	await cli(
		oldInstall,
		deviceA,
		// The peer's own address keeps the stored pairing independent of the host's interfaces.
		["sync", "pair", "--accept", payload, "--name", PEER_NAME, "--include", ALPHA, "--address", deviceAddress(deviceB)],
		`${from} accept pairing`,
	);
}

/** The upgrade steps a store records after the candidate creates it. */
async function newStoreUpgradeSteps(candidateInstall, env) {
	await cli(candidateInstall, env, ["memory", "list", "--all-projects", "--json"], "candidate new store");
	return (await fixture(candidateInstall, env, "snapshot", "candidate new store snapshot")).upgradeSteps;
}

/**
 * While an idle process of the published release has the store open, as its MCP server or Viewer
 * would, the candidate refuses to upgrade it, says what to stop, and leaves it as it was.
 */
async function refuseUpgradeWhileOpen(candidateInstall, oldInstall, env, { from, before }) {
	const holder = spawn(
		process.execPath,
		[fileURLToPath(import.meta.url), "--installed-fixture", oldInstall, "hold"],
		{ cwd: oldInstall, env, stdio: ["pipe", "pipe", "inherit"] },
	);
	const ended = once(holder, "exit");
	try {
		await Promise.race([
			once(holder.stdout, "data"),
			ended.then(() => assert.fail(`${from} did not keep the store open`)),
		]);
		await assert.rejects(
			cli(candidateInstall, env, ["memory", "list", "--all-projects", "--json"], "candidate beside an open older release"),
			/another process still has it open.*Quit the apps/s,
			`the candidate upgraded a store that ${from} has open`,
		);
	} finally {
		holder.stdin.end();
		await ended;
	}
	assert.deepEqual(
		await fixture(oldInstall, env, "snapshot", `${from} snapshot after the refused upgrade`),
		before,
		"a refused upgrade changed the store",
	);
	process.stdout.write(`Packed upgrade from ${from}: refused while ${from} has the store open, and nothing changed\n`);
}

/**
 * Upgrade a store written by a published release and check that its memories, mappings and
 * pairing survive, with the same upgrade steps recorded as in a new store.
 * Returns the published install, which smokeOlderPeerAfterRemoval reuses.
 */
export async function smokeUpgradeFromPublished(candidateInstall, isolatedRoot, { runtimeEnv, from }) {
	const oldInstall = await installPublishedRelease(isolatedRoot, from);
	const deviceA = await deviceEnv(runtimeEnv, isolatedRoot, `${from}-device-a`);
	const deviceB = await deviceEnv(runtimeEnv, isolatedRoot, `${from}-device-b`);
	await seedPublishedStore(oldInstall, deviceA, deviceB, from);
	const before = await fixture(oldInstall, deviceA, "snapshot", `${from} snapshot`);
	assert.equal(before.memories.length, MEMORIES.length, `${from} did not store every fixture memory`);
	assert.equal(before.mappings.length, MAPPINGS.length, `${from} did not store every Project mapping`);
	assert.equal(before.peers.length, 1, `${from} did not store the pairing`);
	assert.deepEqual(JSON.parse(before.peers[0].projects_include_json), [ALPHA]);
	assert.deepEqual(
		JSON.parse(before.peers[0].addresses_json),
		[`http://${deviceAddress(deviceB)}`],
		`${from} stored a pairing address other than the peer's own`,
	);
	assert.ok(before.memories.some((memory) => memory.visibility === "private"), `${from} private memory missing`);

	if (from !== OLDEST_UPGRADE_VERSION) await refuseUpgradeWhileOpen(candidateInstall, oldInstall, deviceA, { from, before });

	// The first command the upgraded CLI runs migrates the store.
	const listed = JSON.parse(
		await cli(candidateInstall, deviceA, ["memory", "list", "--all-projects", "--limit", "50", "--json"], "candidate memory list"),
	);
	const peers = JSON.parse(await cli(candidateInstall, deviceA, ["sync", "peers", "--json"], "candidate sync peers"));
	const after = await fixture(candidateInstall, deviceA, "snapshot", "candidate snapshot");

	assert.equal(after.schemaVersion, after.candidateSchemaVersion, "candidate left the store below its schema");
	assert.deepEqual(
		after.upgradeSteps,
		await newStoreUpgradeSteps(candidateInstall, await deviceEnv(runtimeEnv, isolatedRoot, `${from}-new-store`)),
		`the upgraded ${from} store does not record the steps a new store does`,
	);
	assert.deepEqual(after.memories, before.memories, "memories changed across the upgrade");
	assert.deepEqual(after.mappings, before.mappings, "Project mappings changed across the upgrade");
	assert.deepEqual(after.peers, before.peers, "pairing changed across the upgrade");
	const listedTitles = (Array.isArray(listed) ? listed : (listed.items ?? listed.memories ?? []))
		.map((memory) => memory.title)
		.toSorted();
	assert.deepEqual(
		listedTitles,
		MEMORIES.map((memory) => memory.title).toSorted(),
		`upgraded CLI does not list the ${from} memories`,
	);
	const listedPeers = Array.isArray(peers) ? peers : (peers.peers ?? []);
	assert.equal(listedPeers.length, 1, `upgraded CLI does not list the ${from} pairing`);
	assert.equal(listedPeers[0].peer_device_id ?? listedPeers[0].device_id, before.peers[0].peer_device_id);
	process.stdout.write(
		`Packed upgrade from ${from}: schema ${before.schemaVersion} -> ${after.schemaVersion}, upgrade steps ${before.upgradeSteps.length} -> ${after.upgradeSteps.length}, memories, Project mappings and pairing retained\n`,
	);
	return oldInstall;
}

/**
 * The published release refuses the store of `smokeUpgradeFromPublished` after its upgrade, says
 * why, and changes nothing. It would not know what this release records about received memories.
 */
export async function smokeOlderReleaseRefusal(candidateInstall, oldInstall, isolatedRoot, { runtimeEnv, from }) {
	const device = await deviceEnv(runtimeEnv, isolatedRoot, `${from}-device-a`);
	const before = await fixture(candidateInstall, device, "snapshot", "candidate snapshot before the older release");
	for (const args of [
		["memory", "list", "--all-projects", "--json"],
		["memory", "remember", "-k", "decision", "-t", "from an older release", "-b", "body", "--project", ALPHA],
	]) {
		await assert.rejects(
			cli(oldInstall, device, args, `${from} after the upgrade`),
			/newer codemem/i,
			`${from} did not refuse "${args.slice(0, 2).join(" ")}" on an upgraded store`,
		);
	}
	const after = await fixture(candidateInstall, device, "snapshot", "candidate snapshot after the older release");
	assert.deepEqual(after, before, `${from} changed an upgraded store`);
	// It ignores marks that it doesn't know, so an export that contains some has a version it refuses.
	const marked = join(isolatedRoot, `${from}-marked-export.json`);
	writeFileSync(marked, JSON.stringify({ version: "1.1", sessions: [], memory_items: [], session_summaries: [], user_prompts: [] }));
	await assert.rejects(
		cli(oldInstall, await deviceEnv(runtimeEnv, isolatedRoot, `${from}-import`), ["memory", "import", marked], `${from} import`),
		/Unsupported export version: 1\.1/,
		`${from} did not refuse an export of version 1.1`,
	);
	process.stdout.write(`Packed upgrade from ${from}: ${from} refuses the upgraded store and a marked export, and changes nothing\n`);
}

const REMOVAL_GROUP = "older-peer-group";
const REMOVAL_SCOPE = "older-peer-domain";
const ADMIN_SECRET = "older-peer-admin-secret";

/** The candidate coordinator, serving one SQLite database on loopback until stopped. */
async function startCandidateCoordinator(candidateInstall, env, dbPath) {
	const port = await ownPort();
	const url = `http://127.0.0.1:${port}`;
	const child = spawn(
		process.execPath,
		[
			cliPath(candidateInstall),
			"coordinator",
			"serve",
			"--coordinator-host",
			"127.0.0.1",
			"--coordinator-port",
			String(port),
			"--db-path",
			dbPath,
		],
		{ cwd: candidateInstall, env, stdio: ["ignore", "pipe", "pipe"] },
	);
	let output = "";
	child.stdout.on("data", (data) => {
		output += data;
	});
	child.stderr.on("data", (data) => {
		output += data;
	});
	const stop = () => {
		if (child.exitCode === null) child.kill("SIGTERM");
	};
	for (let attempt = 0; attempt < 120; attempt += 1) {
		if (child.exitCode !== null) throw new Error(`candidate coordinator exited\n${output}`);
		try {
			const response = await fetch(`${url}/v1/admin/devices?group_id=${REMOVAL_GROUP}`, {
				headers: { "X-Codemem-Coordinator-Admin": ADMIN_SECRET },
			});
			if (response.status === 200) return { url, stop };
		} catch {
			// Not listening yet.
		}
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
	}
	stop();
	throw new Error(`candidate coordinator did not start\n${output}`);
}

async function adminPost(url, path, body) {
	const response = await fetch(`${url}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", "X-Codemem-Coordinator-Admin": ADMIN_SECRET },
		body: JSON.stringify(body),
	});
	const text = await response.text();
	assert.equal(response.status, 200, `${path} failed: ${text}`);
	return JSON.parse(text);
}

/**
 * Test plan L2 for Remove device: a 0.49.1 peer, which never asks the coordinator about
 * removals, still loses a removed device from its scope membership cache at its next refresh,
 * because the candidate coordinator stops listing it.
 */
export async function smokeOlderPeerAfterRemoval(candidateInstall, oldInstall, isolatedRoot, { runtimeEnv }) {
	const olderPeer = await deviceEnv(runtimeEnv, isolatedRoot, "removal-older-peer");
	const removed = await deviceEnv(runtimeEnv, isolatedRoot, "removal-removed-device");
	const coordinatorEnv = {
		...(await deviceEnv(runtimeEnv, isolatedRoot, "removal-coordinator")),
		CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: ADMIN_SECRET,
	};
	const coordinatorDb = join(isolatedRoot, "upgrade-removal-coordinator", "coordinator.sqlite");
	const identities = [];
	for (const [env, label] of [
		[olderPeer, "older peer"],
		[removed, "device to remove"],
	]) {
		await cli(oldInstall, env, ["sync", "enable", "--json"], `0.49.1 sync enable (${label})`);
		identities.push(await fixture(oldInstall, env, "identity", `0.49.1 identity (${label})`));
	}
	const [peerIdentity, removedIdentity] = identities;
	const admin = (args, label) => cli(candidateInstall, coordinatorEnv, [...args, "--db-path", coordinatorDb], label);
	await admin(["coordinator", "group", "create", REMOVAL_GROUP], "candidate group create");
	for (const identity of identities) {
		await admin(
			[
				"coordinator",
				"device",
				"enroll",
				REMOVAL_GROUP,
				identity.device_id,
				"--fingerprint",
				identity.fingerprint,
				"--public-key",
				identity.public_key,
				"--json",
			],
			`candidate enroll ${identity.device_id}`,
		);
	}
	await admin(
		["coordinator", "domain", "create", REMOVAL_GROUP, REMOVAL_SCOPE, "--label", "Older peer", "--json"],
		"candidate domain create",
	);
	for (const identity of identities) {
		await admin(
			[
				"coordinator",
				"domain",
				"grant",
				REMOVAL_GROUP,
				REMOVAL_SCOPE,
				identity.device_id,
				"--effect-id",
				`older-peer-grant-${identity.device_id}`,
				"--json",
			],
			`candidate domain grant ${identity.device_id}`,
		);
	}

	const coordinator = await startCandidateCoordinator(candidateInstall, coordinatorEnv, coordinatorDb);
	try {
		const refresh = async (label) =>
			fixture(oldInstall, olderPeer, "refresh-scope", label, [coordinator.url, REMOVAL_GROUP, REMOVAL_SCOPE]);
		const before = await refresh("0.49.1 refresh before removal");
		assert.equal(before.result.status, "refreshed", `0.49.1 refresh failed: ${JSON.stringify(before.result)}`);
		assert.deepEqual(
			before.activeDevices,
			[peerIdentity.device_id, removedIdentity.device_id].toSorted(),
			"0.49.1 peer did not cache both devices before the removal",
		);

		// The administrator removes the device, as Devices → Remove device does on the coordinator.
		const preview = await adminPost(coordinator.url, "/v1/admin/devices/removal-preview", {
			device_ids: [removedIdentity.device_id],
		});
		await adminPost(coordinator.url, "/v1/admin/devices/removal", {
			device_ids: [removedIdentity.device_id],
			expected_digest: preview.expected_digest,
		});

		const after = await refresh("0.49.1 refresh after removal");
		assert.equal(after.result.status, "refreshed", `0.49.1 refresh after removal failed: ${JSON.stringify(after.result)}`);
		assert.deepEqual(after.activeDevices, [peerIdentity.device_id], "0.49.1 peer still caches the removed device");
	} finally {
		coordinator.stop();
	}
	process.stdout.write(
		`Packed ${OLDEST_UPGRADE_VERSION} peer drops a device the candidate coordinator removed at its next scope refresh\n`,
	);
}

/** The upgrade steps the store records. Releases before the record existed have none. */
function recordedUpgradeSteps(db) {
	const ledger = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'schema_migrations'").get();
	if (!ledger) return [];
	return db.prepare("SELECT id, name FROM schema_migrations ORDER BY id").all();
}

function selectRows(db, table, columns, orderBy) {
	return db.prepare(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY ${orderBy}`).all();
}

/** A device's sync identity, created by the installed release if it has none yet. */
function installedIdentity(core) {
	const db = core.connect(process.env.CODEMEM_DB);
	try {
		const [deviceId, fingerprint] = core.ensureDeviceIdentity(db, { keysDir: process.env.CODEMEM_KEYS_DIR });
		return { device_id: deviceId, fingerprint, public_key: core.loadPublicKey(process.env.CODEMEM_KEYS_DIR) };
	} finally {
		db.close();
	}
}

/** One signed scope membership refresh by the installed release, and the devices it then caches. */
async function installedScopeRefresh(core, [remoteUrl, groupId, scopeId]) {
	const db = core.connect(process.env.CODEMEM_DB);
	try {
		const result = await core.refreshScopeMembershipCache(db, {
			groupIds: [groupId],
			remoteUrl,
			keysDir: process.env.CODEMEM_KEYS_DIR,
			dbPath: process.env.CODEMEM_DB,
		});
		const activeDevices = db
			.prepare("SELECT device_id FROM scope_memberships WHERE scope_id = ? AND status = 'active' ORDER BY device_id")
			.pluck()
			.all(scopeId);
		return { result, activeDevices };
	} finally {
		db.close();
	}
}

/**
 * Current releases refuse every mapping change, so their fixture writes the rows that a store
 * carries over from before that.
 */
function seedMappings(core, db, from) {
	if (from === OLDEST_UPGRADE_VERSION) {
		for (const mapping of MAPPINGS) core.upsertProjectScopeSettingsMapping(db, mapping);
		return;
	}
	const insert = db.prepare(
		`INSERT INTO project_scope_mappings
		   (workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'user', ?, ?)`,
	);
	const now = new Date().toISOString();
	for (const { workspace_identity, project_pattern, scope_id, priority } of MAPPINGS) {
		insert.run(workspace_identity, project_pattern, scope_id, priority, now, now);
	}
}

async function installedFixture(installDir, step, extraArgs) {
	const core = await import(pathToFileURL(join(installDir, "node_modules/@codemem/core/dist/index.js")).href);
	if (step === "identity") {
		process.stdout.write(JSON.stringify(installedIdentity(core)));
		return;
	}
	if (step === "refresh-scope") {
		process.stdout.write(JSON.stringify(await installedScopeRefresh(core, extraArgs)));
		return;
	}
	const store = new core.MemoryStore(process.env.CODEMEM_DB);
	try {
		if (step === "seed") {
			const ids = new Map(
				store.db.prepare("SELECT title, id FROM memory_items").all().map((row) => [row.title, row.id]),
			);
			for (const memory of MEMORIES) {
				const id = ids.get(memory.title);
				assert.ok(id, `0.49.1 memory missing: ${memory.title}`);
				if (memory.private) store.updateMemoryVisibility(id, "private");
			}
			seedMappings(core, store.db, extraArgs[0]);
			process.stdout.write("{}");
			return;
		}
		if (step === "hold") {
			process.stdout.write("open");
			process.stdin.resume();
			await once(process.stdin, "end");
			return;
		}
		assert.equal(step, "snapshot");
		process.stdout.write(
			JSON.stringify({
				schemaVersion: core.getSchemaVersion(store.db),
				candidateSchemaVersion: core.SCHEMA_VERSION,
				upgradeSteps: recordedUpgradeSteps(store.db),
				memories: selectRows(store.db, "memory_items", MEMORY_COLUMNS, "id"),
				mappings: selectRows(store.db, "project_scope_mappings", MAPPING_COLUMNS, "id"),
				peers: selectRows(store.db, "sync_peers", PEER_COLUMNS, "peer_device_id"),
			}),
		);
	} finally {
		store.close();
	}
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	assert.equal(process.argv[2], "--installed-fixture");
	await installedFixture(resolve(process.argv[3]), process.argv[4], process.argv.slice(5));
}
