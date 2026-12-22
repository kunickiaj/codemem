import { afterEach, beforeEach, expect, it, vi } from "vitest";
import setup from "../gui/src/init.ts";

vi.mock("@opencode/plugin", () => ({ default: { defineWindow: (fn) => fn } }));
vi.mock("@opencode/ui", () => ({
	default: Object.fromEntries(
		["row", "col", "button", "field", "text"].map((kind) => [
			kind,
			(props, children) => ({ kind, props, children }),
		]),
	),
}));
beforeEach(() => vi.stubGlobal("task", { defer: (fn) => fn() }));
afterEach(() => vi.unstubAllGlobals());

const turn = { sessionId: "s", messageId: "m" };
const item = {
	target: "one",
	attemptId: "a",
	excerpt: "supplied fact",
	replacement: true,
	rating: null,
	version: 0,
};
const response = (output) => ({ ok: true, json: { output } });
const signal = () => ({
	Connect(fn) {
		this.fire = fn;
	},
});
function windowFixture() {
	const route = { kind: "session", server: "sidecar", sessionId: "s", directory: "/repo" };
	const App = { Route: () => route, RouteChanged: signal() };
	const Layout = { OpenPanel: vi.fn(), ClosePanel: vi.fn(), Focus: vi.fn() };
	const Server = {
		IsLocal: () => true,
		RpcAsync: vi.fn(async (_, method) => {
			if (method === "trainingPreferences") return response({ enabled: true, binding: "current" });
			return response({
				targets: [
					item,
					{ ...item, target: "two", attemptId: "b", excerpt: null, replacement: false },
				],
			});
		}),
	};
	const editor = {
		Text: () => editor.value,
		SetText: (text) => {
			editor.value = text;
		},
	};
	const ctx = {
		services: { App, Layout, Server },
		CreateEditor: () => editor,
		CreateSignal: () => ({ Fire: vi.fn() }),
		FocusChanged: signal(),
		Disposing: signal(),
		AddPanel: (panel) => {
			ctx.panel = panel;
		},
		AddSlot: (slot) => {
			ctx.slot = slot;
		},
	};
	setup(ctx);
	const menu = (extra = {}) => ctx.slot.render({}, { ...turn, role: "user", ...extra });
	const render = (extra = {}) =>
		ctx.panel.render({}, { ...route, width: 260, active: true, ...extra });
	const press = (text) => button(render(), text).props.onPress();
	return {
		ctx,
		route,
		menu,
		render,
		press,
		Layout,
		editor,
		rpc: Server.RpcAsync,
		open: () => menu().props.onPress(),
	};
}
function button(node, text) {
	if (node?.props?.text === text) return node;
	if (Array.isArray(node?.children))
		return node.children.map((child) => button(child, text)).find(Boolean);
}

it.each([
	[[], "Review data unavailable"],
	[[{ ...item, excerpt: null, replacement: false }], "Feedback for the whole attempt"],
	[[{ ...item, excerpt: null, replacement: false, empty: true }], "Codemem found no memories"],
])("labels Desktop review evidence for %j", async (targets, label) => {
	const w = windowFixture();
	expect(w.menu().props.text).toBe("Review Codemem context");
	w.rpc
		.mockResolvedValueOnce(response({ enabled: true, binding: "current" }))
		.mockResolvedValueOnce(response({ targets }));
	await w.open();
	const rendered = JSON.stringify(w.render());
	expect(rendered).toContain(label);
	expect(rendered).not.toContain("supplied by Codemem");
	expect(rendered.includes("found no memories")).toBe(targets[0]?.empty === true);
});

