import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";

let dir = "";
let configPath = "";
let exitCode: typeof process.exitCode;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-sync-connect-url-"));
	configPath = join(dir, "config.json");
	exitCode = process.exitCode;
	process.exitCode = undefined;
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

/** Runs `sync connect <url>` and returns what it printed. */
async function connect(url: string) {
	const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const command = syncCommand.commands.find((candidate) => candidate.name() === "connect");
	if (!command) throw new Error("sync connect command missing");
	for (const option of command.options) {
		command.setOptionValueWithSource(option.attributeName(), undefined, "default");
	}
	await command.parseAsync([url, "--config", configPath, "--db-path", join(dir, "mem.sqlite")], {
		from: "user",
	});
	return written.mock.calls.map(([chunk]) => String(chunk)).join("");
}

const savedUrl = () =>
	existsSync(configPath)
		? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>).sync_coordinator_url
		: undefined;

it.each([
	["http://coordinator.example.test", "The coordinator URL must use https://."],
	["coordinator.example.test", "The coordinator URL must start with https://."],
])("refuses %s and saves nothing", async (url, message) => {
	const printed = await connect(url);

	expect(printed).toContain(message);
	expect(process.exitCode).toBe(1);
	expect(savedUrl()).toBeUndefined();
});

it.each(["https://coordinator.example.test", "http://127.0.0.1:7347"])("saves %s", async (url) => {
	await connect(url);

	expect(process.exitCode).toBeUndefined();
	expect(savedUrl()).toBe(url);
});

it("saves a plain-http coordinator on another host once the switch is on", async () => {
	vi.stubEnv("CODEMEM_ALLOW_INSECURE_COORDINATOR_HTTP", "1");

	await connect("http://coordinator.example.test");

	expect(process.exitCode).toBeUndefined();
	expect(savedUrl()).toBe("http://coordinator.example.test");
});
