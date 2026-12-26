import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@clack/prompts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@clack/prompts")>();
	return {
		...actual,
		intro: vi.fn(),
		outro: vi.fn(),
		log: { ...actual.log, info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
	};
});

import { maintenanceCommand } from "./maintenance.js";

const CONFIRM_AGAIN = "Devices you had confirmed as yours will ask to be confirmed again.";

let directory: string;
let dbPath: string;
let store: MemoryStore;
let exitCode: typeof process.exitCode;

beforeEach(() => {
	vi.clearAllMocks();
	exitCode = process.exitCode;
	directory = mkdtempSync(join(tmpdir(), "codemem-repair-triggers-"));
	dbPath = join(directory, "test.sqlite");
	store = new MemoryStore(dbPath);
	store.db.exec(`INSERT INTO own_device_grants(device_id, identity_id, identity_generation,
		assignment_version, fingerprint, pairing_instance_id, confirmed_at)
		VALUES ('laptop', 'me', 0, 1, 'fingerprint', 'pairing', 'now')`);
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	store.close();
	rmSync(directory, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<void> {
	const database = maintenanceCommand.commands.find((command) => command.name() === "database");
	const repair = database?.commands.find((command) => command.name() === "repair-triggers");
	if (!repair) throw new Error("repair-triggers is not registered");
	// Commander keeps option values between runs of the same command.
	repair.setOptionValue("dryRun", undefined);
	repair.setOptionValue("json", undefined);
	await repair.parseAsync(["--db-path", dbPath, ...args], { from: "user" });
}

const said = () =>
	[p.log.info, p.log.success, p.log.warn, p.log.error]
		.flatMap((log) => vi.mocked(log).mock.calls.map(([message]) => message))
		.join("\n");
const loseTrigger = (name = "own_device_grants_end_unpaired") =>
	store.db.exec(`DROP TRIGGER ${name}`);
const grants = () => store.db.prepare("SELECT COUNT(*) FROM own_device_grants").pluck().get();

it("prints the counts before and after, and that devices ask to be confirmed again", async () => {
	loseTrigger();

	await run();

	expect(said()).toContain("Device confirmations: 1 before, 0 after");
	expect(said()).toContain("Records about received memories: 0 before, 0 after");
	expect(said()).toContain(CONFIRM_AGAIN);
	expect(grants()).toBe(0);
	expect(process.exitCode).toBe(exitCode);
});

it("says nothing about confirming again when confirmations are kept", async () => {
	loseTrigger("received_memory_evidence_end");

	await run();

	expect(said()).toContain("Device confirmations: 1 before, 1 after");
	expect(said()).not.toContain(CONFIRM_AGAIN);
});

it("shows the counts of a dry run without writing", async () => {
	loseTrigger();

	await run("--dry-run");

	expect(said()).toContain("Device confirmations: 1 now, 0 after the repair");
	expect(said()).toContain("Nothing was changed.");
	expect(grants()).toBe(1);
});

it("says there is nothing to repair", async () => {
	await run();

	expect(said()).toContain("Nothing to repair.");
	expect(grants()).toBe(1);
});

it("says that the repair failed and changed nothing", async () => {
	loseTrigger();
	store.db.exec("DROP TABLE memory_author_keys");

	await run();

	expect(said()).toContain("The repair failed and nothing changed:");
	expect(said()).toContain("codemem memory import");
	expect(grants()).toBe(1);
	expect(process.exitCode).toBe(1);
});

it("says that the upgrade failed after the repair", async () => {
	loseTrigger();
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	store.db.exec(`CREATE TRIGGER block_step BEFORE INSERT ON schema_migrations
		BEGIN SELECT RAISE(ABORT, 'blocked'); END`);

	await run();

	expect(said()).toContain("The triggers were repaired, but the upgrade then failed:");
	expect(said()).toContain("blocked");
	expect(grants()).toBe(0);
	expect(process.exitCode).toBe(1);
});

it("reports a failed upgrade as JSON with an error code, and keeps the counts", async () => {
	loseTrigger();
	store.db.exec("DELETE FROM schema_migrations WHERE id >= 45");
	store.db.exec(`CREATE TRIGGER block_step BEFORE INSERT ON schema_migrations
		BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});

	await run("--json");

	expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toMatchObject({
		error: "trigger_repair_upgrade_failed",
		message: expect.stringMatching(
			/^The triggers were repaired, but the upgrade then failed: .*blocked$/,
		),
		confirmations: { before: 1, after: 0 },
	});
	expect(process.exitCode).toBe(1);
});

it("reports the same as JSON", async () => {
	loseTrigger();
	const log = vi.spyOn(console, "log").mockImplementation(() => {});

	await run("--json");

	expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toMatchObject({
		dryRun: false,
		nothingToRepair: false,
		confirmations: { before: 1, after: 0 },
		evidence: { before: 0, after: 0 },
	});
});
