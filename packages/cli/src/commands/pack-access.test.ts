/* The pack commands print a pack before other work can run after the last check of its memories. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { workSinceLastCheck } from "../../../core/src/turn-test-fixtures.js";
import { packCommand } from "./pack.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-pack-turn-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

it.each([
	["pack", []],
	["pack trace", ["trace"]],
])("prints %s in the turn of the last check", async (_name, command) => {
	const { spaces, dbPath } = fixture;
	const turn = workSinceLastCheck(MemoryStore.prototype);
	let printed = "";
	let work = -1;
	vi.spyOn(console, "log").mockImplementation((text) => {
		if (work < 0) work = turn.otherWork;
		printed += String(text);
	});
	await packCommand.parseAsync(
		[...command, spaces.query, "--json", "--all-projects", "--db-path", dbPath],
		{ from: "user" },
	);
	expect(turn.checks).toBeGreaterThan(0);
	expect(work).toBe(0);
	expect(printed).toContain(spaces.unauthorizedTitle);
});
