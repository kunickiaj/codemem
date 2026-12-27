/* What `maintenance project rename`, `normalize` and `relabel` do to stored rows and to the devices
 * that receive them, against docs/adr/0011. No store can prove who was approved to receive a memory,
 * so a change to any stored name is refused, and the labels in a dispute stay as evidence. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { connect, type Database, MemoryStore } from "@codemem/core";
import type { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DeviceSpec,
	openDevice,
	PEERS,
	type Report,
	runSteps,
	type Step,
} from "../../../core/src/project-move-recipients-test-fixtures.js";
import { createProjectNormalizeCommand, createProjectRenameCommand } from "./db.js";
import { createProjectRelabelCommand } from "./project-relabel.js";

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal<typeof import("@clack/prompts")>()),
	intro: vi.fn(),
	outro: vi.fn(),
}));

const REASON =
	"codemem can't confirm that the same devices would keep receiving these memories. No memories changed.";
const REPORT: Step = { do: "report" };
const CAPTURE: Step = { do: "capture", title: "quartz", project: "Alpha" };
const REMOTE = "https://example.test/site/Alpha.git";

let root: string;
let dbPath: string;

/** Commands and stores use this directory's database and config from here on. */
function useDirectory(name: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	dbPath = join(dir, "mem.sqlite");
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	return dir;
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "codemem-project-names-"));
	writeFileSync(join(useDirectory("alone"), "config.json"), "{}");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
});

