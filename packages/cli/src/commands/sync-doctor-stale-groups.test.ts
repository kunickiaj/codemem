import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
	refuseDevice,
} from "../../../core/src/space-denial-test-fixtures.js";
import { syncCommand } from "./sync.js";
import { staleGroupLines, staleGroupsJson } from "./sync-doctor-stale-groups.js";

const URL_A = "https://coordinator.example.test";
const SAME_EPOCH =
	"Current scope snapshot cannot revive cached revoked membership at the same epoch.";
const PRIVATE = "device-1234 at https://private.example.test refused the key";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-doctor-stale-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PLUGIN_LOG", "0");
	for (const name of ["CODEMEM_SYNC_COORDINATOR_URL", "CODEMEM_SYNC_COORDINATOR_GROUP"])
		vi.stubEnv(name, undefined);
	writeFileSync(join(dir, "config.json"), "{}");
	fixture = await openDeniableStore(dir);
	writeFileSync(
		join(dir, "config.json"),
		JSON.stringify({
			sync_coordinator_url: URL_A,
			sync_coordinator_groups: ["stuck", "healthy", "refusing", "odd"],
		}),
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function refreshed(group: string, error: string | null, coordinator = URL_A) {
	fixture.store.db
		.prepare(`INSERT INTO scope_membership_cache_state(coordinator_id, group_id, last_refresh_at,
				last_success_at, last_error, updated_at)
			VALUES (?, ?, '2026-04-03T00:00:00Z', '2026-04-01T00:00:00Z', ?, '2026-04-03T00:00:00Z')`)
		.run(coordinator, group, error);
}

async function doctor(...extra: string[]) {
	const lines: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
	const args = ["--db-path", fixture.dbPath, "--config", join(dir, "config.json")];
	await syncCommand.parseAsync(["doctor", ...args, ...extra], { from: "user" });
	log.mockRestore();
	return lines;
}

it("names only the configured groups that kept an old list and don't refuse this device", async () => {
	refreshed("stuck", SAME_EPOCH);
	refreshed("healthy", null);
	refreshed("refusing", "Coordinator membership snapshot failed (403)");
	refreshed("left-group", SAME_EPOCH);
	refreshed("odd", SAME_EPOCH, "https://other.example.test");
	refuseDevice(fixture.store, { coordinatorId: URL_A, groupId: "refusing" });

	const lines = await doctor();

	const about = (group: string) => lines.filter((line) => line.includes(`roup ${group}`));
	expect(about("stuck")).toEqual([
		"- Group stuck: its member list can't be refreshed, so this device doesn't learn of new members. It last worked at 2026-04-01T00:00:00Z. Ask the group's admin to turn the affected device off and on again. That repairs it on a coordinator of 0.53 or newer.",
	]);
	expect(about("refusing")).toEqual([expect.stringContaining("removed this device from")]);
	expect([...about("healthy"), ...about("left-group"), ...about("odd")]).toEqual([]);
	expect(lines.filter((line) => line === "- Sync is incomplete.")).toHaveLength(1);
	expect(lines.join("\n")).not.toContain("example.test");
});

it("marks the device as not healthy, and keeps an unknown reason out of the text", async () => {
	refreshed("odd", PRIVATE);

	const text = (await doctor()).join("\n");
	const report = JSON.parse((await doctor("--json")).join("\n"));

	expect(text).toContain("an error codemem doesn't recognise");
	expect(text).not.toContain("device-1234");
	expect(report.ok).toBe(false);
	expect(report.issues).toContain("group member list not refreshed");
	expect(report.stale_groups).toEqual([
		{
			group_id: "odd",
			last_success_at: "2026-04-01T00:00:00Z",
			cause: "unknown",
			error: PRIVATE,
		},
	]);
});

it("says nothing about a group whose last refresh worked", async () => {
	refreshed("healthy", null);

	const lines = (await doctor()).join("\n");

	expect(lines).not.toContain("member list");
	expect(lines).not.toContain("Sync is incomplete.");
});

it.each([
	["Current scope snapshot superseded by cached membership.", "superseded", "later refresh"],
	[
		"Current scope snapshot conflicts with cached authority or epoch.",
		"superseded",
		"later refresh",
	],
	["Coordinator membership snapshot failed (500)", "coordinator_status", "HTTP 500"],
	["fetch failed", "unreachable", "Check your network"],
	["The operation was aborted due to timeout", "unreachable", "Check your network"],
	["fetch failed for https://private.example.test", "unknown", "doesn't recognise"],
])("gives advice for %s", (error, cause, advice) => {
	const groups = [{ group_id: "g", last_success_at: null, error }];

	expect(staleGroupLines(groups)[0]).toContain("It has never worked.");
	expect(staleGroupLines(groups)[0]).toContain(advice);
	expect(staleGroupsJson(groups)[0]?.cause).toBe(cause);
});

it("caps the reason and takes control characters out of it", () => {
	const [entry] = staleGroupsJson([
		{ group_id: "g", last_success_at: null, error: `\u001b[31m${"x".repeat(500)}` },
	]);

	expect(entry?.error).toHaveLength(200);
	expect(entry?.error).not.toContain("\u001b");
});
