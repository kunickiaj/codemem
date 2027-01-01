import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectStatusReport, renderStatusReport } from "./status.js";
import { syncCommand } from "./sync.js";

const STAMP = "2026-11-01T10:00:00.000Z";

let dir = "";
let dbPath = "";
let config = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "sync-unapplied-"));
	dbPath = join(dir, "store.sqlite");
	config = join(dir, "config.json");
	writeFileSync(config, JSON.stringify({ sync_enabled: true }));
	connect(dbPath).close();
	seed();
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
	rmSync(dir, { recursive: true, force: true });
});

/** One deletion from a paired device for a memory stored twice in a Space this device can see. */
function seed() {
	const store = new MemoryStore(dbPath);
	const session = store.startSession({ cwd: dir, user: "fixture", toolVersion: "test" });
	const ids = [1, 2].map(() => store.remember(session, "discovery", "Release checklist", "body"));
	store.db.prepare("UPDATE memory_items SET scope_id = 'team' WHERE id IN (?, ?)").run(...ids);
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES ('team', 'Team notes', 'team', 'local', 0, 'active', ?, ?)`)
		.run(STAMP, STAMP);
	store.db
		.prepare(`INSERT INTO sync_peers(peer_device_id, name, pairing_instance_id, created_at)
			VALUES ('peer', 'Work laptop', 'pairing', ?)`)
		.run(STAMP);
	store.db
		.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
			change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
			VALUES ('peer', 'pairing', 'team', 'change', 'deletion', 'two_copies', 'pull', ?, ?, ?)`)
		.run(JSON.stringify(ids), STAMP, STAMP);
	store.close();
}

/** Access to the Space ends: its authority is now a coordinator that shows no membership. */
function endAccess() {
	const db = connect(dbPath);
	db.prepare("UPDATE replication_scopes SET authority_type = 'coordinator'").run();
	db.close();
}

async function cli(...args: string[]) {
	const lines: string[] = [];
	const capture = (...parts: unknown[]) => {
		lines.push(parts.map(String).join(" "));
	};
	vi.spyOn(console, "log").mockImplementation(capture);
	vi.spyOn(console, "error").mockImplementation(capture);
	const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		lines.push(String(chunk));
		return true;
	});
	await syncCommand.parseAsync([...args, "--db-path", dbPath], { from: "user" });
	write.mockRestore();
	vi.restoreAllMocks();
	return lines.join("\n");
}

const doctor = (...flags: string[]) => cli("doctor", "--config", config, ...flags);

async function status() {
	const report = await collectStatusReport({ dbPath, config });
	return { report, text: renderStatusReport(report), json: JSON.stringify(report) };
}

const listedId = async () =>
	(JSON.parse(await cli("unapplied", "--json")) as { entries: Array<{ id: string }> }).entries[0]
		?.id ?? "";

const SENTENCE =
	"1 deletion from Work laptop was not applied, because this device has two copies of the same memory. The memory is still on this device.";

it("shows a change that was not applied in every output", async () => {
	const list = await cli("unapplied");
	expect(list).toContain(SENTENCE);
	expect(list).toContain(`Team notes: 1 change since ${STAMP}`);
	expect(list).toContain(`${await listedId()}  Work laptop, Team notes`);
	expect(list).toContain(`A deletion, first seen ${STAMP}: Release checklist`);
	expect(list).toContain("codemem sync duplicates --all-spaces");
	expect(list).toContain("codemem sync duplicates use <id>");

	expect(await doctor()).toContain(SENTENCE);
	expect(await doctor()).not.toContain("OK: sync looks healthy");
	expect(await cli("peers")).toContain(`status: Incomplete. ${SENTENCE}`);

	const { report, text } = await status();
	expect(text).toContain(SENTENCE);
	expect(report.sync.unapplied?.devices).toMatchObject([{ name: "Work laptop", open: 1 }]);
	expect(report.attention.map((item) => item.code)).toContain("sync_unapplied");
});

