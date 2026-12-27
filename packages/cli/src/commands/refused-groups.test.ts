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
} from "../../../core/src/space-denial-test-fixtures.js";
import { createStatusCommand } from "./status.js";
import { syncCommand } from "./sync.js";
import { refusedGroupLines } from "./sync-doctor-hidden.js";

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

/** What both commands print, with settings that only the given file has. */
async function run(settings: object, { json = false } = {}) {
	const config = join(dir, "other-config.json");
	writeFileSync(config, JSON.stringify(settings));
	const printed: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
	const args = ["--db-path", fixture.dbPath, "--config", config, ...(json ? ["--json"] : [])];
	await syncCommand.parseAsync(["doctor", ...args], { from: "user" });
	const doctor = printed.join("\n");
	let status = "";
	const command = createStatusCommand({
		fetch: vi.fn().mockRejectedValue(new Error("no Viewer")),
		writeStdout: (text) => {
			status = text;
		},
		setExitCode: () => {},
	});
	await new Command().addCommand(command).parseAsync(["status", ...args], { from: "user" });
	return { doctor, status };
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

it("words each reason", () => {
	const line = (reason: string) =>
		refusedGroupLines([{ group_id: "a", reason, in_settings: false }])[0];
	expect(line("device_disabled")).toMatch(/^The coordinator disabled this device in group a\./);
	expect(line("device_revoked")).toMatch(/^The coordinator blocked this device in group a\./);
	expect(line("later_reason")).toMatch(/^The coordinator refuses this device in group a\./);
});
