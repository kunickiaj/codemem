/* With a coordinator, a shared memory can sit in a Space that its Project has no matching record
 * for, such as one shared before an upgrade from 0.51. A new correction to it is refused. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { authorityId } from "./scope-membership-cache.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import {
	filterReplicationOpsForSyncWithStatus,
	loadReplicationOpsSince,
} from "./sync-replication.js";

vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-a";
const LOCAL = "device-local";
const PEER = "device-peer";
const SPACE = "space-a";
const OTHER_SPACE = "space-b";
const REFUSED = "project confirmation required";
const remoteOf = (project: string) => `example.test/team/${project}`;

let dir: string;
let store: MemoryStore;
let id: number;

function useConfig(config: Record<string, unknown>) {
	const path = join(dir, `config-${Math.random().toString(16).slice(2)}.json`);
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

/** A shared memory as 0.51 left it: in the Space, with only its session's repository identity. */
function earlierMemory(project: string): number {
	const session = store.startSession({ cwd: `/fixture/${project}`, project });
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run(
			toJson({ [REPOSITORY_IDENTITY_METADATA_KEY]: `https://${remoteOf(project)}.git` }),
			session,
		);
	const memoryId = store.remember(session, "discovery", `Build ${project}`, "Use oldtool.", 0.8, [
		project,
	]);
	store.updateMemoryVisibility(memoryId, "shared");
	store.db
		.prepare(`UPDATE memory_items SET scope_id = ?,
			metadata_json = json_remove(metadata_json, '$.project_name_source') WHERE id = ?`)
		.run(SPACE, memoryId);
	return memoryId;
}

/** A successful lookup that returns these records, each approving its Project's own remote. */
const lookUp = (records: Record<string, string>, approve = true) =>
	confirmTestProjectSpaces(store.db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records,
		approvedRemotes: approve
			? Object.fromEntries(Object.keys(records).map((project) => [project, [remoteOf(project)]]))
			: {},
	});

const failLookUp = () =>
	refreshProjectSpaceCache(
		store.db,
		{ coordinatorId: authorityId(COORDINATOR), groupId: GROUP },
		async () => {
			throw new Error("coordinator unreachable");
		},
	);

function draft(memoryId = id) {
	const { body, revision, visibility, audience } = store.memoryCorrectionForUser(memoryId);
	const edit = { body, revision, visibility, audienceToken: audience?.token };
	return { audience, edit: { ...edit, start: 4, end: 11, replacement: "newtool" } };
}

/** Requires a refusal that wrote no row, not even one that was rolled back. */
function expectRefused(edit: ReturnType<typeof draft>["edit"]) {
	const writes = () => store.db.prepare("SELECT total_changes()").pluck().get();
	const [stored, before] = [store.db.serialize(), writes()];
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow(REFUSED);
	expect(writes()).toBe(before);
	expect(store.db.serialize().equals(stored)).toBe(true);
}

