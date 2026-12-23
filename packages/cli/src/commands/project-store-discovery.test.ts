/* Which store `maintenance project rename`, `normalize` and `relabel` read when no path is given and
 * an older install left its store in the home directory. Reading must leave every store in place. */
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import * as p from "@clack/prompts";
import type { Command } from "commander";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { isolateTestProcess } from "../../../core/src/test-process-isolation.js";

vi.mock("@clack/prompts", async (importOriginal) => ({
	...(await importOriginal<typeof import("@clack/prompts")>()),
	intro: vi.fn(),
	outro: vi.fn(),
}));

/** This process's temporary home. The process removes it on exit, so nothing here deletes a file. */
const PROCESS_HOME = isolateTestProcess();
const MISSING = /unable to open database|directory does not exist|ENOTDIR/;
/** Files that only look like codemem's, which every test must leave alone. */
const UNRELATED = [".codemem-extra", ".opencode-mem-old", "other-note"];

/** Codemem picks its default paths when it loads, so each test loads it again under its own home. */
async function loadUnder(home: string) {
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.resetModules();
	const core = await import("@codemem/core");
	for (const path of [homedir(), core.DEFAULT_DB_PATH]) {
		if (!resolve(path).startsWith(`${PROCESS_HOME}${sep}`)) {
			throw new Error(`${path} is outside this test process's home`);
		}
	}
	const { createProjectNormalizeCommand, createProjectRenameCommand } = await import("./db.js");
	const { createProjectRelabelCommand } = await import("./project-relabel.js");
	return {
		...core,
		createProjectNormalizeCommand,
		createProjectRenameCommand,
		createProjectRelabelCommand,
	};
}

const homes: string[] = [];
let HOME: string;
let FIRST: string;
let SECOND: string;
let OTHER: string;
let codemem: Awaited<ReturnType<typeof loadUnder>>;

beforeEach(async () => {
	vi.stubEnv("CODEMEM_DB", undefined);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	HOME = mkdtempSync(join(PROCESS_HOME, "stores-"));
	homes.push(HOME);
	for (const name of UNRELATED) writeFileSync(join(HOME, name), name);
	FIRST = join(HOME, ".codemem.sqlite");
	SECOND = join(HOME, ".opencode-mem.sqlite");
	OTHER = join(HOME, "other", "mem.sqlite");
	codemem = await loadUnder(HOME);
});

