/* `status` and `sync doctor` name each group that refuses this device, also when nothing is hidden. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
	refuseDevice,
	writeBefore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { createStatusCommand } from "./status.js";
import { syncCommand } from "./sync.js";
import {
	printHiddenMemories,
	refusedGroupLines,
	withheldSessionLines,
} from "./sync-doctor-hidden.js";

const COORDINATOR = "https://coordinator.example.test";
const HIDDEN = "Memories received from other devices in its Spaces are hidden here";
const SETTINGS = { sync_coordinator_url: COORDINATOR, sync_coordinator_groups: ["garden-team"] };
let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-refused-groups-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	for (const name of ["URL", "GROUP", "GROUPS"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The options of both commands, with settings that only the given file has. */
function options(settings: object, json: boolean): string[] {
	const config = join(dir, "other-config.json");
	writeFileSync(config, JSON.stringify(settings));
	return ["--db-path", fixture.dbPath, "--config", config, ...(json ? ["--json"] : [])];
}

async function runDoctor(settings: object, json = false): Promise<string> {
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
	await syncCommand.parseAsync(["doctor", ...options(settings, json)], { from: "user" });
	return printed.join("\n");
}

async function runStatus(settings: object, json = false): Promise<string> {
	let status = "";
	const command = createStatusCommand({
		fetch: vi.fn().mockRejectedValue(new Error("no Viewer")),
		writeStdout: (text) => {
			status = text;
		},
		setExitCode: () => {},
	});
	const args = ["status", ...options(settings, json)];
	await new Command().addCommand(command).parseAsync(args, { from: "user" });
	return status;
}

/** What both commands print. */
async function run(settings: object, { json = false } = {}) {
	return { doctor: await runDoctor(settings, json), status: await runStatus(settings, json) };
}

it("names the group, the reason and where new memories go, while sync is off", async () => {
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "garden-team" });
	const line = `The coordinator removed this device from group garden-team. ${HIDDEN}. New memories that would go to one of the group's Spaces are saved in Local only.`;

	const text = await run(SETTINGS);
	expect(text.doctor).toContain(`\n- ${line}`);
	expect(text.status).toContain(`\n- warning: ${line}`);

	const json = await run(SETTINGS, { json: true });
	const [doctor, status] = [JSON.parse(json.doctor), JSON.parse(json.status)];
	const groups = [
		{
			group_id: "garden-team",
			reason: "device_removed",
			in_settings: true,
			answers_again: false,
			still_shown_spaces: [],
		},
	];
	expect(doctor).toMatchObject({ refused_groups: groups, hidden_memories: [] });
	expect(status.sync).toEqual({ state: "disabled", refused_groups: groups });
	expect(json.doctor + json.status).not.toContain(COORDINATOR);
	expect(status.attention).toContainEqual({
		code: "group_refuses_device",
		severity: "warning",
		message: line,
	});
});

it.each([
	["another group", { ...SETTINGS, sync_coordinator_groups: ["other-team"] }],
	["another coordinator", { ...SETTINGS, sync_coordinator_url: "https://other.example.test" }],
	["no coordinator", {}],
])("says nothing about new memories when the settings name %s", async (_name, settings) => {
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "garden-team" });
	const { doctor, status } = await run(settings);
	const line = `The coordinator removed this device from group garden-team. ${HIDDEN}.`;
	expect(doctor).toContain(line);
	expect(status).toContain(line);
	expect(doctor + status).not.toContain("Local only");
});