it.each([
	["two_copies", true],
	["several_copies", true],
	["copies_not_settled", false],
	["unreadable", false],
])("names the command for choosing a copy for %s: %s", async (reason, isNamed) => {
	const db = connect(dbPath);
	db.prepare("UPDATE unapplied_changes SET reason = ?").run(reason);
	db.close();
	expect((await cli("unapplied")).includes("codemem sync duplicates use <id>")).toBe(isNamed);
});

it("shows nothing about a Space once access to it has ended", async () => {
	const id = await listedId();
	endAccess();

	const outputs = [
		await cli("unapplied"),
		await cli("unapplied", "--json"),
		await doctor(),
		await doctor("--json"),
		await cli("peers", "--json"),
		(await status()).text,
		(await status()).json,
	];

	// Doctor's count of hidden memories names their Space. That is a separate report.
	const aboutChanges = outputs.map((output) =>
		output
			.split("\n")
			.filter((line) => !line.includes("Hidden memories"))
			.join("\n")
			.replace(/"hidden_memories":\[[^\]]*\]/, ""),
	);
	for (const output of aboutChanges) {
		expect(output).not.toMatch(/Team notes|Release checklist|two copies|two_copies|deletion/);
		expect(output).not.toMatch(/Incomplete|status: Incomplete/);
	}
	const [list = "", , health = "", , peers = "[]", shown = ""] = aboutChanges;
	for (const output of [list, health, shown]) {
		expect(output).toContain("1 change was not applied in Spaces not available on this device.");
		// Doctor's own lines about the pairing still name it. They say nothing about its changes.
		expect(output).not.toContain("from Work laptop");
		expect(output).not.toContain("duplicates use");
	}
	expect(health).toContain("Sync is incomplete.");
	expect((JSON.parse(peers) as object[])[0]).not.toHaveProperty("unapplied");
	expect((await status()).report.attention.map((item) => item.code)).toContain("sync_unapplied");
	expect(outputs.join("\n")).not.toContain(id);
	expect(await cli("unapplied", "--dismiss", id)).toContain("Nothing listed matches.");
});

it("ends the warning once the change is marked as seen", async () => {
	const id = await listedId();
	expect(await cli("unapplied", "--dismiss", id)).toContain(`Marked ${id} as seen.`);

	expect(await doctor()).not.toContain("changes not applied");
	expect(await cli("peers")).toContain("Last sync worked, 1 change was never applied");
	const { report, text } = await status();
	expect(report.sync.state).not.toBe("incomplete");
	expect(report.attention.map((item) => item.code)).not.toContain("sync_unapplied");
	expect(text).toContain("1 change from Work laptop was never applied.");
});

it("calls an otherwise healthy sync incomplete", async () => {
	const db = connect(dbPath);
	db.prepare("UPDATE sync_peers SET last_sync_at = ?").run(STAMP);
	db.close();

	expect((await status()).report.sync.state).toBe("incomplete");
});

it("keeps terminal control characters in peer and Space names out of the text", async () => {
	const db = connect(dbPath);
	db.prepare("UPDATE sync_peers SET name = ?").run("Work\u001b[2J laptop");
	db.prepare("UPDATE replication_scopes SET label = ?").run("Team\u0007 notes");
	db.close();

	for (const output of [await cli("unapplied"), await cli("peers"), await doctor()]) {
		expect(output).not.toContain("\u001b[2J");
		expect(output).not.toContain("\u0007");
	}
});

it("marks a device's warning about unlisted changes as seen", async () => {
	const db = connect(dbPath);
	db.prepare("INSERT INTO unapplied_change_marks(peer_device_id, since) VALUES ('peer', ?)").run(
		new Date().toISOString(),
	);
	db.close();
	expect(await cli("unapplied")).toContain("codemem sync unapplied --dismiss-unlisted peer`");

	// A word is never read as an ID, and an ID is never read as a device.
	expect(await cli("unapplied", "--dismiss", "more")).toContain("Nothing listed matches.");
	expect(await cli("unapplied", "--dismiss-unlisted", "1")).toContain("Nothing listed matches.");
	expect(await cli("unapplied", "--dismiss-unlisted", "peer")).toContain("not listed as seen");
	expect(await cli("unapplied", "--dismiss-unlisted", "peer")).toContain("Nothing listed matches.");
	expect(await cli("unapplied")).not.toContain("--dismiss-unlisted");
});

