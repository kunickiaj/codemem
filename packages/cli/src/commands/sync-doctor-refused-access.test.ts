import type { RefusedAccessReport } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { printRefusedAccess } from "./sync-doctor-refused-access.js";

afterEach(() => vi.restoreAllMocks());

const report = (command: string | null): RefusedAccessReport => ({
	state: "checked",
	checkedAt: "2026-12-28T12:00:00.000Z",
	uncheckedGroups: [],
	entries: [
		{
			groupId: "group-a",
			scopeId: "space-a",
			spaceLabel: "Work",
			deviceId: "phone",
			deviceName: "Phone",
			reason: "person_removed",
			command,
			instead: command ? null : "No single command ends this.",
		},
	],
});

function lastLine(command: string | null, options: Parameters<typeof printRefusedAccess>[1]) {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	printRefusedAccess(report(command), options);
	return log.mock.lastCall?.[0];
}

it.each([
	[{ config: "other.json" }, "--config"],
	[{ dbPath: "other.sqlite" }, "--db-path"],
	[{ db: "other.sqlite", config: "other.json" }, "--db-path and --config"],
])("says to repeat the options that this check used: %o", (options, names) => {
	expect(lastLine("codemem x", options)).toBe(
		`  Run these commands with the same ${names} as this one.`,
	);
});

it("says nothing about options that weren't given, or without a command", () => {
	expect(lastLine("codemem x", {})).toContain("To end the access: codemem x");
	expect(lastLine(null, { config: "other.json" })).toContain("No single command ends this.");
});

it("names both places where the admin secret can be when it finds none", () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	printRefusedAccess({ state: "no_admin_secret" }, {});
	expect(log).toHaveBeenCalledExactlyOnceWith(
		"- codemem didn't check whether removed or excluded devices still have access, because it found no coordinator admin secret in the config or in CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET.",
	);
});
