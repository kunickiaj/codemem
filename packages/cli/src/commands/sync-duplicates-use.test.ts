/* The commands that choose which copy of a memory this device uses. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema, insertTestSession, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSyncDuplicatesCommand } from "./sync-duplicates.js";

const confirm = vi.hoisted(() => vi.fn<(options: { message: string }) => Promise<unknown>>());
vi.mock("@clack/prompts", async (original) => ({
	...(await original<typeof import("@clack/prompts")>()),
	confirm,
}));

const ESCAPE = String.fromCharCode(27);
let dir: string;
let dbPath: string;
let output: string;

/** One key with two copies that this device may read, one with a second copy that it may not. */
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-use-copy-"));
	dbPath = join(dir, "mem.sqlite");
	vi.stubEnv("CODEMEM_DB", join(dir, "default-store-must-not-open.sqlite"));
	const db = connect(dbPath);
	initTestSchema(db);
	const session = insertTestSession(db);
	const add = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at,
		updated_at, import_key, scope_id, visibility)
		VALUES (?, 'discovery', ?, ?, 'now', '2026-12-30T10:00:00Z', ?, ?, 'shared')`);
	add.run(session, "Deploy steps", "Run the script", "key:two", "local-default");
	add.run(session, `Deploy${ESCAPE}[2J`, "Line one\nLine two", "key:two", "legacy-shared-review");
	add.run(session, "Half hidden", "Body", "key:hidden", "local-default");
	add.run(session, "Secret title", "Secret body", "key:hidden", "space-secret");
	add.run(session, "Alone", "Body", "key:alone", "local-default");
	db.close();
	output = "";
	const write = (chunk: unknown) => {
		output += String(chunk);
		return true;
	};
	vi.spyOn(process.stdout, "write").mockImplementation(write);
	vi.spyOn(console, "log").mockImplementation((line) => void write(`${line}\n`));
	confirm.mockReset().mockResolvedValue(true);
	inTerminal(true);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
	rmSync(dir, { recursive: true, force: true });
});

function inTerminal(isTTY: boolean): void {
	for (const stream of [process.stdin, process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: isTTY, configurable: true });
}

async function run(...args: string[]): Promise<{ output: string; exitCode: unknown }> {
	output = "";
	process.exitCode = undefined;
	await buildSyncDuplicatesCommand().parseAsync(["--db-path", dbPath, ...args], { from: "user" });
	return { output, exitCode: process.exitCode };
}

function setAside(): number[] {
	const db = connect(dbPath);
	try {
		return db
			.prepare(`SELECT memory_id FROM memory_copies_set_aside
				JOIN memory_copy_identities USING (copy_id) ORDER BY memory_id`)
			.pluck()
			.all() as number[];
	} finally {
		db.close();
	}
}

function edit(sql: string): void {
	const db = connect(dbPath);
	db.exec(sql);
	db.close();
}

describe("use", () => {
	it("shows both texts in full and asks twice when they differ", async () => {
		const shownAt: string[] = [];
		confirm.mockImplementation(async () => {
			shownAt.push(output);
			return true;
		});

		const result = await run("use", "1");

		expect(shownAt).toHaveLength(2);
		expect(shownAt[0]).toContain("Local only: in use; not written on this device; last changed");
		expect(shownAt[0]).not.toContain("Line two");
		expect(shownAt[0]).toContain("it can remove the memory from this device");
		expect(shownAt[1]).toMatch(/Run the script[\s\S]*Line one[\s\S]*Line two/);
		expect(result.output).toContain("This device now uses only #1.");
		expect(result.output).toContain("codemem sync duplicates show 2");
		expect(result.output).not.toContain(`${ESCAPE}[2J`);
		expect(setAside()).toEqual([2]);
	});

	it("asks once when the copies are the same", async () => {
		edit("UPDATE memory_items SET title = 'Same', body_text = 'Same' WHERE id IN (1, 2)");
		await run("use", "2");
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(setAside()).toEqual([1]);
	});

	it.each([
		["the first question is", [false]],
		["the second question is", [true, false]],
		["the prompt is", [Symbol("cancelled")]],
	])("changes nothing when %s declined", async (_case, answers) => {
		for (const answer of answers) confirm.mockResolvedValueOnce(answer);
		const result = await run("use", "1");
		expect(result.output).toContain("Nothing changed.");
		expect(setAside()).toEqual([]);
	});

	it("stores nothing when a copy changed while the person decided", async () => {
		confirm.mockImplementation(async () => {
			edit("UPDATE memory_items SET body_text = 'edited' WHERE id = 2");
			return true;
		});
		const result = await run("use", "1");
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("The copies changed after they were shown.");
		expect(setAside()).toEqual([]);
	});

	it.each([
		["without a terminal", false, []],
		["with --json", true, ["--json"]],
	])("chooses nothing %s, and says so", async (_case, isTTY, args) => {
		inTerminal(isTTY);
		const result = await run("use", "1", ...args);
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("Nothing changed.");
		expect(confirm).not.toHaveBeenCalled();
		expect(setAside()).toEqual([]);
	});

	it.each([[[]], [["--json"]]])(
		"answers for a second copy that can't be read as for a memory with one copy: %j",
		async (args) => {
			const hidden = await run("use", "3", ...args);
			expect(await run("use", "5", ...args)).toEqual(hidden);
			expect(hidden.output).toContain("There is nothing to choose for this memory.");
			expect(hidden.exitCode).toBe(1);
		},
	);

	it("answers the same when a third copy can't be read, also after the choice", async () => {
		const answers = async () => [
			await run("use", "1"),
			await run("use", "1"),
			await run("--set-aside", "--json").then(({ exitCode }) => exitCode),
			await run("show", "2"),
		];
		const without = await answers();
		edit(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, scope_id, visibility) SELECT session_id, kind, 'Secret title', body_text, created_at,
			updated_at, import_key, 'space-secret', visibility FROM memory_items WHERE id = 1`);
		expect(await answers()).toEqual(without);
	});

	it("names the command for the copy that was written on this device", async () => {
		const store = new MemoryStore(dbPath);
		const id = store.remember(insertTestSession(store.db), "discovery", "Written here", "Body");
		store.db
			.prepare(`UPDATE memory_items SET import_key =
				(SELECT import_key FROM memory_items WHERE id = ?) WHERE id = 5`)
			.run(id);
		store.close();

		const named = `To use that copy instead, run \`codemem sync duplicates use ${id}\`.`;
		expect((await run("use", "5")).output).toContain(named);
		expect(JSON.parse((await run("use", "5", "--json")).output)).toMatchObject({
			error: "written_here",
			message: expect.stringContaining(named),
		});

		edit(`UPDATE memory_items SET active = 0, deleted_at = 'now' WHERE id = ${id}`);
		const { output: refused } = await run("use", "5");
		expect(refused).not.toContain("duplicates use");
		expect(refused).toContain("To see the copies, run `codemem sync duplicates --all-spaces`.");
	});

	it("answers for a copy that can't be read as for an ID that doesn't exist", async () => {
		const hidden = await run("use", "4");
		expect(await run("use", "99")).toEqual(hidden);
		expect(hidden.output).not.toContain("Secret");
	});

	it.each(["0", "-1", "1.5", "two"])("refuses %s as an ID", async (id) => {
		const result = await run("use", "--json", "--", id);
		expect(result.output).toContain('"error":"invalid_id"');
	});
});