/** The memory revisions the peer gets on its next sync, and those held back for a retry. */
function nextSync() {
	const [ops] = loadReplicationOpsSince(store.db, null, 100, LOCAL, SPACE);
	const held: number[] = [];
	const [sent] = filterReplicationOpsForSyncWithStatus(store.db, ops, PEER, {
		localDeviceId: LOCAL,
		onProjectMoveHeld: (op) => held.push(op.clock_rev),
	});
	return { sent: sent.map((op) => op.clock_rev), held };
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-correction-record-"));
	useConfig({});
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	store = new MemoryStore(":memory:", {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, LOCAL);
	for (const [scopeId, label] of [
		[SPACE, "Garden"],
		[OTHER_SPACE, "Orchard"],
	]) {
		store.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, created_at, updated_at)
				VALUES (?, ?, 'team', 'coordinator', 'server', ?, 'now', 'now')`)
			.run(scopeId, label, GROUP);
		for (const device of [LOCAL, PEER])
			store.db
				.prepare("INSERT INTO scope_memberships(scope_id, device_id, updated_at) VALUES (?, ?, ?)")
				.run(scopeId, device, "now");
	}
	store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id, public_key, claimed_local_actor, created_at)
			VALUES (?, ?, 0, 'now')`)
		.run(PEER, CANONICAL_PUBLIC_KEY);
	await refreshTestScopeRows(store.db, {}, { now: new Date(), keysDir: join(dir, "keys") });
	id = earlierMemory("garden");
	useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

describe("a shared memory that no Project record matches", () => {
	it.each<[string, () => unknown]>([
		["before the first lookup", () => {}],
		["when the first lookup fails", failLookUp],
		["when the lookup finds no records", () => lookUp({})],
		["when only another Project has a record", () => lookUp({ orchard: SPACE })],
		["when the record names another Space", () => lookUp({ garden: OTHER_SPACE })],
		["when the record does not approve its remote", () => lookUp({ garden: SPACE }, false)],
		[
			"when a record names its Space but it has no recorded remote",
			() => {
				store.db.exec("UPDATE sessions SET metadata_json = NULL");
				return lookUp({ garden: SPACE });
			},
		],
	])("shows the preview and refuses the correction %s", async (_, prepare) => {
		await prepare();
		const { audience, edit } = draft();
		expect(audience).toMatchObject({
			space: "Garden",
			devices: 1,
			held: true,
			needsProjectConfirmation: true,
		});
		expectRefused(edit);
		expect(draft().edit).toEqual(edit);
	});

	it("refuses a stale preview whose audience looks unchanged", async () => {
		await lookUp({ garden: SPACE });
		await failLookUp();
		const reviewed = draft();
		expect(reviewed.audience).toMatchObject({ held: true, needsProjectConfirmation: false });
		await lookUp({});
		expect(draft().edit).toEqual(reviewed.edit);
		expectRefused(reviewed.edit);
	});

	it("accepts the retry once a first record names the same Space, and sends it", async () => {
		await lookUp({});
		expectRefused(draft().edit);
		await lookUp({ garden: SPACE });
		const { audience, edit } = draft();
		expect(audience).toMatchObject({ held: false, needsProjectConfirmation: false });
		const saved = store.memoryCorrectionForUser(id, edit);
		expect(saved.body).toBe("Use newtool.");
		expect(nextSync()).toEqual({ sent: [saved.revision], held: [] });
	});
});

describe("corrections the restriction leaves alone", () => {
	it("saves while a lookup fails if the known record matches the memory, and sends it later", async () => {
		await lookUp({ garden: SPACE });
		await failLookUp();
		const { audience, edit } = draft();
		expect(audience).toMatchObject({ held: true, needsProjectConfirmation: false });
		const { revision } = store.memoryCorrectionForUser(id, edit);
		expect(nextSync()).toEqual({ sent: [], held: [revision] });
		await lookUp({ garden: SPACE });
		expect(nextSync()).toEqual({ sent: [revision], held: [] });
	});

	it("saves in another Project whose record matches its memory", async () => {
		const confirmed = earlierMemory("orchard");
		await lookUp({ orchard: SPACE });
		expect(draft(confirmed).audience).toMatchObject({ needsProjectConfirmation: false });
		expect(store.memoryCorrectionForUser(confirmed, draft(confirmed).edit).body).toBe(
			"Use newtool.",
		);
		expectRefused(draft().edit);
	});

	it.each<[string, () => unknown]>([
		["a private memory", () => store.updateMemoryVisibilityForUser(id, "private")],
		["a device without a coordinator", () => useConfig({})],
		[
			"a memory in Local only",
			() => store.db.exec("UPDATE memory_items SET scope_id = 'local-default'"),
		],
		[
			"a memory shared before Spaces",
			() => store.db.exec("UPDATE memory_items SET scope_id = 'legacy-shared-review'"),
		],
		[
			"a Space no coordinator manages",
			() =>
				store.db.exec(`INSERT INTO replication_scopes
					(scope_id, label, authority_type, created_at, updated_at)
					VALUES ('space-manual', 'Review', 'manual', 'now', 'now');
					INSERT INTO scope_memberships(scope_id, device_id, updated_at)
					VALUES ('space-manual', 'device-local', 'now');
					UPDATE memory_items SET scope_id = 'space-manual'`),
		],
	])("saves for %s", async (_, prepare) => {
		await lookUp({});
		prepare();
		const { audience, edit } = draft();
		expect(audience?.needsProjectConfirmation ?? false).toBe(false);
		expect(store.memoryCorrectionForUser(id, edit).revision).toBe(edit.revision + 1);
	});

	it("still forgets the memory", async () => {
		await lookUp({});
		expect(store.forgetForUser(id)).toBe(true);
	});

	it("still hides the memory when this device leaves the Space", async () => {
		await lookUp({});
		const { edit } = draft();
		store.db
			.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?")
			.run(LOCAL);
		expect(() => draft()).toThrow("memory not found");
		expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
	});
});
