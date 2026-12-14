import { afterEach, expect, it, vi } from "vitest";
import { loadSpacePlacement } from "./space-placement";

afterEach(() => vi.unstubAllGlobals());

const project = { id: "project-id", label: "Ledger", memoryCount: null };
const space = {
	id: "space-id",
	label: "North",
	placementEvidence: "incomplete",
	projects: [project],
};
const payload = { spaces: [space], reviewProjects: [{ id: project.id, label: project.label }] };

it("requests verified placement without caller filters and preserves unknown memory counts", async () => {
	const fetch = vi.fn(() => Promise.resolve(Response.json(payload)));
	vi.stubGlobal("fetch", fetch);

	await expect(loadSpacePlacement({})).resolves.toEqual({ ...payload, localProjects: [] });
	expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/space-placement", {
		signal: expect.any(AbortSignal),
	});
});

it.each([
	{ ...payload, spaces: [] },
	{ ...payload, spaces: [{ ...space, placementEvidence: "unverified" }] },
	{ ...payload, spaces: [{ ...space, projects: [{ ...project, memoryCount: -1 }] }] },
	{ ...payload, reviewProjects: [{ id: project.id }] },
	null,
])("rejects an unproven or malformed placement response: %j", async (body) => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body)));

	await expect(loadSpacePlacement({})).rejects.toThrow("Invalid Space placement response");
});
