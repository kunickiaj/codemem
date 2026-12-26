import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";

let dir = "";
let dbPath = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-doctor-unapplied-"));
	dbPath = join(dir, "store.sqlite");
	writeFileSync(join(dir, "config.json"), "{}");
	connect(dbPath).close();
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

/** Adds listed changes, one of them already dismissed, and optionally the "more" mark. */
function record(listed: number, { more = false } = {}) {
	const db = connect(dbPath);
	const add = db.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
		change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at, dismissed_at)
		VALUES ('peer', '', '', ?, 'content', 'two_copies', 'pull', '[]', 'now', 'now', ?)`);
	for (let index = 0; index < listed; index += 1) add.run(`change-${index}`, null);
	add.run("dismissed", "now");
	if (more)
		db.prepare(
			"INSERT INTO unapplied_change_marks(peer_device_id, since) VALUES ('peer', 'now')",
		).run();
	db.close();
}

async function doctor(...flags: string[]) {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const config = join(dir, "config.json");
	await syncCommand.parseAsync(["doctor", "--db-path", dbPath, "--config", config, ...flags], {
		from: "user",
	});
	const output = log.mock.calls.map(([line]) => String(line));
	log.mockRestore();
	return output;
}

it.each([
	[1, false, "- 1 change from paired devices wasn't applied on this device."],
	[2, false, "- 2 changes from paired devices weren't applied on this device."],
	[2, true, "- At least 2 changes from paired devices weren't applied on this device."],
	[0, true, "- Some changes from paired devices weren't applied on this device."],
])("gives one number for %i listed changes (more: %s)", async (listed, more, line) => {
	record(listed, { more });

	expect(await doctor()).toContain(line);
	expect(JSON.parse((await doctor("--json"))[0] ?? "{}")).toMatchObject({
		unapplied_changes: { count: listed, more },
	});
});

it("says nothing when every change was applied or dismissed", async () => {
	record(0);

	expect((await doctor()).filter((line) => line.includes("applied"))).toEqual([]);
});
