/* What a folder's stored Space (`project_scope_mappings`) decides today, before editing it is
 * offered again. Saving and removing one are refused (project-mapping-refusal.test.ts), so these
 * tests write the rows an edit would leave and record what the next capture, stored memories and
 * recipients do. They describe the behavior; they don't say it is what a restored edit should do. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { exportMemories, importMemories } from "./export-import.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "./project.js";
import {
	type DeviceSpec,
	openDevice,
	PEERS,
	runSteps,
} from "./project-move-recipients-test-fixtures.js";
import type { MemoryStore } from "./store.js";

const REMOTE = "https://example.test/site/Alpha.git";
const FOLDER = "/work/site/alpha";
const LOCAL = "local-default";
const TEAM = "team";

type Device = Awaited<ReturnType<typeof openDevice>>;
type Mapping = Partial<Parameters<typeof seedEarlierProjectMapping>[1]>;
let root: string;
const opened: Device[] = [];

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	root = mkdtempSync(join(tmpdir(), "codemem-folder-default-"));
});
afterEach(() => {
	for (const { store } of opened.splice(0)) store.close();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** `space` has a coordinator that records Alpha and Beta in Team. `paired` has none. */
async function open(link: DeviceSpec["link"], name: string = link): Promise<Device> {
	const dir = join(root, name);
	mkdirSync(dir);
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	const device = await openDevice({ id: "author", link, dir });
	opened.push(device);
	return device;
}

function map({ db }: MemoryStore, folder: string | null, scopeId: string, more: Mapping = {}) {
	return seedEarlierProjectMapping(db, {
		workspaceIdentity: folder,
		projectPattern: folder ?? "/work/*",
		scopeId,
		...more,
	});
}

function unmap({ db }: MemoryStore, id: number): void {
	db.prepare("DELETE FROM project_scope_mappings WHERE id = ?").run(id);
}

/** A session in the folder, which recorded its repository at capture unless `remote` is null. */
function session(
	store: MemoryStore,
	{ project = "Alpha", cwd = FOLDER, remote = REMOTE as string | null } = {},
): number {
	const id = store.startSession({ project, cwd, user: "synthetic" });
	const metadata = remote ? { [REPOSITORY_IDENTITY_METADATA_KEY]: remote } : {};
	store.db
		.prepare("UPDATE sessions SET git_remote = ?, metadata_json = ? WHERE id = ?")
		.run(remote, JSON.stringify(metadata), id);
	return id;
}

function capture(store: MemoryStore, sessionId: number, title: string): number {
	return store.remember(sessionId, "discovery", title, `${title} body`, 0.8, [], {
		visibility: "shared",
	});
}

function memory({ db }: MemoryStore, title: string) {
	return db
		.prepare("SELECT id, scope_id AS scopeId, project, rev FROM memory_items WHERE title = ?")
		.get(title) as { id: number; scopeId: string | null; project: string | null; rev: number };
}

async function recipients(device: Device, title: string): Promise<string> {
	const [report] = await runSteps(device, [{ do: "report" }]);
	return PEERS.filter((peer) =>
		report?.offers[peer]?.snapshot.some(
			(item) => JSON.parse(item.payload_json ?? "{}").title === title,
		),
	).join("");
}

