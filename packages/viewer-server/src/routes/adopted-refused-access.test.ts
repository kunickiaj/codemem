import type { MemoryStore } from "@codemem/core";
import * as core from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { adoptedRefusedAccessRoutes } from "./adopted-refused-access.js";

vi.mock("@codemem/core", async (original) => ({
	...(await original<typeof core>()),
	readRefusedAccessReport: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

it("answers from the stored check and asks the coordinator nothing", async () => {
	const asked = vi.spyOn(globalThis, "fetch");
	const entry = {
		groupId: "group",
		scopeId: "space",
		spaceLabel: "Engineering",
		deviceId: "device-b",
		deviceName: "Desktop",
		reason: "excluded" as const,
		through: "It has access through Team t.",
		command: "codemem coordinator domain access group space --remove-device device-b",
		instead: null,
	};
	vi.mocked(core.readRefusedAccessReport).mockReturnValue({
		state: "checked",
		checkedAt: new Date().toISOString(),
		// A check that an older version stored doesn't say what gives the access.
		entries: [entry, { ...entry, through: undefined }],
		uncheckedGroups: [],
	});
	const routes = adoptedRefusedAccessRoutes(
		() => ({ db: {}, dbPath: "mem.sqlite" }) as MemoryStore,
		() => ({}),
	);

	const item = {
		device: "Desktop",
		space: "Engineering",
		why: "although it's excluded in a Team's device review",
		command: entry.command,
		instead: null,
	};

	const response = await routes.request("/api/sync/devices/refused-access");

	expect(await response.json()).toEqual({
		summary:
			"Devices still had access in 2 places after a removal or exclusion, when checked just now.",
		items: [
			{ ...item, through: "It has access through Team t." },
			{ ...item, through: null },
		],
	});
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(asked).not.toHaveBeenCalled();
});