it("never puts a device ID that a shell could run into the command it suggests", async () => {
	const db = connect(dbPath);
	const id = "peer$(touch x)\u001b[2J";
	db.prepare("INSERT INTO sync_peers(peer_device_id, created_at) VALUES (?, ?)").run(id, STAMP);
	db.prepare("INSERT INTO unapplied_change_marks(peer_device_id, since) VALUES (?, ?)").run(
		id,
		new Date().toISOString(),
	);
	db.close();

	const list = await cli("unapplied");

	expect(list).toContain("--dismiss-unlisted <device-id>`");
	expect(list).not.toContain("--dismiss-unlisted peer$");
	expect(list).not.toContain("\u001b[2J");
});

it("says so when nothing is recorded", async () => {
	const db = connect(dbPath);
	db.prepare("DELETE FROM unapplied_changes").run();
	db.close();

	expect(await cli("unapplied")).toContain(
		"No unapplied changes from paired devices are recorded.",
	);
	expect((await status()).report.sync).not.toHaveProperty("unapplied");
});

it("keeps reporting unlisted changes in hidden Spaces once the listed ones are seen", async () => {
	await cli("unapplied", "--dismiss", await listedId());
	const db = connect(dbPath);
	db.prepare("INSERT INTO unapplied_change_marks(peer_device_id, since) VALUES ('peer', ?)").run(
		new Date().toISOString(),
	);
	db.close();
	endAccess();

	const { report, text } = await status();

	expect(text).toContain("More changes were not applied and are not listed.");
	expect(report.attention.map((item) => item.code)).toContain("sync_unapplied");
});

describe("a change that waits", () => {
	const WAITING =
		"The deletion of a memory from Work laptop is waiting, because this device has two copies of this memory.";
	const codes = async () => (await status()).report.attention.map((item) => item.code);

	/** The change from the start of each test, but waiting instead of not applied. */
	beforeEach(() => {
		const db = connect(dbPath);
		db.prepare("DELETE FROM unapplied_changes").run();
		db.prepare("UPDATE memory_items SET import_key = 'key'").run();
		// The fixture's two memories have the same text, so codemem stored them as one.
		db.exec(`INSERT INTO memory_items (session_id, kind, title, body_text, created_at, updated_at,
			import_key, scope_id, visibility, active, rev, metadata_json)
			SELECT session_id, kind, title, body_text, created_at, updated_at, import_key, scope_id,
				visibility, active, rev, metadata_json FROM memory_items`);
		db.prepare("UPDATE sync_peers SET last_sync_at = ?").run(STAMP);
		db.prepare(`INSERT INTO exchange_waiting (peer_device_id, stream, memory_key, op_id, op_type,
			reason, tried_at) VALUES ('peer', 'space:team', 'key', 'op', 'delete', 'two_copies', ?)`).run(
			STAMP,
		);
		db.close();
	});

	it("is shown in every output, with its title only in the list", async () => {
		const list = await cli("unapplied");
		expect(list).toContain(WAITING.replace("a memory", '"Release checklist"'));
		expect(list).toContain("Newer updates from Work laptop in Team notes are waiting too.");
		expect(list).not.toContain("No unapplied changes");
		expect(JSON.parse(await cli("unapplied", "--json"))).toMatchObject({
			entries: [],
			waiting: { devices: [{ peer_device_id: "peer", count: 1 }], hidden: 0 },
		});

		const health = await doctor();
		expect(health).toContain(WAITING);
		expect(health.match(/Sync is incomplete\./g)).toHaveLength(1);
		expect(health).not.toContain("OK: sync looks healthy");
		expect(JSON.parse(await doctor("--json"))).toMatchObject({
			waiting_changes: { devices: [{ count: 1 }] },
		});
		expect(await cli("peers")).toContain(`status: Waiting for your choice. ${WAITING}`);

		const { report, text, json } = await status();
		expect(text).toContain(WAITING);
		expect(report.sync.state).toBe("incomplete");
		expect(await codes()).toContain("sync_waiting");
		expect(health + text + json).not.toContain("Release checklist");
	});

	const COMMANDS = [
		"To see the copies on this device, run `codemem sync duplicates --all-spaces`.",
		"To use only one of them here, run `codemem sync duplicates use <id>`.",
	];

	it("names the commands for choosing a copy", async () => {
		expect((await cli("unapplied")).trimEnd().split("\n").slice(-3)).toEqual(["", ...COMMANDS]);
	});

	it.each([
		["sync tries it again by itself", "UPDATE exchange_waiting SET reason = 'apply_failed'"],
		["every copy was forgotten", "UPDATE memory_items SET active = 0"],
	])("names no command when %s", async (_case, sql) => {
		const db = connect(dbPath);
		db.exec(sql);
		db.close();
		expect(await cli("unapplied")).not.toContain("sync duplicates");
		expect(await cli("peers")).toContain("status: Incomplete.");
	});

	it("is only a number once access to its Space has ended", async () => {
		endAccess();
		const outputs = [
			await cli("unapplied"),
			await cli("unapplied", "--json"),
			await cli("peers"),
			(await status()).text,
			(await status()).json,
		];
		for (const output of outputs)
			expect(output).not.toMatch(/Team notes|Release checklist|two copies|two_copies|deletion/);
		for (const output of [outputs[0], outputs[3]])
			expect(output).toContain("1 change is waiting in a Space not available on this device.");
		expect(outputs[2]).toContain("status: ok");
		expect(await codes()).toContain("sync_waiting");
	});
});

