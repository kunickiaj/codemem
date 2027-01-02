import { dirname, join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { RELAY_LOGICAL_ORIGIN } from "@codemem/core/internal/relay-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { newExchangeMemory } from "../../core/src/exchange-pass.js";
import {
	type ExchangePeerSyncOptions,
	syncPeerOverExchange,
} from "../../core/src/exchange-peer-sync.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { ensureDeviceIdentity } from "../../core/src/sync-identity.js";
import { personalScopeGrantStatusForPeer } from "../../core/src/sync-replication.js";
import {
	answerOverRelay,
	cleanups,
	type Devices,
	listen,
	runCleanups,
	twoDevices,
} from "./exchange-test-fixtures.js";
import { SCOPE } from "./sync-channel-dispatch-test-fixtures.js";

/*
 * Two devices sync over the exchange, and both are in the personal Spaces of both authors, where
 * every memory here is filed. What is private still stays. What is shared arrives, which shows
 * that the Space does sync.
 */

vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
vi.mock("../../core/src/project-space-sync-refresh.js", async (original) => ({
	...(await original<object>()),
	refreshProjectSpacesForSync: async () => {},
	refreshRequestedProjectSpaces: async () => {},
	rereadDueProjectSpaces: async () => {},
}));

const PRIVATE_TEXT = "Kept to myself";

afterEach(async () => {
	await runCleanups();
	vi.unstubAllEnvs();
});

/** Lets both devices into a personal Space, beside the Space they already share. */
function joinSpace({ db }: MemoryStore, scopeId: string): void {
	db.prepare(`INSERT OR IGNORE INTO replication_scopes(scope_id, label, kind, authority_type,
		coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		SELECT ?, 'Personal', 'personal', authority_type, coordinator_id, group_id, membership_epoch,
		status, created_at, updated_at FROM replication_scopes WHERE scope_id = ?`).run(scopeId, SCOPE);
	db.prepare(`INSERT OR IGNORE INTO scope_memberships(scope_id, device_id, role, status,
		membership_epoch, updated_at) SELECT ?, device_id, role, status, membership_epoch, updated_at
		FROM scope_memberships WHERE scope_id = ?`).run(scopeId, SCOPE);
}

/** One device's store as its author uses it. */
function authorOn(
	store: MemoryStore,
	keysDir: string,
	runtimeSigningKey: { deviceId: string; publicKey: string },
): MemoryStore {
	const author = new MemoryStore(store.dbPath, { keysDir, runtimeSigningKey });
	cleanups.push(() => author.close());
	return author;
}

function save(author: MemoryStore, title: string, visibility: "private" | "shared"): number {
	const session = author.startSession({
		cwd: join(dirname(author.dbPath), "Journal"),
		project: "Journal",
		user: "fixture",
	});
	const text = visibility === "private" ? PRIVATE_TEXT : "For my devices";
	return author.remember(session, "decision", title, text, 0.8, [], { visibility });
}

const titles = ({ db }: MemoryStore) =>
	db.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY title").pluck().all();

/** A calls and B answers. */
async function devices(transport: "direct" | "relay") {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	const f = await twoDevices({ positions: false });
	const { localDeviceId, localPublicKey, peerDeviceId, peerPublicKey, peerKeysDir } = f.remote;
	f.client.db.prepare("DELETE FROM sync_device").run();
	ensureDeviceIdentity(f.client.db, { keysDir: peerKeysDir, deviceId: peerDeviceId });
	const a = authorOn(f.client, peerKeysDir, { deviceId: peerDeviceId, publicKey: peerPublicKey });
	const b = authorOn(f.remote.store, f.serverKeys, {
		deviceId: localDeviceId,
		publicKey: localPublicKey,
	});
	for (const [author, peer] of [
		[a, localDeviceId],
		[b, peerDeviceId],
	] as const) {
		for (const { actorId } of [a, b]) joinSpace(author, `personal:${actorId}`);
		await refreshTestScopeRows(author.db, {
			[localDeviceId]: localPublicKey,
			[peerDeviceId]: peerPublicKey,
		});
		author.db
			.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
				created_at, updated_at) VALUES ('**/Journal', ?, 500, 'test', '2026-01-01', '2026-01-01')`)
			.run(`personal:${author.actorId}`);
		const grant = { peerDeviceId: peer, actorId: author.actorId };
		expect(personalScopeGrantStatusForPeer(author.db, grant).authorized).toBe(true);
	}
	return { f, a, b, sync: await connection(f, transport) };
}

const readBody = (body: unknown) =>
	body instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(body)) : body;

/** Runs one pass of A with B, and gives back all that either side sent in it. */
async function connection(f: Devices, transport: "direct" | "relay") {
	const address = transport === "direct" ? await listen(f, f.exchange) : 1;
	f.client.db
		.prepare("UPDATE sync_peers SET addresses_json = ? WHERE peer_device_id = ?")
		.run(JSON.stringify([`127.0.0.1:${address}`]), f.remote.localDeviceId);
	const relay = transport === "relay" ? await answerOverRelay(f) : null;
	const memory = newExchangeMemory();
	const options: ExchangePeerSyncOptions = {
		db: f.client.db,
		peerDeviceId: f.remote.localDeviceId,
		memory,
		keysDir: f.remote.peerKeysDir,
		scanner: f.client.scanner,
		...(relay && { reachability: { scopeId: SCOPE, logicalOrigin: RELAY_LOGICAL_ORIGIN, relay } }),
	};
	return async () => {
		f.exchange.mockClear();
		const attempt = await syncPeerOverExchange(options);
		expect(attempt).toMatchObject({ ok: true, transport });
		const asked = f.exchange.mock.calls.map(([, , body]) => readBody(body));
		const answered = await Promise.all(f.exchange.mock.results.map(({ value }) => value));
		return JSON.stringify([asked, answered.map(({ body }) => readBody(body))]);
	};
}

it.each(["direct", "relay"] as const)(
	"no private memory leaves either device on the first read or later, over a %s connection",
	async (transport) => {
		const { f, a, b, sync } = await devices(transport);
		for (const [author, name] of [
			[a, "A"],
			[b, "B"],
		] as const) {
			save(author, `${name} first, private`, "private");
			save(author, `${name} first, shared`, "shared");
		}

		const sent = [await sync(), await sync()];
		for (const [author, name] of [
			[a, "A"],
			[b, "B"],
		] as const) {
			save(author, `${name} later, private`, "private");
			save(author, `${name} later, shared`, "shared");
		}
		sent.push(await sync(), await sync());

		const shared = ["A first", "A later", "B first", "B later"].map((name) => `${name}, shared`);
		expect(titles(f.client)).toEqual(
			[...shared, "A first, private", "A later, private"].toSorted(),
		);
		expect(titles(f.remote.store)).toEqual(
			[...shared, "B first, private", "B later, private"].toSorted(),
		);
		for (const title of shared) expect(sent.join()).toContain(title);
		expect(sent.join()).not.toContain(PRIVATE_TEXT);
		expect(sent.join()).not.toContain(", private");
	},
	60_000,
);

it("sends no text while a memory is Only me, and a deletion only by its ID", async () => {
	const { f, b, sync } = await devices("direct");
	const id = save(b, "Changed", "shared");
	await sync();
	expect(titles(f.client)).toEqual(["Changed"]);

	b.updateMemoryVisibilityForUser(id, "private");
	const whilePrivate = [await sync(), await sync()].join();
	b.updateMemoryVisibilityForUser(id, "shared");
	const sharedAgain = await sync();
	b.updateMemoryVisibilityForUser(id, "private");
	b.forget(id);
	const deleted = [await sync(), await sync()].join();

	for (const sent of [whilePrivate, deleted]) {
		for (const text of ["Changed", "For my devices", "Journal"]) expect(sent).not.toContain(text);
	}
	expect(sharedAgain).toContain("For my devices");
	const at = expect.any(String);
	const { import_key: entity } = b.get(id) as { import_key: string };
	const device = f.remote.localDeviceId;
	const changes = deleted.match(/\{"op_id":[^{}]*\}/g)?.map((op) => JSON.parse(op));
	// Exactly these fields, and the Space's ID is the only one that names anything else.
	expect(changes).toEqual([
		{
			op_id: at,
			entity_type: "memory_item",
			entity_id: entity,
			op_type: "delete",
			payload_json: null,
			clock_rev: expect.any(Number),
			clock_updated_at: at,
			clock_device_id: device,
			device_id: device,
			created_at: at,
			scope_id: `personal:${b.actorId}`,
		},
	]);
	// The copy that arrived while it was shared goes with the deletion.
	expect(titles(f.client)).toEqual([]);
}, 60_000);

it("keeps a memory whose metadata alone holds an unknown visibility, in a shared Space", async () => {
	const { b, sync } = await devices("direct");
	b.db
		.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('**/Journal', ?, 900, 'test', '2026-01-01', '2026-01-01')`)
		.run(SCOPE);
	// The title has a space, so that no random encoded value in the traffic can spell it.
	const odd = save(b, "Odd one", "shared");
	save(b, "Plain", "shared");
	// What saving an unknown visibility used to leave behind: `shared` everywhere but the metadata.
	const set = `json_set(metadata_json, '$.visibility', 'secret')`;
	b.db.prepare(`UPDATE memory_items SET metadata_json = ${set} WHERE id = ?`).run(odd);
	b.db
		.prepare(`UPDATE replication_ops SET payload_json = json_set(payload_json,
			'$.metadata_json.visibility', 'secret') WHERE payload_json LIKE '%"Odd one"%'`)
		.run();

	const sent = [await sync(), await sync()].join();

	expect(sent).toContain("Plain");
	expect(sent).not.toContain("Odd one");
	expect(
		b.db.prepare("SELECT scope_id, visibility FROM memory_items WHERE id = ?").get(odd),
	).toEqual({ scope_id: SCOPE, visibility: "shared" });
	expect(b.get(odd)?.visibility).toBe("private");
}, 60_000);

it("never sends a memory saved as private, even one filed in a shared Space", async () => {
	const { b, sync } = await devices("direct");
	b.db
		.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
			created_at, updated_at) VALUES ('**/Journal', ?, 900, 'test', '2026-01-01', '2026-01-01')`)
		.run(SCOPE);
	const session = b.startSession({ cwd: join(dirname(b.dbPath), "Journal"), project: "Journal" });
	const remember = (visibility?: "private") =>
		b.rememberForUser(
			session,
			"decision",
			"Same title",
			"Same body",
			0.8,
			[],
			visibility && { visibility },
		);
	const shared = remember();
	await sync();
	const kept = remember("private");

	const sent = [await sync(), await sync()].join();

	expect(kept).not.toBe(shared);
	expect(b.get(kept)).toMatchObject({ visibility: "private" });
	const { import_key: key } = b.get(kept) as { import_key: string };
	b.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SCOPE, kept);
	expect([sent, await sync()].join()).not.toContain(key);
}, 60_000);
