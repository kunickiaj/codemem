import { AdminSecretAddressError, type RefusedAccessReport } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { printRefusedAccess, refusedAccessJson } from "./sync-doctor-refused-access.js";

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

it("says why the admin secret wasn't sent, instead of nothing", () => {
	const { reason, message } = new AdminSecretAddressError("invited_address");
	const refused: RefusedAccessReport = { state: "secret_not_sent", reason, message };
	const log = vi.spyOn(console, "log").mockImplementation(() => {});

	printRefusedAccess(refused, {});

	expect(log).toHaveBeenCalledExactlyOnceWith(
		`- codemem didn't check whether removed or excluded devices still have access. ${message}`,
	);
	expect(refusedAccessJson(refused)).toEqual({
		refused_access: { state: "secret_not_sent", reason: "invited_address" },
	});
});

it("says that the commands need the admin secret when it shows an earlier check without one", () => {
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const hint =
		"  This is an earlier check. To run these commands here, set CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET first.";

	printRefusedAccess(report("codemem x"), {});
	expect(log).not.toHaveBeenCalledWith(hint);
	printRefusedAccess({ ...report("codemem x"), withoutSecret: true } as RefusedAccessReport, {});
	expect(log).toHaveBeenLastCalledWith(hint);
});