describe("show", () => {
	it("shows the copy again and names the one with a newer text", async () => {
		await run("use", "1");
		edit("UPDATE memory_items SET rev = 7 WHERE id = 1");
		const result = await run("show", "2");
		expect(result.output).toContain("#2 is shown on this device again.");
		expect(result.output).toContain("#1 has a newer text.");
		expect(setAside()).toEqual([]);
	});

	it("says so when the copy is shown already", async () => {
		const result = await run("show", "1", "--json");
		expect(result.output).toContain('"error":"not_set_aside"');
		expect(result.exitCode).toBe(1);
	});
});

describe("--set-aside", () => {
	it("lists the copies with their date and the way back", async () => {
		await run("use", "1");
		const { output: listed } = await run("--set-aside");
		expect(listed).toContain("#2 Deploy [2J");
		expect(listed).toMatch(/since 20\d\d-/);
		expect(listed).toContain("codemem sync duplicates show <id>");
		expect(listed).not.toContain("isn't shown on this device at all");
	});

	it("lists the copy also when it is the only one left", async () => {
		await run("use", "1");
		edit("DELETE FROM memory_items WHERE id = 1");
		const { output: listed } = await run("--set-aside");
		expect(listed).toContain("The memory isn't shown on this device at all.");
		expect(JSON.parse((await run("--set-aside", "--json")).output)).toMatchObject({
			count: 1,
			copies: [{ id: 2, only_one_left: true }],
		});
	});

	it("says so when there is none", async () => {
		expect((await run("--set-aside")).output).toContain(
			"This device shows every copy you can read.",
		);
	});
});
