import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ showGlobalNotice: vi.fn() }));
vi.mock("./notice", () => mocks);

import { installAdoptedGroupNotice, loadAdoptedGroups } from "./adopted-group";

afterEach(() => {
	vi.unstubAllGlobals();
	mocks.showGlobalNotice.mockReset();
});

async function answered(response: Response) {
	const target = { fetch: vi.fn(async () => response) as unknown as typeof fetch };
	installAdoptedGroupNotice(target);
	const received = await target.fetch("/api/sync/anything", { method: "POST" });
	const body = await received.text();
	await new Promise((done) => setTimeout(done, 0));
	return body;
}

describe("a refused change", () => {
	const refusal = { error: "group_adopted", detail: "The coordinator manages this group." };

	it("shows the server's reason, and leaves the answer for the caller", async () => {
		const body = await answered(Response.json(refusal, { status: 409 }));
		expect(mocks.showGlobalNotice).toHaveBeenCalledWith(refusal.detail, "warning");
		expect(JSON.parse(body)).toEqual(refusal);
	});

	it.each([
		["another conflict", Response.json({ error: "stale", detail: "x" }, { status: 409 })],
		["a conflict that isn't JSON", new Response("nope", { status: 409 })],
		["a success", Response.json(refusal)],
	])("says nothing for %s", async (_name, response) => {
		await answered(response);
		expect(mocks.showGlobalNotice).not.toHaveBeenCalled();
	});
});

describe("the adopted groups", () => {
	it("are what the server says", async () => {
		const adopted = { groups: ["group-a"], all: true };
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(adopted)),
		);
		expect(await loadAdoptedGroups()).toEqual(adopted);
	});

	it.each([
		["the read fails", () => Promise.reject(new TypeError("fetch failed"))],
		["the server has no such route", async () => new Response("", { status: 404 })],
		["the answer has no list", async () => Response.json({})],
	])("are none when %s", async (_name, fetch) => {
		vi.stubGlobal("fetch", vi.fn(fetch));
		expect(await loadAdoptedGroups()).toEqual({ groups: [], all: false });
	});
});