it("doesn't say hidden for memories that doctor lists as still shown", async () => {
	const { authorizedScopeId, unauthorizedScopeId } = fixture.spaces;
	const spaces = [authorizedScopeId, unauthorizedScopeId].sort();
	// The fixture's Spaces are recorded under another address of the coordinator.
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "fixture-group" });
	const settings = { ...SETTINGS, sync_coordinator_groups: ["fixture-group"] };
	const line = `The coordinator removed this device from group fixture-group. Memories in these Spaces are still shown, because this device recorded them under another coordinator address: ${spaces.join(", ")}. Memories received from other devices in the group's other Spaces are hidden here. New memories that would go to one of those other Spaces are saved in Local only.`;

	const { doctor, status } = await run(settings);
	expect(doctor).toContain(`\n- ${line}`);
	expect(status).toContain(`\n- warning: ${line}`);
	for (const space of spaces)
		expect(doctor).toMatch(new RegExp(`- Still shown: \\d+ in Space ${space}\\.`));
	expect(doctor + status).not.toContain(HIDDEN);

	const json = await run(settings, { json: true });
	const [inDoctor, inStatus] = [JSON.parse(json.doctor), JSON.parse(json.status).sync];
	expect(inStatus.refused_groups).toEqual(inDoctor.refused_groups);
	expect(inDoctor.refused_groups[0].still_shown_spaces).toEqual(spaces);
	expect(inDoctor.hidden_memories).toEqual([]);
	const listed = inDoctor.unclear_memories.map((entry: { space_id: string }) => entry.space_id);
	expect(listed.sort()).toEqual(spaces);
});

it("describes one state when a refusal is stored while doctor reads", async () => {
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "fixture-group" });
	const stored = writeBefore("reason, denied_at FROM", fixture.dbPath, (db) =>
		fixture.deny("", db as never),
	);
	const report = JSON.parse(await runDoctor(SETTINGS, true));
	expect(stored()).toBe(true);
	const spaces = report.unclear_memories.map((entry: { space_id: string }) => entry.space_id);
	expect(spaces).toHaveLength(2);
	expect(report.hidden_memories).toEqual([]);
	expect(report.refused_groups).toHaveLength(1);
	expect(report.refused_groups[0].still_shown_spaces).toEqual(spaces);
});

it.each([
	["doctor", runDoctor],
	["status", runStatus],
])("%s doesn't say that a group both refuses and accepts this device", async (_name, command) => {
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "garden-team" });
	const at = "2026-12-20T00:00:00.000Z";
	recordAnswers({ succeededAt: at, restoredAt: null });
	const lifted = writeBefore("access_restored_at", fixture.dbPath, (db) => {
		db.exec("DELETE FROM space_read_denials");
		db.prepare("UPDATE scope_membership_cache_state SET access_restored_at = ?").run(at);
	});
	const during = await command(SETTINGS);
	expect(lifted()).toBe(true);
	expect(during).toContain(HIDDEN);
	expect(during).not.toContain(NOT_SYNCED);
	const after = await command(SETTINGS);
	expect(after).not.toContain(HIDDEN);
	expect(after).toContain(NOT_SYNCED);
});

it("prints no control character from the ID of a group or a Space", async () => {
	const [group, space] = ["garden\u001b[2Jteam", "space\u001b]0;title\u0007"];
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: group });
	recordAnswers({ succeededAt: "2026-12-20T00:00:00.000Z", restoredAt: "2026-12-20" }, group);
	fixture.store.db.pragma("foreign_keys = OFF");
	for (const table of ["replication_scopes", "scope_memberships", "memory_items"])
		fixture.store.db
			.prepare(`UPDATE ${table} SET scope_id = ? WHERE scope_id = ?`)
			.run(space, fixture.spaces.unauthorizedScopeId);
	const { doctor, status } = await run(SETTINGS);
	expect(doctor).toContain("in Space space ]0;title ");
	for (const text of [doctor, status]) {
		expect(text).toContain("garden [2Jteam");
		expect(text.replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
	}
	const refusal = { group_id: "g", reason: "device_removed", in_settings: false };
	const lines = [
		...refusedGroupLines([{ ...refusal, answers_again: false, still_shown_spaces: [space] }]),
		...withheldSessionLines([{ space_id: space, sessions: 1, reason: "device_removed" }]),
	];
	const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(line));
	printHiddenMemories({ hidden: [], unclear: [{ space_id: space, memories: 1 }] });
	log.mockRestore();
	expect(lines).toHaveLength(3);
	for (const line of lines) expect(line).not.toMatch(/\p{Cc}/u);
});

