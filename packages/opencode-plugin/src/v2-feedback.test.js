import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { viewerFeedback } from "../.opencode/lib/v2-feedback.js";
import { CodememFeedback } from "../rpc.js";

it("uses portable schemas without patterns rejected by the pinned OpenCode host", () => {
	expect(JSON.stringify(CodememFeedback)).not.toContain('"pattern":');
	expect(CodememFeedback.events).toEqual({});
	const item = CodememFeedback.methods.listTurn.output.oneOf[0].properties.targets.items;
	expect(item.properties.empty).toEqual({ const: true });
	expect(item.required).not.toContain("empty");
	expect(item.additionalProperties).toBe(false);
});

it("requests empty retrieval diagnostics when listing a turn", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ csrfToken: "fixture" }))
		.mockResolvedValueOnce(Response.json({}, { headers: { "X-Codemem-Checkout": "matched" } }))
		.mockResolvedValueOnce(Response.json({ targets: [{ empty: true }] }));
	vi.stubGlobal("fetch", fetch);
	const review = viewerFeedback(`${origin}/api/pack`, () => true);
	const result = await review(
		{ kind: "listTurn", sessionId: "session", messageId: "message" },
		{
			directory: "/checkout",
			signal: new AbortController().signal,
			owned: async () => true,
		},
	);
	expect(fetch.mock.calls[2][1].headers["X-Codemem-Turn-Empty"]).toBe("1");
	expect(result).toEqual({ targets: [{ empty: true }] });
});

const origin = "http://127.0.0.1:7337";
const operation = {
	kind: "rateTurn",
	sessionId: "session",
	messageId: "message",
	action: "missing",
	correction: "private correction",
	target: crypto.randomUUID(),
	version: 0,
};
afterEach(() => vi.unstubAllGlobals());

it.each(["remote", "redirect", "identity", "checkout", "moved", "stale", "saved"])(
	"only posts to the paired local checkout: %s",
	async (mode) => {
		const calls = [];
		vi.stubGlobal("fetch", async (url, init) => {
			calls.push({ url, init });
			if (url.endsWith("/session")) return Response.json({ csrfToken: "fixture" });
			if (url.endsWith("/prompt-pack-profile")) {
				if (mode === "redirect") return Response.redirect("https://example.invalid");
				const headers = mode === "checkout" ? {} : { "X-Codemem-Checkout": "matched" };
				return Response.json({ paired: mode !== "identity" }, { headers });
			}
			return Response.json({ saved: true }, { status: mode === "stale" ? 409 : 200 });
		});
		const base = mode === "remote" ? "http://192.0.2.1:7337" : origin;
		const review = viewerFeedback(`${base}/api/pack`, (profile) => profile.paired);
		const result = await review?.(operation, {
			directory: "/checkout",
			signal: new AbortController().signal,
			owned: async () => mode !== "moved",
		});
		expect(result).toEqual(mode === "saved" ? { saved: true } : undefined);
		if (mode === "remote") {
			expect(calls).toEqual([]);
			return;
		}
		expect(calls.every((c) => c.init.redirect === "error" && c.init.cache === "no-store")).toBe(
			true,
		);
		expect(calls[1].init.headers["X-Codemem-Checkout"]).toBe(
			createHash("sha256").update("/checkout").digest("hex"),
		);
		const posts = calls.filter((c) => c.init.method === "POST");
		if (!["saved", "stale"].includes(mode)) {
			expect(posts).toEqual([]);
			return;
		}
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toBe(`${origin}/api/account/learning`);
		expect(posts[0].init.headers).toMatchObject({
			Origin: origin,
			"X-Codemem-Account-Csrf": "fixture",
		});
		expect(JSON.parse(posts[0].init.body)).toEqual({ operation });
	},
);
