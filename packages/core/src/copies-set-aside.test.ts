/*
 * What this device shows of a memory that it stores twice, once the person set one copy aside. The
 * copy's text and title have a word that nothing else has. It's searched for in every kind of read.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { setCopyAside } from "./copies-set-aside.js";
import { exportMemories, importMemories } from "./export-import.js";
import { localReadContext } from "./local-read-context.js";
import { dedupNearDuplicateMemories } from "./maintenance/dedup.js";
import { getMemoryArtifactReport } from "./maintenance/memory-artifact-report.js";
import { getMemoryRoleReport } from "./maintenance/memory-role-report.js";
import { listMemoryCopies } from "./memory-copies.js";
import { populateMemoryRefs } from "./ref-populate.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { sessionsWithUnreadableMemories } from "./session-reads.js";
import { MemoryStore } from "./store.js";
import { insertTestSession } from "./test-utils.js";

const NOW = "2026-12-25T10:00:00.000Z";
const LOCAL = "device-local";
const KEY = "memory:key";
const WORD = "quetzal";
const FILE = "src/deploy.ts";

let directory: string;
let store: MemoryStore;
let sessionId: number;
let used: number;
let aside: number;

const open = (name: string) =>
	new MemoryStore(join(directory, name), {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});

function openStore(name: string): MemoryStore {
	const first = open(name);
	recordTestLocalIdentity(first.db, LOCAL);
	first.close();
	const opened = open(name);
	for (const scopeId of ["space-home", "space-work"]) {
		opened.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
					membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'user', 'manual', 1, 'active', ?, ?)`)
			.run(scopeId, scopeId, NOW, NOW);
		opened.db
			.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
			.run(scopeId, LOCAL, NOW);
	}
	return opened;
}

function addCopy(scopeId: string, word: string, minute: number): number {
	const at = new Date(Date.parse(NOW) + minute * 60_000).toISOString();
	const id = store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, narrative, facts,
				concepts, files_modified, active, created_at, updated_at, metadata_json, import_key, rev,
				visibility, scope_id, origin_device_id, project)
			VALUES (?, 'discovery', ?, ?, ?, ?, ?, ?, 1, ?, ?, '{}', ?, 2, 'shared', ?, 'device-author',
				'proj')`)
		.run(
			sessionId,
			`Deploy steps ${word}`,
			`Deploy the service ${word}`,
			`Narrative ${word}`,
			JSON.stringify([`Fact ${word}`]),
			JSON.stringify(["deploy"]),
			JSON.stringify([FILE]),
			at,
			at,
			KEY,
			scopeId,
		).lastInsertRowid;
	populateMemoryRefs(store.db, Number(id), [], [FILE], ["deploy"]);
	return Number(id);
}

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-copies-set-aside-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = openStore("mem.sqlite");
	sessionId = insertTestSession(store.db);
	aside = addCopy("space-work", WORD, 0);
	used = addCopy("space-home", "heron", 1);
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const setAside = () => setCopyAside(store.db, aside, NOW);

/** Kinds of reads that show text. Each finds the copy as long as nobody set it aside. */
const READS: Record<string, () => unknown> = {
	get: () => store.get(aside),
	recent: () => store.recent(10),
	"recent by kind": () => store.recentByKinds(["discovery"], 10),
	search: () => store.search("deploy", 10),
	timeline: () => store.timeline("deploy", null, 5, 5),
	"timeline around it": () => store.timeline(null, aside, 5, 5),
	explain: () => store.explain("deploy", [aside], 10),
	pack: () => store.buildMemoryPack("deploy steps", 10),
	"pack trace": () => store.buildMemoryPackTrace("deploy steps", 10),
	"by file": () => store.findByFile(FILE),
	"by concept": () => store.findByConcept("deploy"),
};

describe("a copy that was set aside", () => {
	it.each(Object.entries(READS))("isn't in this read: %s", (_name, read) => {
		expect(JSON.stringify(read())).toContain(WORD);
		setAside();
		const shown = JSON.stringify(read()) ?? "";
		expect(shown).not.toContain(WORD);
	});

	it("isn't counted or named in the reports", () => {
		const role = () => getMemoryRoleReport(join(directory, "mem.sqlite")).totals;
		const artifacts = () => getMemoryArtifactReport(join(directory, "mem.sqlite")).totals;
		expect([role().memories, artifacts().memories]).toEqual([2, 2]);
		setAside();
		expect([role().memories, artifacts().memories]).toEqual([1, 1]);
	});

	it("leaves the row, the other copy and the access to its session as they are", () => {
		const rows = () => store.db.prepare("SELECT * FROM memory_items ORDER BY id").all();
		const before = rows();
		setAside();
		expect(rows()).toEqual(before);
		expect(store.get(used)?.title).toBe("Deploy steps heron");
		const sessions = store.db.prepare("SELECT id FROM sessions").pluck().all() as number[];
		expect(
			sessionsWithUnreadableMemories(store.db, localReadContext(store.db), sessions).size,
		).toBe(0);
	});

	it("can't be edited, and can still be forgotten by its ID", () => {
		setAside();
		expect(store.getForMutation(aside)).toBeNull();
		expect(store.canForgetMemory(aside)).toBe(true);
	});

	it("is in the list of copies, as set aside", () => {
		setAside();
		const [memory] = listMemoryCopies(store);
		expect(memory?.copies.map(({ id, state }) => [id, state])).toEqual([
			[aside, "set_aside"],
			[used, "live"],
		]);
	});

	it("is no reason to hide another memory as a near duplicate", () => {
		store.db
			.prepare("UPDATE memory_items SET session_id = ? WHERE id = ?")
			.run(insertTestSession(store.db), aside);
		store.db.prepare("UPDATE memory_items SET title = 'Same title', import_key = id").run();
		const planned = () => dedupNearDuplicateMemories(store.db, { dryRun: true });
		const before = JSON.stringify(planned());
		setAside();
		expect(JSON.stringify(planned())).not.toBe(before);
	});
});

describe("an export with a copy that was set aside", () => {
	const exported = () =>
		exportMemories({ dbPath: join(directory, "mem.sqlite"), allProjects: true });
	const imported = (payload: ReturnType<typeof exported>) => {
		const target = openStore("target.sqlite");
		target.close();
		const file = join(directory, "export.json");
		writeFileSync(file, JSON.stringify(payload));
		importMemories(JSON.parse(readFileSync(file, "utf8")), {
			dbPath: join(directory, "target.sqlite"),
		});
		const again = open("target.sqlite");
		const titles = again.recent(10).map(({ title }) => title);
		again.close();
		return titles;
	};

	it("has both copies, the marked one last, and an import takes the one in use", () => {
		setAside();
		const payload = exported();
		expect(
			payload.memory_items.map(({ id, set_aside_on_exporting_device }) => [
				id,
				set_aside_on_exporting_device,
			]),
		).toEqual([
			[used, undefined],
			[aside, true],
		]);
		expect(imported(payload)).toEqual(["Deploy steps heron"]);
	});

	it("brings the marked copy when the file has no other one", () => {
		setAside();
		const payload = exported();
		payload.memory_items = payload.memory_items.filter(({ id }) => id === aside);
		expect(imported(payload)).toEqual([`Deploy steps ${WORD}`]);
	});
});