afterEach(() => {
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

afterAll(() => {
	for (const home of homes) expect(readdirSync(home)).toEqual(expect.arrayContaining(UNRELATED));
});

/** Every path and its bytes. SQLite adds the sidecars itself when it reads a WAL store. */
const storedFiles = () =>
	(readdirSync(HOME, { recursive: true }) as string[])
		.filter((path) => !/-(wal|shm)$/.test(path))
		.sort()
		.map((path) => {
			try {
				return [path, readFileSync(join(HOME, path)).toString("base64")];
			} catch (error) {
				return [path, (error as NodeJS.ErrnoException).code];
			}
		});

/** A store that names itself in what each command shows. */
function seed(path: string, name: string): void {
	const store = new codemem.MemoryStore(path);
	try {
		const id = store.startSession({ project: `/work/app-${name}`, cwd: `/work/app-${name}` });
		store.remember(id, "discovery", "title", "body");
		store.db.prepare("UPDATE memory_items SET visibility = 'private'").run();
		store.db
			.prepare("UPDATE sessions SET metadata_json = ?")
			.run('{"codemem_repository_identity":"https://example.test/team/app.git"}');
	} finally {
		store.close();
	}
}

async function run(command: Command, args: string[]): Promise<string> {
	const shown: string[] = [];
	for (const level of ["error", "warn", "info", "message"] as const) {
		vi.spyOn(p.log, level).mockImplementation((text?: string | string[]) => {
			shown.push(String(text));
		});
	}
	process.exitCode = undefined;
	await command.parseAsync(args, { from: "user" });
	return shown.join("\n");
}

const requests = (name: string): Array<{ command: Command; args: string[]; shows: string }> => [
	{
		command: codemem.createProjectRenameCommand(),
		args: [`app-${name}`, "New"],
		shows: "Sessions: 1\n",
	},
	{
		command: codemem.createProjectNormalizeCommand(),
		args: [],
		shows: `/work/app-${name} → app-${name}`,
	},
	{
		command: codemem.createProjectRelabelCommand(),
		args: [],
		shows: `app-${name} → app: 1 memories`,
	},
];

async function expectRead(name: string, ...flags: string[]): Promise<void> {
	const before = storedFiles();
	for (const { command, args, shows } of requests(name)) {
		expect(await run(command, [...args, ...flags])).toContain(shows);
		expect(process.exitCode).toBeUndefined();
	}
	for (const { command, args } of requests(name)) {
		expect(await run(command, [...args, ...flags, "--apply"])).toMatch(/No memories changed\.$/);
		expect(process.exitCode).toBe(1);
	}
	expect(storedFiles()).toEqual(before);
}

async function expectError(message: RegExp, ...flags: string[]): Promise<void> {
	const before = storedFiles();
	for (const { command, args } of requests("first")) {
		expect(await run(command, [...args, ...flags])).toMatch(message);
		expect(process.exitCode).toBe(1);
	}
	expect(storedFiles()).toEqual(before);
}

it("refuses a home outside this test process's own", async () => {
	const outside = `${PROCESS_HOME}-other`;

	await expect(loadUnder(outside)).rejects.toThrow("outside this test process's home");
	expect(existsSync(outside)).toBe(false);
});

it.each([
	["the first legacy store", ["first"], "first"],
	["the second legacy store when it is the only one", ["second"], "second"],
	["the first legacy store when both exist", ["second", "first"], "first"],
])("reads, without moving it, %s", async (_, names, expected) => {
	for (const name of names) seed(name === "first" ? FIRST : SECOND, name);

	// Other read-only callers don't ask for it, so they still report a missing store.
	expect(() => codemem.connectReadOnly(codemem.DEFAULT_DB_PATH)).toThrow(MISSING);
	await expectRead(expected);

	// The next normal open still upgrades the store that the previews left in place.
	new codemem.MemoryStore(codemem.DEFAULT_DB_PATH).close();
	expect(existsSync(codemem.DEFAULT_DB_PATH)).toBe(true);
	await expectRead(expected);
});

it("reads the current store, or the one it is given, over a legacy store", async () => {
	seed(FIRST, "first");
	seed(OTHER, "other");
	await expectRead("other", "--db-path", OTHER);
	vi.stubEnv("CODEMEM_DB", OTHER);
	await expectRead("other");
	await expectRead("first", "--db-path", FIRST);

	vi.stubEnv("CODEMEM_DB", undefined);
	// Opening an absent default store would move the legacy one here, so put an empty file first.
	mkdirSync(dirname(codemem.DEFAULT_DB_PATH));
	writeFileSync(codemem.DEFAULT_DB_PATH, "");
	seed(codemem.DEFAULT_DB_PATH, "current");
	await expectRead("current");
});

it.each<[string, RegExp, () => void]>([
	[
		"isn't a database",
		/file is not a database/,
		() => writeFileSync(codemem.DEFAULT_DB_PATH, "x".repeat(4096)),
	],
	["is empty", /schema is not initialized/, () => writeFileSync(codemem.DEFAULT_DB_PATH, "")],
	[
		"is too old",
		/older than minimum compatible/,
		() => {
			const db = codemem.connect(codemem.DEFAULT_DB_PATH);
			db.pragma("user_version = 5");
			db.close();
		},
	],
	["links to a missing file", MISSING, () => symlinkSync(OTHER, codemem.DEFAULT_DB_PATH)],
])("fails when the current store %s, whatever a legacy store holds", async (_, message, make) => {
	mkdirSync(dirname(codemem.DEFAULT_DB_PATH));
	make();
	seed(FIRST, "first");

	await expectError(message);
});

it("fails when it can't tell whether a current store exists", async () => {
	seed(FIRST, "first");
	writeFileSync(dirname(codemem.DEFAULT_DB_PATH), "");

	await expectError(MISSING);
});

it("fails without creating anything when the store it is given, or every store, is missing", async () => {
	await expectError(MISSING);
	expect(storedFiles().map(([path]) => path)).toEqual(UNRELATED);

	seed(FIRST, "first");
	await expectError(MISSING, "--db-path", OTHER);
	vi.stubEnv("CODEMEM_DB", OTHER);
	await expectError(MISSING);
	const real = join(userInfo().homedir, ".codemem", "mem.sqlite");
	await expectError(/A test tried to use the real codemem store/, "--db-path", real);
});
