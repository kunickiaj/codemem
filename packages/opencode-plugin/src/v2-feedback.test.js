import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
	feedbackDiagnostics,
	registerFeedback,
	viewerFeedback,
} from "../.opencode/lib/v2-feedback.js";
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

const user = { type: "user", id: "prompt" };
const assistant = { type: "assistant", id: "reply" };
const idle = { type: "idle", outcome: "succeeded" };
const sampleBinding = "a".repeat(64);

async function suggestionFixture(history) {
	const location = { directory: "/checkout", project: { id: "project" }, current: () => true };
	const session = {
		get: vi.fn(async () => ({ id: "s", projectID: "project", location })),
		context: vi.fn(async () => history),
	};
	const item = { target: "chosen", excerpt: "fact" };
	const reviewTurn = vi.fn(async () => ({
		targets: [{ target: "other", excerpt: "unrelated" }, item],
		suggested: item.target,
	}));
	const rpc = { register: (_, handlers) => handlers };
	const handlers = await registerFeedback(
		{ session, rpc, location },
		{
			abortController: new AbortController(),
			runtime: { reviewTurn },
		},
		location,
	);
	const invoke = (resume, signal = new AbortController().signal) =>
		handlers.suggestTurn(
			{
				sessionId: "s",
				assistantId: assistant.id,
				sampleBinding,
				resume,
			},
			{ signal },
		);
	return { invoke, session, reviewTurn, item };
}

it("only returns the sampled item for a unique prompt within the host idle boundaries", async () => {
	const w = await suggestionFixture([
		{ type: "user", id: "old" },
		idle,
		user,
		{ type: "assistant", id: "tool" },
		assistant,
		idle,
	]);
	expect(await w.invoke()).toEqual({ messageId: user.id, item: w.item });
	expect(w.reviewTurn).toHaveBeenCalledWith(
		{
			kind: "listTurn",
			sessionId: "s",
			messageId: user.id,
			sampleBinding,
		},
		expect.anything(),
	);
	w.reviewTurn.mockResolvedValueOnce({ targets: [w.item] });
	expect(await w.invoke()).toEqual({ unavailable: true });
});

it("rechecks a previous suggestion without sampling or accepting a different turn or version", async () => {
	const w = await suggestionFixture([user, assistant, idle]);
	const resume = { messageId: user.id, target: "chosen", version: 0 };
	const entry = { ...w.item, version: 0 };
	w.reviewTurn.mockResolvedValue({ targets: [entry] });
	expect(await w.invoke(resume)).toEqual({ messageId: user.id, item: entry });
	expect(w.reviewTurn.mock.calls[0][0].sampleBinding).toBeUndefined();
	expect(await w.invoke({ ...resume, messageId: "other" })).toEqual({ unavailable: true });
	expect(await w.invoke({ ...resume, version: 1 })).toEqual({ unavailable: true });
});

it.each([
	["missing idle", [user, assistant]],
	["steered", [user, { type: "user", id: "second" }, assistant, idle]],
	["another reply", [user, { type: "assistant", id: "other" }, idle]],
	["previous execution", [user, idle, assistant, idle]],
	["failed", [user, assistant, { ...idle, outcome: "failed" }]],
	["compacted", [{ type: "compaction" }, user, assistant, idle]],
	["missing prompt", [assistant, idle]],
	["out of order", [assistant, user, idle]],
])("does not sample when the host link is ambiguous: %s", async (_, history) => {
	const w = await suggestionFixture(history);
	expect(await w.invoke()).toEqual({ unavailable: true });
	expect(w.reviewTurn).not.toHaveBeenCalled();
});

it.each(["AbortError", "TimeoutError"])("stops during the idle wait on %s", async (name) => {
	const w = await suggestionFixture([user, assistant]);
	const caller = new AbortController();
	const before = feedbackDiagnostics();
	w.session.context.mockImplementationOnce(async () => {
		setImmediate(() => caller.abort(new DOMException("stopped", name)));
		return [user, assistant];
	});
	expect(await w.invoke(undefined, caller.signal)).toEqual({ unavailable: true });
	expect(w.session.context).toHaveBeenCalledOnce();
	expect(w.reviewTurn).not.toHaveBeenCalled();
	const after = feedbackDiagnostics();
	expect(after.idlePending).toBe(before.idlePending + 1);
	expect(after.timeout).toBe(before.timeout + Number(name === "TimeoutError"));
	expect(after.rpcFailure).toBe(before.rpcFailure);
});

it("recovers on the last idle check and records aggregate reasons only", async () => {
	const history = [user, assistant];
	const w = await suggestionFixture([...history, idle]);
	const before = feedbackDiagnostics();
	w.session.context.mockResolvedValueOnce(history).mockResolvedValueOnce(history);
	expect(await w.invoke()).toEqual({ messageId: user.id, item: w.item });
	expect(w.reviewTurn).toHaveBeenCalledOnce();
	w.session.context.mockRejectedValueOnce(new Error("private-message"));
	expect(await w.invoke()).toEqual({ unavailable: true });
	const after = feedbackDiagnostics();
	expect(after.idlePending).toBe(before.idlePending + 1);
	expect(after.idleRecovered).toBe(before.idleRecovered + 1);
	expect(after.rpcFailure).toBe(before.rpcFailure + 1);
	expect(Object.values(after).every(Number.isSafeInteger)).toBe(true);
	expect(JSON.stringify(after)).not.toContain("private-message");
});

it.each([
	["changed prompt", [{ ...user, id: "other" }, assistant, idle]],
	["changed reply", [user, { ...assistant, id: "other" }, idle]],
	["interrupted", [user, assistant, { ...idle, outcome: "interrupted" }]],
	["steering", [user, user, assistant, idle]],
	["compaction", [user, { type: "compaction" }, assistant, idle]],
])("never samples after a delayed idle with %s", async (_, history) => {
	const w = await suggestionFixture(history);
	w.session.context.mockResolvedValueOnce([user, assistant]);
	expect(await w.invoke()).toEqual({ unavailable: true });
	expect(w.reviewTurn).not.toHaveBeenCalled();
});

it("checks ownership before and after reading the host execution", async () => {
	const w = await suggestionFixture([user, assistant, idle]);
	w.session.get.mockResolvedValueOnce(null);
	expect(await w.invoke()).toEqual({ unavailable: true });
	expect(w.session.context).not.toHaveBeenCalled();
	w.session.context.mockImplementationOnce(async () => {
		w.session.get.mockResolvedValueOnce(null);
		return [user, assistant, idle];
	});
	expect(await w.invoke()).toEqual({ unavailable: true });
	expect(w.reviewTurn).not.toHaveBeenCalled();
});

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
