import { afterEach, expect, it, vi } from "vitest";

const moduleUrl = new URL("../.opencode/lib/viewer-pack-release.js", import.meta.url);
const { viewerPackRelease } = await import(moduleUrl.href);
const target = {
	packUrl: "http://127.0.0.1:38888/api/pack",
	dbPath: "fixture.sqlite",
	identityTarget: {},
};
const digest = "a".repeat(64);

afterEach(() => vi.unstubAllGlobals());

function prepare(response: Response) {
	const fetch = vi.fn(async (_url: string, _options: RequestInit) => response);
	vi.stubGlobal("fetch", fetch);
	const lifetime = new AbortController();
	const channel = viewerPackRelease(target, "recorder", lifetime.signal);
	const stage = channel.prepare("chat", "attempt");
	expect(stage({ sessionID: "chat", ordinaryDigest: digest, binding: { valid: () => true } })).toBe(
		true,
	);
	const turn = channel.take("chat");
	expect(channel.take("chat")).toBeUndefined();
	return { fetch, lifetime, turn };
}

it("finalizes the same pack once with the original targets", async () => {
	const { fetch, turn } = prepare(Response.json({ pack_text: "current" }));
	expect(await turn.release()).toBe("[codemem context]\ncurrent");
	expect(fetch).toHaveBeenCalledExactlyOnceWith(
		target.packUrl,
		expect.objectContaining({
			method: "POST",
			redirect: "error",
			cache: "no-store",
			headers: { "Content-Type": "application/json", "X-Codemem-Pack": "release" },
			body: JSON.stringify({
				db_path: target.dbPath,
				identity_target: target.identityTarget,
				release: {
					session_id: "chat",
					attempt_id: "attempt",
					ordinary_digest: digest,
				},
			}),
		}),
	);
});

it.each([403, 409])("discards the body of a rejected release (%i)", async (status) => {
	const response = new Response("unsupported", { status });
	const { turn } = prepare(response);
	expect(await turn.release()).toBeUndefined();
	expect(response.bodyUsed).toBe(true);
});

it("ignores unavailable, ambiguous, empty and oversized corrections", async () => {
	for (const response of [
		new Response(null, { status: 204 }),
		Response.json({ pack_text: "x", other: true }),
		Response.json({ pack_text: " " }),
		Response.json({ pack_text: "x".repeat(65537) }),
	]) {
		expect(await prepare(response).turn.release()).toBeUndefined();
	}
});

it("drops a response on shutdown and rejects remote Viewers", async () => {
	const { turn, lifetime } = prepare(Response.json({ pack_text: "late" }));
	const pending = turn.release();
	lifetime.abort();
	expect(await pending).toBeUndefined();
	expect(
		viewerPackRelease(
			{ ...target, packUrl: "http://example.org:38888/api/pack" },
			"recorder",
			new AbortController().signal,
		),
	).toBeUndefined();
});