it("names a device that a removal couldn't be delivered to, while its Space is visible", async () => {
	const db = connect(dbPath);
	db.prepare(`INSERT INTO withheld_notices (peer_device_id, op_id, memory_key, scope_id,
		withheld_at) VALUES ('peer', 'op', 'key', 'team', ?)`).run(STAMP);
	db.close();
	const said = "A removal couldn't be delivered to Work laptop.";

	expect(await doctor()).toContain(said);
	expect(JSON.parse(await doctor("--json"))).toMatchObject({
		undelivered_removals: [{ peer_device_id: "peer", count: 1 }],
	});

	endAccess();
	expect(await doctor()).not.toContain(said);
});

it("names a memory too large to send, while it is still that memory", async () => {
	const db = connect(dbPath);
	const memory = db
		.prepare("SELECT title, import_key AS key, rev FROM memory_items WHERE scope_id = 'team'")
		.get() as { title: string; key: string; rev: number };
	db.prepare(`INSERT INTO withheld_notices (peer_device_id, op_id, memory_key, scope_id,
		withheld_at) VALUES ('peer', ?, ?, 'team', ?)`).run(
		`row:${memory.rev}:team:${memory.key}`,
		memory.key,
		STAMP,
	);
	const said = "A memory is too large to send to Work laptop. Shorten it to send it.";

	const text = await doctor();
	expect(text).toContain(said);
	expect(text).toContain(`  ${memory.title}`);
	// Not as a removal.
	expect(text).not.toContain("couldn't be delivered");
	expect(JSON.parse(await doctor("--json"))).toMatchObject({
		unsent_memories: [{ peer_device_id: "peer", count: 1, titles: [memory.title] }],
	});

	db.prepare("UPDATE memory_items SET rev = rev + 1 WHERE import_key = ?").run(memory.key);
	db.close();
	expect(await doctor()).not.toContain(said);
});

it("adds nothing to any output while no change waits", async () => {
	const { report, json } = await status();
	expect(report.attention.map((item) => item.code)).not.toContain("sync_waiting");
	for (const output of [
		json,
		await cli("unapplied", "--json"),
		await cli("peers", "--json"),
		await doctor("--json"),
	])
		expect(output).not.toMatch(/"waiting"|"waiting_changes"/);
});