afterEach(() => {
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

/** Runs a command as the CLI does and returns its exit code and what it showed. */
async function run(command: Command, ...args: string[]) {
	const shown = {
		error: [] as string[],
		warn: [] as string[],
		info: [] as string[],
		message: [] as string[],
	};
	const spies = (["error", "warn", "info", "message"] as const).map((level) =>
		vi.spyOn(p.log, level).mockImplementation((text?: string | string[]) => {
			shown[level].push(String(text));
		}),
	);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const outro = vi.mocked(p.outro).mockClear();
	process.exitCode = undefined;
	await command.parseAsync([...args, "--db-path", dbPath], { from: "user" });
	const json = log.mock.calls.map(([text]) => JSON.parse(String(text)) as unknown).at(0);
	for (const spy of [...spies, log]) spy.mockRestore();
	return { ...shown, json, outro: outro.mock.calls.at(0)?.[0], code: process.exitCode };
}

const rename = (from: string, to: string, ...flags: string[]) =>
	run(createProjectRenameCommand(), from, to, ...flags);
const normalize = (...flags: string[]) => run(createProjectNormalizeCommand(), ...flags);
const relabel = (...flags: string[]) => run(createProjectRelabelCommand(), ...flags);

function read<T>(query: (db: Database) => T): T {
	const db = connect(dbPath);
	try {
		return query(db);
	} finally {
		db.close();
	}
}

/** Compares every stored byte, so opening the store can't repair or migrate it unnoticed either. */
async function withoutWrites<T>(work: () => Promise<T>): Promise<T> {
	const before = read((db) => db.serialize());
	const result = await work();
	expect(read((db) => db.serialize()).equals(before)).toBe(true);
	return result;
}

/** The preview says the change would be refused, --apply refuses it, and neither writes. */
async function expectRefused(
	change: (...flags: string[]) => ReturnType<typeof run>,
	selection: string,
): Promise<Awaited<ReturnType<typeof run>>> {
	const message = `Can't ${selection}: ${REASON}`;
	const preview = await withoutWrites(() => change());
	expect(preview).toMatchObject({ error: [], warn: [message], code: undefined });
	expect(preview.outro).toBe("Preview only. --apply refuses this change.");
	const applied = await withoutWrites(() => change("--apply"));
	// Nothing about the rows that stood in the way, such as how many there are.
	expect(applied).toMatchObject({ error: [message], warn: [], info: [], message: [], code: 1 });
	expect(applied.outro).toBeUndefined();
	return preview;
}

async function expectNoChange(change: () => ReturnType<typeof run>): Promise<void> {
	const answer = await withoutWrites(change);
	expect(answer).toMatchObject({ error: [], warn: [], code: undefined });
	expect(answer.outro).toBe("This request changes no stored names.");
}

function seed(work: (store: MemoryStore) => void): void {
	const store = new MemoryStore(dbPath);
	try {
		work(store);
	} finally {
		store.close();
	}
}

/** A session with one memory, each under its own name as an earlier rename could leave them. */
function addLabels(store: MemoryStore, session: string, memory: string | null): number {
	const id = store.startSession({ project: session, cwd: "" });
	const memoryId = store.remember(id, "discovery", `${session} ${memory}`, "body");
	store.db.prepare("UPDATE memory_items SET project = ? WHERE id = ?").run(memory, memoryId);
	return id;
}

const labels = () =>
	read((db) =>
		db
			.prepare(`SELECT s.project AS session, m.project AS memory, m.rev FROM sessions s
				LEFT JOIN memory_items m ON m.session_id = s.id ORDER BY s.id, m.id`)
			.raw()
			.all(),
	);

describe("with labels that disagree, on a device with no peers", () => {
	it.each([
		["a path on the session", "/work/Alpha", "Alpha"],
		["a path on the memory", "Alpha", "/work/Alpha"],
		["another Project on the memory", "/work/Alpha", "Beta"],
		["no name on the memory", "/work/Alpha", null],
	])("keeps %s", async (_, session, memory) => {
		seed((store) => {
			addLabels(store, session, memory);
			addLabels(store, "Gamma", "Gamma");
		});
		const before = labels();

		// Each of these would settle or change the dispute, and the first two would align it.
		if (session.includes("/")) {
			await expectRefused(normalize, "shorten Project paths to directory names");
			await expectRefused((...flags) => rename("Alpha", "Alpha", ...flags), "rename Alpha → Alpha");
		}
		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");

		expect(labels()).toEqual(before);
		expect(before).toEqual([
			[session, memory, 1],
			["Gamma", "Gamma", 1],
		]);
	});

	it.each([
		["the session", "alpha-worktree", "Alpha"],
		["the memory", "Alpha", "alpha-worktree"],
	])("keeps a folder name on %s that relabel would align", async (_, session, memory) => {
		seed((store) => {
			const id = addLabels(store, session, memory);
			store.db
				.prepare("UPDATE sessions SET cwd = '/work/alpha-worktree', metadata_json = ? WHERE id = ?")
				.run(JSON.stringify({ codemem_repository_identity: REMOTE }), id);
			store.db.prepare("UPDATE memory_items SET visibility = 'private'").run();
		});

		await expectRefused(relabel, "rename Projects to their Git remote's name");

		expect(labels()).toEqual([[session, memory, 1]]);
	});
});

describe("without proof of who was approved", () => {
	/** What the store shows of its past. The answer must not depend on it, or reveal it. */
	it.each<[string, (db: Database) => void]>([
		["nothing about sharing", () => {}],
		[
			"a pairing",
			(db) => db.exec("INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', 'now')"),
		],
		[
			"a removed pairing",
			(db) => {
				db.exec("INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', 'now')");
				db.exec("DELETE FROM sync_peers");
			},
		],
		[
			"a removed pairing whose trace is gone, as after a restore",
			(db) => {
				db.exec("INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', 'now')");
				db.exec("DELETE FROM sync_peers; DELETE FROM peer_project_filter_retention");
			},
		],
	])("refuses the same way when the store shows %s", async (_, arrange) => {
		seed((store) => {
			store.startSession({ project: "Alpha", cwd: "" });
			arrange(store.db);
		});

		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");
		await expectRefused((...flags) => rename("Alpha", "", ...flags), "rename Alpha → ");
	});

	it("refuses a pending capture's name, and all of a selection that is partly right", async () => {
		seed((store) => {
			addLabels(store, "Alpha", "Alpha");
			addLabels(store, "/work/Alpha", "/work/Alpha");
			addLabels(store, "/work/Alpha", "/work/Alpha");
			store.recordRawEvent({
				opencodeSessionId: "raw",
				eventId: "event",
				eventType: "user_prompt",
				payload: { type: "user_prompt", prompt_text: "fixture" },
				tsWallMs: 1_767_225_600_000,
			});
			store.db.exec("UPDATE raw_event_sessions SET project = '/work/Beta'");
		});

		const paths = await expectRefused(normalize, "shorten Project paths to directory names");
		const same = await expectRefused(
			(...flags) => rename("Alpha", "Alpha", ...flags),
			"rename Alpha → Alpha",
		);
		const raw = await expectRefused(
			(...flags) => rename("Beta", "Beta", ...flags),
			"rename Beta → Beta",
		);

		expect(paths.info).toContain("Sessions to update: 2\nRaw event sessions to update: 1");
		expect(paths.message).toEqual(["  /work/Alpha → Alpha", "  /work/Beta → Beta"]);
		expect(same.info).toContain("Sessions: 2\nRaw event sessions: 0");
		expect(raw.info).toContain("Sessions: 0\nRaw event sessions: 1");
	});

	it("doesn't create a missing store", async () => {
		const requests = [
			() => rename("Alpha", "Beta", "--apply"),
			() => normalize("--apply"),
			() => relabel("--apply"),
		];
		for (const request of requests) {
			expect(await request()).toMatchObject({ error: [expect.any(String)], code: 1 });
			expect(existsSync(dbPath)).toBe(false);
		}
	});

	it("doesn't open an older store for writing", async () => {
		seed(({ db }) => {
			db.exec("INSERT INTO sessions(started_at, project) VALUES ('now', 'Alpha')");
			db.exec("DELETE FROM schema_migrations WHERE id = (SELECT MAX(id) FROM schema_migrations)");
		});

		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");
		await expectNoChange(() => rename("Absent", "Beta", "--apply"));
		await expectNoChange(() => relabel("--apply"));
	});
});

describe("on a device that shares", () => {
	async function onDevice<T>(
		{ id, link, directory = id }: Pick<DeviceSpec, "id" | "link"> & { directory?: string },
		work: (device: Awaited<ReturnType<typeof openDevice>>) => T,
	) {
		const device = await openDevice({ id, dir: useDirectory(directory), link });
		try {
			return await work(device);
		} finally {
			device.store.close();
		}
	}

	/** The device's memories and what it hands every peer, which a refusal must not change. */
	const report = (device: Parameters<typeof onDevice>[0], steps: Step[] = []) =>
		onDevice(device, async (opened) => {
			const [found] = await runSteps(opened, [...steps, REPORT]);
			if (!found) throw new Error("No report");
			return found;
		});

	const offeredTo = (found: Report, route: "ops" | "snapshot") =>
		PEERS.filter((peer) => found.offers[peer]?.[route].length).join("");

	it.each(["space", "paired"] as const)("keeps every offer when it refuses (%s)", async (link) => {
		const author = { id: "author", link } as const;
		const before = await report(author, [CAPTURE]);
		// C has no filter. A includes Alpha, D excludes Beta, B includes Beta and E excludes Alpha.
		expect([offeredTo(before, "ops"), offeredTo(before, "snapshot")]).toEqual(["ACD", "ACD"]);

		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");

		expect(await report(author)).toEqual(before);
	});

	it.each(["space", "paired"] as const)(
		"keeps offers chosen by a whole path (%s)",
		async (link) => {
			const author = { id: "author", link } as const;
			await report(author, [CAPTURE]);
			read((db) => {
				db.exec("UPDATE sessions SET project = '/work/Alpha'");
				db.exec("UPDATE memory_items SET project = '/work/Alpha'");
				// C received only the path before, and E would start to receive the directory name.
				const filter = db.prepare(
					"UPDATE sync_peers SET projects_include_json = ?, projects_exclude_json = ? WHERE peer_device_id = ?",
				);
				filter.run('["/work/Alpha"]', "[]", "C");
				filter.run("[]", '["/work/Alpha"]', "E");
			});
			const before = await report(author);

			await expectRefused(normalize, "shorten Project paths to directory names");
			await expectRefused((...flags) => rename("Alpha", "Alpha", ...flags), "rename Alpha → Alpha");

			expect(await report(author)).toEqual(before);
		},
	);

	it("keeps a bootstrapped session that also holds this device's own memory", async () => {
		const { offers } = await report({ id: "author", link: "space" }, [CAPTURE]);
		const receiver = { id: "C", link: "space" } as const;
		const before = await report(receiver, [
			{ do: "replace", from: "author", items: offers.C?.snapshot ?? [] },
			{ do: "capture", title: "ember", beside: "quartz" },
		]);
		expect(before.held).toMatchObject({
			quartz: { writtenHere: false, sessionLabel: "Alpha" },
			ember: { writtenHere: true, sessionLabel: "Alpha" },
		});

		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");

		expect(await report(receiver)).toEqual(before);
	});

	it("keeps a bootstrapped copy that names this device as its writer", async () => {
		const { offers } = await report({ id: "author", link: "space" }, [CAPTURE]);
		const restored = { id: "author", link: "space", directory: "restored" } as const;
		const before = await report(restored, [
			{ do: "confirm own", device: "C" },
			{ do: "replace", from: "C", items: offers.C?.snapshot ?? [] },
		]);
		expect(before.held.quartz).toMatchObject({ writtenHere: false, sessionLabel: "Alpha" });
		expect(
			read((db) => db.prepare("SELECT origin_device_id FROM memory_items").pluck().all()),
		).toEqual(["author"]);

		await expectRefused((...flags) => rename("Alpha", "Beta", ...flags), "rename Alpha → Beta");

		expect(await report(restored)).toEqual(before);
	});

	it("keeps a Local only session out of the Space that its remote's name files into", async () => {
		const author = { id: "author", link: "space" } as const;
		const session = await onDevice(author, ({ store }) => {
			const cwd = "/work/alpha-worktree";
			const id = store.startSession({ project: "alpha-worktree", cwd, gitRemote: REMOTE });
			store.db
				.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
				.run(JSON.stringify({ codemem_repository_identity: REMOTE }), id);
			store.remember(id, "discovery", "topaz", "topaz body");
			return id;
		});

		await expectRefused(relabel, "rename Projects to their Git remote's name");

		await onDevice(author, ({ store }) => store.remember(session, "discovery", "later", "body"));
		expect(
			read((db) => db.prepare("SELECT title, project, scope_id FROM memory_items").raw().all()),
		).toEqual([
			["topaz", "alpha-worktree", "local-default"],
			["later", "alpha-worktree", "local-default"],
		]);
	});

	it("accepts a request that changes no name", async () => {
		await report({ id: "author", link: "space" }, [CAPTURE]);
		for (const flags of [[], ["--apply"]]) {
			await expectNoChange(() => rename("Alpha", "Alpha", ...flags));
			await expectNoChange(() => rename("Absent", "Beta", ...flags));
			await expectNoChange(() => normalize(...flags));
			await expectNoChange(() => relabel(...flags));
		}
	});
});

it("answers relabel --json with the same refusal and leaves the names it already kept", async () => {
	seed((store) => {
		for (const project of ["alpha-worktree", "Chosen"]) {
			addLabels(store, project, project);
		}
		store.db.exec(`UPDATE sessions SET cwd = '/work/alpha-worktree',
			metadata_json = '{"codemem_repository_identity":"${REMOTE}"}'`);
		store.db.exec("UPDATE memory_items SET visibility = 'private'");
	});
	const refusal = {
		error: "project_change_unavailable",
		message: `Can't rename Projects to their Git remote's name: ${REASON}`,
	};

	const preview = await withoutWrites(() => relabel("--json"));
	expect(preview).toMatchObject({ code: undefined, error: [], warn: [] });
	expect(preview.json).toEqual({
		applied: false,
		changes: [{ from: "alpha-worktree", to: "Alpha", memoryCount: 1 }],
		skipped: [{ from: "Chosen", to: "Alpha", memoryCount: 1, reason: "named_on_purpose" }],
		refusal,
	});

	const applied = await withoutWrites(() => relabel("--json", "--apply"));
	expect(applied).toMatchObject({ code: 1, json: refusal });

	read((db) => db.exec("DELETE FROM memory_items WHERE project = 'alpha-worktree'"));
	const kept = await withoutWrites(() => relabel("--json", "--apply"));
	expect(kept).toMatchObject({ code: undefined, json: { applied: true, changes: [] } });
	expect(kept.json).toHaveProperty("refusal", null);
});
