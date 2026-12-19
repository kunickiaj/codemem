import { afterEach, expect, it, vi } from "vitest";
import { loadSpacePlacement } from "./space-placement";

afterEach(() => vi.unstubAllGlobals());

const project = { id: "Ledger", label: "Ledger", memoryCount: 3 };
const device = { id: "device-id", name: "This device", thisDevice: true };
const space = { id: "space-id", label: "North", devices: [device], projects: [project] };
const payload = {
	spaces: [space],
	localLabel: "Paired devices",
	localProjects: [],
	reviewProjects: [{ id: project.id, label: project.label }],
};

it("requests the Spaces list without caller filters", async () => {
	const fetch = vi.fn(() => Promise.resolve(Response.json(payload)));
	vi.stubGlobal("fetch", fetch);

	await expect(loadSpacePlacement({})).resolves.toEqual(payload);
	expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/space-placement", {
		signal: expect.any(AbortSignal),
	});
});

it("accepts a device that is in no Space", async () => {
	const empty = {
		spaces: [],
		localLabel: "This device only",
		localProjects: [],
		reviewProjects: [],
	};
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(empty)));

	await expect(loadSpacePlacement({})).resolves.toEqual(empty);
});

it.each([
	{ ...payload, spaces: [{ ...space, devices: [{ id: "x", name: "x" }] }] },
	{ ...payload, spaces: [{ ...space, projects: [{ ...project, memoryCount: -1 }] }] },
	{ ...payload, spaces: [{ ...space, projects: [{ ...project, memoryCount: null }] }] },
	{ ...payload, localLabel: undefined },
	{ ...payload, localProjects: undefined },
	{ ...payload, reviewProjects: [{ id: project.id }] },
	null,
])("rejects a malformed response: %j", async (body) => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

	await expect(loadSpacePlacement({})).rejects.toThrow("Invalid Space placement response");
});
