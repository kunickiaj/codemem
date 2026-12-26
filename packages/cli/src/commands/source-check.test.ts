/* The commands a plugin uses for a pack's tokens when no Viewer answers. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { createMemoryCommand } from "./memory.js";

const TOKEN = /\.pack\.[0-9a-f]{64}/;
const stdin = Object.getOwnPropertyDescriptor(process, "stdin") as PropertyDescriptor;
let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-source-check-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	Object.defineProperty(process, "stdin", stdin);
	process.exitCode = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], input = ""): Promise<string> {
	const printed: string[] = [];
	const note = (text: unknown) => void printed.push(String(text));
	vi.spyOn(console, "log").mockImplementation(note);
	vi.spyOn(console, "error").mockImplementation(note);
	Object.defineProperty(process, "stdin", { value: Readable.from([input]), configurable: true });
	await createMemoryCommand().parseAsync([...args, "--db-path", fixture.dbPath], { from: "user" });
	return printed.join("\n");
}

const pack = (...more: string[]) =>
	run(
		["pack", fixture.spaces.query, "--json", "--all-projects", ...more],
		JSON.stringify({ attempt_id: "one", source: "pi" }),
	);
const check = (source_tokens: unknown) => run(["check-sources"], JSON.stringify({ source_tokens }));

it("gives a pack's tokens to a plugin that asks, and says which still hold", async () => {
	const { spaces, deny } = fixture;
	vi.stubEnv("CODEMEM_PACK_SOURCES", "tokens");
	const { source_tokens: tokens, item_ids } = JSON.parse(await pack("--internal-ledger"));
	expect(tokens).toHaveLength(item_ids.length);
	expect(JSON.parse(await check(tokens)).held.sort()).toEqual([...tokens].sort());
	deny();
	const held = JSON.parse(await check(tokens)).held as string[];
	expect(held).toHaveLength(tokens.length - 1);
	expect(held.some((token) => token.startsWith(`${spaces.unauthorizedId}.`))).toBe(false);
});

it("gives no token for a memory that didn't fit into the pack", async () => {
	vi.stubEnv("CODEMEM_PACK_SOURCES", "tokens");
	const whole = JSON.parse(await pack("--internal-ledger"));
	const small = JSON.parse(await pack("--internal-ledger", "--budget", "1"));
	expect(small.item_ids.length).toBeLessThan(whole.item_ids.length);
	expect(small.source_tokens).toHaveLength(small.item_ids.length);
});

it("shows no token to anyone else", async () => {
	const plain = await pack("--internal-ledger");
	expect(plain).toContain(fixture.spaces.unauthorizedTitle);
	expect(plain).not.toMatch(TOKEN);
	vi.stubEnv("CODEMEM_PACK_SOURCES", "tokens");
	expect(await pack()).not.toMatch(TOKEN);
});

it.each([
	["no JSON", "12.pack.secret"],
	["no list", '{"source_tokens":"12.pack.secret"}'],
	["something else than text", '{"source_tokens":[12]}'],
	["nothing", ""],
])("fails without repeating the input when it gets %s", async (_name, input) => {
	const printed = await run(["check-sources"], input);
	expect(process.exitCode).toBe(1);
	expect(JSON.parse(printed)).toEqual({
		error: "source_check_failed",
		message: "memories could not be checked",
	});
});

it("isn't listed in the help", () => {
	expect(createMemoryCommand().helpInformation()).not.toContain("check-sources");
});
