import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	pinLegacySourceTransport,
} from "../../../core/src/legacy-source-history-store.js";
import { syncCommand } from "./sync.js";

let dir: string;
let dbPath: string;
const CONFIGURED = JSON.stringify({
	sync_coordinator_url: "http://127.0.0.1:1",
	sync_coordinator_group: "group-1",
});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-doctor-waiting-"));
	dbPath = join(dir, "store.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.exec(`INSERT INTO sync_peers(peer_device_id, created_at) VALUES ('peer', 'now');
		INSERT INTO replication_scopes(scope_id, label, kind, authority_type, membership_epoch,
			status, created_at, updated_at)
			VALUES ('space-a', 'Garden', 'team', 'coordinator', 1, 'active', 'now', 'now')`);
	db.close();
	// The device's own settings are fine. Doctor checks the file it was given.
	writeFileSync(join(dir, "own.json"), CONFIGURED);
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "own.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "keys"));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = 0;
	rmSync(dir, { recursive: true, force: true });
});

async function doctor(settings: string, ...args: string[]) {
	const config = join(dir, "config.json");
	writeFileSync(config, settings);
	const lines: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
	await syncCommand.parseAsync(["doctor", "--db-path", dbPath, "--config", config, ...args], {
		from: "user",
	});
	log.mockRestore();
	return lines;
}

/** Makes this device a member of the Space, once it has an identity. */
function joinSpace(change = "") {
	const db = connect(dbPath);
	db.exec(`INSERT OR IGNORE INTO sync_device(device_id, public_key, fingerprint, created_at)
			VALUES ('here', 'key', 'pin', 'now');
		INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			VALUES ('space-a', 'here', 'member', 'active', 1, 'now');
		${change}`);
	return db;
}

const pin = (db: ReturnType<typeof connect>) => {
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	pinLegacySourceTransport(db, "coordinator", "group-1", new Set(["space-a"]));
};

it.each([
	["no_coordinator", "{}", "", "Add the coordinator URL and group"],
	["settings_unreadable", "{ broken", "", "Check that it's valid JSON"],
	[
		"unknown_manager",
		CONFIGURED,
		"UPDATE replication_scopes SET authority_type = 'future'",
		"Update codemem on this device.",
	],
	["unfinished_move", CONFIGURED, "pin", "Run `codemem sync once`"],
])("doctor gives the reason and the next step: %s", async (reason, settings, change, step) => {
	const db = joinSpace(change === "pin" ? "" : change);
	if (change === "pin") pin(db);
	db.close();

	const said = (await doctor(settings)).filter((line) => line.includes("waiting to sync because"));
	expect(said).toHaveLength(1);
	expect(said[0]).toContain("Some deletions may be waiting too.");
	expect(said[0]).toContain(step);
	expect(said[0]).not.toContain("Garden");

	const [json] = await doctor(settings, "--json");
	const report = JSON.parse(String(json));
	expect(report).toMatchObject({ ok: false, waiting_spaces: [{ reason, spaces: 1 }] });
	expect(report.issues).toContain("changes waiting to sync");
});

it("doctor says nothing about Spaces that sync", async () => {
	joinSpace().close();
	const lines = await doctor(CONFIGURED);
	expect(lines.join("\n")).not.toContain("waiting to sync");
});