describe("the next capture in a folder without a coordinator", () => {
	it("takes the next mapping when the winning one goes, and leaves stored memories alone", async () => {
		// Arrange: one session, and its mappings listed from the one that wins to the one that loses.
		const { store } = await open("paired");
		const sessionId = session(store);
		const newer = { now: "2026-06-01T00:00:00Z" };
		const winners: Array<[string, number]> = [
			["repository", map(store, REMOTE, "repository")],
			["folder", map(store, FOLDER, "folder")],
			["priority", map(store, null, "priority", { priority: 9 })],
			["narrow", map(store, null, "narrow", { projectPattern: "/work/site/*" })],
			["newer", map(store, null, "newer", newer)],
			["later-id", map(store, null, "earlier-id")],
		];
		const last = map(store, null, "later-id");

		// Act: capture, take the winner away, and capture again in the same session.
		const filed = winners.map(([title, id], index) => {
			capture(store, sessionId, title);
			unmap(store, index === winners.length - 1 ? last : id);
			return memory(store, title);
		});
		capture(store, sessionId, "remaining");
		unmap(store, winners.at(-1)?.[1] ?? 0);
		capture(store, sessionId, "unmapped");

		// Assert
		expect(filed.map(({ scopeId }) => scopeId)).toEqual(winners.map(([title]) => title));
		expect(memory(store, "remaining").scopeId).toBe("earlier-id");
		expect(memory(store, "unmapped").scopeId).toBe(LOCAL);
		expect(winners.map(([title]) => memory(store, title))).toEqual(filed);
	});

	it("keeps the session's Project name whatever name the mapping has", async () => {
		const { store } = await open("paired");
		map(store, FOLDER, LOCAL, { projectPattern: "Beta" });

		capture(store, session(store), "quartz");

		expect(memory(store, "quartz")).toMatchObject({ project: "Alpha", scopeId: LOCAL });
	});

	it("ignores every mapping of a repository whose worktrees are mapped to different Spaces", async () => {
		const { store } = await open("paired");
		const other = "/elsewhere/feature";
		map(store, FOLDER, "folder");
		capture(store, session(store), "before");
		capture(store, session(store, { cwd: other }), "sibling");

		map(store, other, "other");
		capture(store, session(store), "after");

		expect(["before", "sibling", "after"].map((title) => memory(store, title).scopeId)).toEqual([
			"folder",
			"folder",
			LOCAL,
		]);
	});

	it("changes who receives the next capture when a folder leaves this device's own Space", async () => {
		const device = await open("paired");
		const { store } = device;
		const sessionId = session(store);
		capture(store, sessionId, "quartz");

		map(store, FOLDER, "folder");
		capture(store, sessionId, "willow");

		expect(await recipients(device, "quartz")).toBe("ACD");
		expect(await recipients(device, "willow")).toBe("");
	});
});

describe("the next capture in a folder with a coordinator", () => {
	it.each([
		{ project: "Alpha", mapped: LOCAL, scopeId: TEAM, peers: "ACD" },
		{ project: "Unrecorded", mapped: TEAM, scopeId: LOCAL, peers: "" },
	])(
		"files $project by its Project record, not by a mapping to $mapped",
		async ({ project, mapped, scopeId, peers }) => {
			const device = await open("space");
			map(device.store, FOLDER, mapped, { priority: 9 });

			capture(device.store, session(device.store, { project }), "quartz");

			expect(memory(device.store, "quartz").scopeId).toBe(scopeId);
			expect(await recipients(device, "quartz")).toBe(peers);
		},
	);
});

describe("a memory that has no Space yet, with a coordinator", () => {
	const mapped = [
		{ mapping: "the folder's mapping", scopeId: TEAM },
		{ mapping: "this device's own Space without a mapping", scopeId: null },
	];

	it.each(mapped)("takes $mapping when it arrives by a file import", async ({ scopeId }) => {
		// Arrange: an export from before memories carried a Space.
		const source = await open("paired");
		capture(source.store, session(source.store), "quartz");
		const keys = { dbPath: source.store.dbPath, keysDir: source.keysDir };
		const payload = exportMemories({ ...keys, allProjects: true });
		for (const item of payload.memory_items) delete item.scope_id;
		const device = await open("space");
		if (scopeId) map(device.store, FOLDER, scopeId);

		// Act
		importMemories(payload, { dbPath: device.store.dbPath, keysDir: device.keysDir });

		// Assert
		expect(memory(device.store, "quartz").scopeId).toBe(scopeId ?? LOCAL);
	});

	it.each(mapped)(
		"takes $mapping when sync first records an older private one",
		async ({ scopeId }) => {
			const device = await open("space");
			const { store } = device;
			const id = capture(store, session(store), "quartz");
			store.db
				.prepare("UPDATE memory_items SET scope_id = NULL, visibility = 'private' WHERE id = ?")
				.run(id);
			store.db.prepare("DELETE FROM replication_ops").run();
			if (scopeId) map(store, FOLDER, scopeId);

			await runSteps(device, [{ do: "backfill", by: "full" }]);

			expect(memory(store, "quartz").scopeId).toBe(scopeId ?? LOCAL);
			expect(await recipients(device, "quartz")).toBe("");
		},
	);
});