it("opens only the local user message and isolates windows and attempts", async () => {
	const a = windowFixture(),
		b = windowFixture();
	expect(a.ctx.slot.at).toBe("session.message.menu");
	for (const extra of [{ role: "assistant" }, { sessionId: "other" }, { messageId: " " }])
		expect(a.menu(extra)).toBeNull();
	await a.open();
	expect(a.Layout.Focus).toHaveBeenCalledWith("refresh");
	expect(a.rpc).toHaveBeenLastCalledWith("codemem.feedback", "listTurn", turn, {
		server: "local",
		directory: "/repo",
		timeout: 5,
	});
	expect(JSON.stringify(a.render())).toContain("supplied fact");
	expect(JSON.stringify(b.render())).not.toContain("supplied fact");
	expect(JSON.stringify(a.render({ directory: "/other" }))).not.toContain("supplied fact");
	expect(button(a.render(), "Incorrect replacement")).toBeDefined();
	a.editor.SetText("private");
	a.press("Skip");
	expect(a.editor.Text()).toBe("");
	expect(button(a.render(), "Something was missing")).toBeDefined();
	expect(button(a.render(), "Useful")).toBeUndefined();
	a.press("Skip");
	expect(a.Layout.ClosePanel).toHaveBeenCalledOnce();
	expect(a.rpc).toHaveBeenCalledTimes(2);
	b.route.server = "remote";
	expect(b.menu()).toBeNull();
});

it("uses the new mode binding to focus a suggested claim without submitting feedback", async () => {
	const w = windowFixture();
	await w.open();
	w.rpc
		.mockResolvedValueOnce(response({ enabled: true, mode: "active", binding: "new" }))
		.mockResolvedValueOnce(
			response({
				targets: [{ ...item, excerpt: null, target: "other" }, item],
				suggested: item.target,
			}),
		);
	await w.press("On demand · Switch to Active");
	expect(w.rpc.mock.calls[2][2]).toEqual({
		sessionId: "s",
		enabled: true,
		mode: "active",
		binding: "current",
	});
	expect(w.rpc.mock.calls[3][2]).toEqual({ ...turn, sampleBinding: "new" });
	expect(JSON.stringify(w.render())).toContain("Suggested for review");
	expect(button(w.render(), "Useful")).toBeDefined();
	expect(w.rpc).toHaveBeenCalledTimes(4);
});

it("uses fresh versions for undo and never retries an ambiguous write", async () => {
	const w = windowFixture();
	await w.open();
	w.editor.SetText("private");
	w.rpc
		.mockResolvedValueOnce(response({ saved: true }))
		.mockResolvedValueOnce(response({ enabled: true, binding: "current" }))
		.mockResolvedValueOnce(response({ targets: [{ ...item, version: 1, rating: "wrong" }] }));
	const rate = button(w.render(), "Wrong").props.onPress;
	await Promise.all([rate(), rate()]);
	expect(w.rpc.mock.calls[2][2]).toEqual({
		...turn,
		target: "one",
		version: 0,
		action: "wrong",
		correction: "private",
	});
	w.rpc.mockResolvedValueOnce(response({ unavailable: true }));
	await w.press("Undo");
	expect(w.rpc.mock.calls.at(-1)[2]).toEqual({
		...turn,
		target: "one",
		version: 1,
		action: "undo",
	});
	expect(JSON.stringify(w.render())).not.toContain("supplied fact");
	await w.press("Refresh context");
	expect(w.rpc.mock.calls.filter((call) => call[1] === "rateTurn")).toHaveLength(2);
});

it.each(["route", "blur", "close", "dispose"])("drops late responses after %s", async (reason) => {
	const w = windowFixture();
	const pending = Promise.withResolvers();
	w.rpc
		.mockResolvedValueOnce(response({ enabled: true, binding: "current" }))
		.mockReturnValueOnce(pending.promise);
	const opening = w.open();
	await vi.waitFor(() => expect(w.rpc).toHaveBeenCalledTimes(2));
	if (reason === "route") w.ctx.services.App.RouteChanged.fire();
	if (reason === "blur") w.ctx.FocusChanged.fire(false);
	if (reason === "close") w.ctx.panel.onClose(turn);
	if (reason === "dispose") w.ctx.Disposing.fire();
	pending.resolve(response({ targets: [item] }));
	await opening;
	expect(JSON.stringify(w.render())).not.toContain("supplied fact");
});

it("waits for explicit opt-in and handles missing RPC support", async () => {
	const w = windowFixture();
	w.rpc.mockResolvedValueOnce(response({ enabled: false, binding: "off" }));
	await w.open();
	expect(w.rpc).toHaveBeenCalledOnce();
	w.rpc.mockRejectedValueOnce(new Error("unavailable"));
	await w.press("Turn on interactive training");
	expect(w.rpc.mock.calls[1][2]).toEqual({ sessionId: "s", binding: "off", enabled: true });
	expect(JSON.stringify(w.render())).toContain("Context unavailable");
});