it("says nothing without a refusal of this device and its key for the whole group", async () => {
	const { store, deny } = fixture;
	deny();
	for (const column of ["device_id", "key_id"]) {
		refuseDevice(store, { coordinatorId: COORDINATOR, groupId: column });
		store.db.exec(
			`UPDATE space_read_denials SET ${column} = 'another' WHERE group_id = '${column}'`,
		);
	}
	const { doctor, status } = await run(SETTINGS, { json: true });
	expect(JSON.parse(doctor).refused_groups).toEqual([]);
	expect(JSON.parse(status).sync).toEqual({ state: "disabled" });
	expect(status).not.toContain("group_refuses_device");
});

/** What refreshes of the group's memberships recorded. */
function recordAnswers(
	state: { succeededAt: string; restoredAt: string | null },
	group = "garden-team",
) {
	fixture.store.db
		.prepare(`INSERT OR REPLACE INTO scope_membership_cache_state(coordinator_id, group_id,
			last_refresh_at, last_success_at, updated_at, access_restored_at)
			VALUES (?, ?, ?, ?, ?, ?)`)
		.run(
			COORDINATOR,
			group,
			state.succeededAt,
			state.succeededAt,
			state.succeededAt,
			state.restoredAt,
		);
}
const AGAIN = "The group answers this device again";
const NOT_SYNCED =
	"Group garden-team accepts this device again, but this device hasn't synced since.";

it("says that a refusing group answers again, until its access is confirmed", async () => {
	refuseDevice(fixture.store, { coordinatorId: COORDINATOR, groupId: "garden-team" });
	recordAnswers({ succeededAt: "2000-01-01T00:00:00.000Z", restoredAt: null });
	const before = await run(SETTINGS);
	expect(before.doctor + before.status).not.toContain(AGAIN);

	recordAnswers({ succeededAt: "2999-01-01T00:00:00.000Z", restoredAt: null });
	const { doctor, status } = await run(SETTINGS);
	expect(doctor).toContain(AGAIN);
	expect(status).toContain(AGAIN);
});

it("says that access came back until this device has synced", async () => {
	const { db } = fixture.store;
	const restoredAt = "2026-12-20T00:00:00.000Z";
	recordAnswers({ succeededAt: restoredAt, restoredAt });
	const { doctor, status } = await run(SETTINGS);
	expect(doctor).toContain(`\n- ${NOT_SYNCED}`);
	expect(status).toContain(`\n- warning: ${NOT_SYNCED}`);
	const json = await run(SETTINGS, { json: true });
	expect(JSON.parse(json.doctor).restored_groups).toEqual(["garden-team"]);
	expect(JSON.parse(json.status).sync.restored_groups).toEqual(["garden-team"]);

	const synced = db.prepare(`INSERT OR REPLACE INTO sync_peers(peer_device_id, last_sync_at,
		created_at) VALUES ('laptop', ?, '2026-12-01T00:00:00.000Z')`);
	synced.run("2026-12-19T00:00:00.000Z");
	expect((await run(SETTINGS)).status).toContain(NOT_SYNCED);
	synced.run("2026-12-21T00:00:00.000Z");
	const after = await run(SETTINGS);
	expect(after.doctor + after.status).not.toContain(NOT_SYNCED);
});

it.each([
	["https://coord.example.test", false],
	["http://127.0.0.1:7347", true],
])("sync doctor says when %s keeps it from confirming a refusal: %s", async (url, said) => {
	const { doctor } = await run({ ...SETTINGS, sync_coordinator_url: url });
	expect(doctor.includes("doesn't start with https://")).toBe(said);
});

it("words each reason", () => {
	const line = (reason: string) =>
		refusedGroupLines([
			{ group_id: "a", reason, in_settings: false, answers_again: false, still_shown_spaces: [] },
		])[0];
	expect(line("device_disabled")).toMatch(/^The coordinator disabled this device in group a\./);
	expect(line("device_revoked")).toMatch(/^The coordinator blocked this device in group a\./);
	expect(line("later_reason")).toMatch(/^The coordinator refuses this device in group a\./);
});
