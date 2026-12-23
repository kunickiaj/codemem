import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerFeedback } from "../.opencode/lib/v2-feedback.js";
import setup, { desktopReviewDiagnostics } from "../gui/src/init.ts";

vi.mock("@opencode/plugin", () => ({ default: { defineWindow: (fn) => fn } }));
vi.mock("@opencode/ui", () => ({
	default: Object.fromEntries(
		["row", "col", "button", "field", "text", "loader"].map((kind) => [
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
function makeEditor() {
	const editor = {
		Text: () => editor.value,
		SetText: (text) => {
			editor.value = text;
		},
		Focus: vi.fn(),
	};
	return editor;
}
function localEvents() {
	const subscriptions = new Map();
	return {
		on(prefix, { server }) {
			expect(server).toBe("local");
			const listener = signal();
			subscriptions.set(prefix, listener);
			return listener;
		},
		fire(event) {
			const matching = [...subscriptions].filter(([prefix]) => event.type.startsWith(prefix));
			return Promise.all(matching.map(([, listener]) => listener.fire(event)));
		},
	};
}
// Desktop shows the entry only when `when` allows it for that message.
const messageMenu =
	(ctx) =>
	(extra = {}) => {
		const context = { ...turn, role: "user", ...extra };
		if (!ctx.item.when(context.messageId, context)) return null;
		return { press: () => ctx.item.run(context.messageId, context) };
	};
function windowFixture() {
	const route = { kind: "session", server: "sidecar", sessionId: "s", directory: "/repo" };
	const App = { Route: () => route, RouteChanged: signal() };
	const Layout = { OpenPanel: vi.fn(), ClosePanel: vi.fn(), Focus: vi.fn() };
	const events = localEvents();
	const Server = {
		OnEvent: events.on,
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
	const editor = makeEditor();
	const inlineEditor = makeEditor();
	const ctx = {
		services: { App, Layout, Server, Composer: { Submitted: signal() } },
		CreateEditor: (initial) => (initial === undefined ? editor : inlineEditor),
		CreateSignal: () => ({ Fire: vi.fn() }),
		FocusChanged: signal(),
		Disposing: signal(),
		AddPanel: (panel) => {
			ctx.panel = panel;
		},
		AddSlot: (slot) => {
			ctx.inline = slot;
		},
		AddMenuItem: (entry) => {
			ctx.item = entry;
		},
	};
	setup(ctx);
	const menu = messageMenu(ctx);
	const render = (extra = {}) =>
		ctx.panel.render({}, { ...route, width: 260, active: true, ...extra });
	const press = (text) => button(render(), text).props.onPress();
	const inline = (extra = {}) => ctx.inline.render({}, { ...route, draft: false, ...extra });
	const finish = (sessionID = "s", assistantMessageID = "assistant") => {
		events.fire({ type: "session.step.ended", data: { sessionID, assistantMessageID } });
		return events.fire({ type: "session.execution.succeeded", data: { sessionID } });
	};
	return {
		inlineEditor,
		inline,
		finish,
		events,
		ctx,
		route,
		menu,
		render,
		press,
		Layout,
		editor,
		rpc: Server.RpcAsync,
		open: () => menu().press(),
	};
}
function button(node, text) {
	if (node?.props?.text === text) return node;
	if (Array.isArray(node?.children))
		return node.children.map((child) => button(child, text)).find(Boolean);
}

it.each([
	[[], "or training was turned off after it"],
	[[{ ...item, excerpt: null, replacement: false }], "Feedback for the whole attempt"],
	[[{ ...item, excerpt: null, replacement: false, empty: true }], "Codemem found no memories"],
])("labels Desktop review evidence for %j", async (targets, label) => {
	const w = windowFixture();
	expect(w.ctx.item.title).toBe("Review Codemem context");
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
	expect(a.ctx.inline.at).toBe("composer.before");
	expect(a.ctx.item).toMatchObject({ menu: "session.message", icon: "brain" });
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
	expect(button(a.render(), "Helpful")).toBeUndefined();
	a.press("Skip");
	expect(a.Layout.ClosePanel).toHaveBeenCalledOnce();
	expect(a.rpc).toHaveBeenCalledTimes(2);
	b.route.server = "remote";
	expect(b.menu()).toBeNull();
});

function prepareOffer(w, mode = "intensive") {
	w.rpc
		.mockResolvedValueOnce(response({ enabled: true, binding: "current", mode }))
		.mockResolvedValueOnce(response({ messageId: turn.messageId, item }));
}

it("defers the latest background completion until focus returns", async () => {
	const w = windowFixture();
	w.ctx.FocusChanged.fire(false);
	await w.finish("s", "older");
	await w.finish();
	expect(w.rpc).not.toHaveBeenCalled();
	prepareOffer(w);
	await w.ctx.FocusChanged.fire(true);
	expect(w.rpc.mock.calls[1]?.[2].assistantId).toBe("assistant");
	expect(button(w.inline(), "Helpful")).toBeDefined();
	expect(w.Layout.Focus).not.toHaveBeenCalled();
});

async function draftFixture() {
	const w = windowFixture();
	prepareOffer(w);
	await w.finish();
	await button(w.inline(), "Add correction").props.onPress();
	w.inlineEditor.SetText("private correction");
	return w;
}

const currentPreference = { enabled: true, mode: "intensive", binding: "current" };
function prepareRestore(w, entry = item, pref = currentPreference) {
	w.rpc
		.mockResolvedValueOnce(response({ messageId: "m", item: entry }))
		.mockResolvedValueOnce(response(pref));
}

it("restores a hidden draft only after a fresh authorized read of the same item", async () => {
	const w = await draftFixture();
	const stale = button(w.inline(), "Save correction").props.onPress;
	w.ctx.FocusChanged.fire(false);
	expect(w.inline()).toBeNull();
	prepareRestore(w, { ...item, excerpt: "fresh fact" });
	const restoring = w.ctx.FocusChanged.fire(true);
	expect(w.inline()).toBeNull();
	await restoring;
	expect(w.rpc.mock.calls[2]?.[2].resume).toEqual({ messageId: "m", target: "one", version: 0 });
	expect(JSON.stringify(w.inline())).toContain("fresh fact");
	expect(JSON.stringify(w.inline())).not.toContain("supplied fact");
	expect(w.inlineEditor.Text()).toBe("private correction");
	await stale();
	expect(w.rpc.mock.calls.some(([, method]) => method === "rateTurn")).toBe(false);
});

it("rechecks a late suggestion even if focus returned before its reply", async () => {
	const w = windowFixture();
	const pending = Promise.withResolvers();
	w.rpc.mockResolvedValueOnce(response(currentPreference)).mockReturnValueOnce(pending.promise);
	const loading = w.finish();
	await vi.waitFor(() => expect(w.rpc).toHaveBeenCalledTimes(2));
	w.ctx.FocusChanged.fire(false);
	await w.ctx.FocusChanged.fire(true);
	prepareRestore(w, { ...item, excerpt: "fresh" });
	pending.resolve(response({ messageId: "m", item }));
	await loading;
	expect(JSON.stringify(w.inline())).toContain("fresh");
	expect(JSON.stringify(w.inline())).not.toContain("supplied fact");
});

it("does not revive a draft when the route changes during revalidation", async () => {
	const w = await draftFixture();
	const pending = Promise.withResolvers();
	w.ctx.FocusChanged.fire(false);
	w.rpc.mockReturnValueOnce(pending.promise);
	const restoring = w.ctx.FocusChanged.fire(true);
	w.ctx.services.App.RouteChanged.fire();
	pending.resolve(response({ messageId: "m", item }));
	await restoring;
	expect(w.inline()).toBeNull();
	expect(w.inlineEditor.Text()).toBe("");
});

it.each(["access", "version", "target", "binding", "message", "route"])(
	"rejects restoration on changed %s",
	async (reason) => {
		const w = await draftFixture();
		w.ctx.FocusChanged.fire(false);
		if (reason === "route") w.ctx.services.App.RouteChanged.fire();
		const entry = { ...item };
		if (reason === "version") entry.version++;
		if (reason === "target") entry.target = "other";
		if (reason === "access") w.rpc.mockResolvedValueOnce(response({ unavailable: true }));
		if (reason === "message") w.rpc.mockResolvedValueOnce(response({ messageId: "other", item }));
		prepareRestore(w, entry, {
			...currentPreference,
			binding: reason === "binding" ? "new" : "current",
		});
		await w.ctx.FocusChanged.fire(true);
		expect(w.inline()).toBeNull();
		expect(w.inlineEditor.Text()).toBe("");
	},
);

async function connectFeedback(w, reviewTurn, history) {
	const location = { directory: "/repo", project: { id: "p" }, current: () => true };
	const session = {
		get: async () => ({ id: "s", projectID: "p", location }),
		context:
			history ??
			(async () => [
				{ type: "user", id: "m" },
				{ type: "assistant", id: "assistant" },
				{ type: "idle", outcome: "succeeded" },
			]),
	};
	const handlers = await registerFeedback(
		{ location, session, rpc: { register: (_, methods) => methods } },
		{ abortController: new AbortController(), runtime: { reviewTurn } },
		location,
	);
	w.rpc.mockImplementation(async (_, method, input) => {
		const result = await handlers[method](input, { signal: new AbortController().signal });
		if (method === "rateTurn" && result.saved) throw new Error("reply lost");
		return response(result);
	});
}

it("waits for delayed idle in a long session without consuming two offers or losing manual review", async () => {
	const w = windowFixture();
	const idle = { type: "idle", outcome: "succeeded" };
	const prior = Array.from({ length: 5000 }, () => [
		{ type: "user" },
		{ type: "assistant" },
		idle,
	]).flat();
	const history = [...prior, { type: "user", id: "m" }, { type: "assistant", id: "assistant" }];
	const context = vi
		.fn()
		.mockResolvedValueOnce(history)
		.mockResolvedValue([...history, idle]);
	const review = vi.fn(async (operation) => {
		if (operation.kind === "trainingPreferences")
			return { ...currentPreference, binding: "a".repeat(64) };
		return { targets: [item], suggested: item.target };
	});
	await connectFeedback(w, review, context);
	await w.finish();
	expect(JSON.stringify(w.inline())).toContain(item.excerpt);
	await w.finish();
	expect(context).toHaveBeenCalledTimes(2);
	expect(review.mock.calls.filter(([op]) => op.kind === "listTurn")).toHaveLength(1);
	await w.open();
	expect(JSON.stringify(w.render())).toContain(item.excerpt);
});

it("counts missing completion steps, unavailable suggestions and empty manual results separately", async () => {
	const w = windowFixture();
	const before = desktopReviewDiagnostics();
	await w.events.fire({ type: "session.execution.succeeded", data: { sessionID: "s" } });
	w.rpc
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ unavailable: true }));
	await w.finish();
	w.rpc
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ targets: [] }));
	await w.open();
	const after = desktopReviewDiagnostics();
	expect(after.missingStep).toBe(before.missingStep + 1);
	expect(after.suggestionUnavailable).toBe(before.suggestionUnavailable + 1);
	expect(after.manualEmpty).toBe(before.manualEmpty + 1);
	expect(Object.values(after).every(Number.isSafeInteger)).toBe(true);
});

it("resolves a lost save reply through the registered RPC after the Viewer recovers", async () => {
	const w = windowFixture();
	const target = crypto.randomUUID();
	const reviewTurn = vi
		.fn()
		.mockResolvedValueOnce({ ...currentPreference, version: 1, binding: "a".repeat(64) })
		.mockResolvedValueOnce({ targets: [{ ...item, target }], suggested: target })
		.mockResolvedValueOnce({ saved: true })
		.mockResolvedValueOnce(null)
		.mockResolvedValueOnce({ targets: [{ ...item, target, version: 1, rating: "wrong" }] });
	await connectFeedback(w, reviewTurn);
	await w.finish();
	await button(w.inline(), "Add correction").props.onPress();
	w.inlineEditor.SetText("private correction");
	const save = button(w.inline(), "Save correction").props.onPress;
	await save();
	await button(w.inline(), "Check feedback").props.onPress();
	expect(w.inlineEditor.Text()).toBe("private correction");
	expect(JSON.stringify(w.inline())).not.toMatch(/supplied fact|private correction/);
	const check = button(w.inline(), "Check feedback").props.onPress;
	await check();
	expect(w.inline()).toBeNull();
	expect((await w.rpc.mock.results.at(-1).value).json.output.item).toMatchObject({
		version: 1,
		rating: "wrong",
		excerpt: null,
	});
	expect(w.inlineEditor.Text()).toBe("");
	await save();
	await check();
	expect(reviewTurn.mock.calls.map(([op]) => op.kind)).toEqual([
		"trainingPreferences",
		"listTurn",
		"rateTurn",
		"listTurn",
		"listTurn",
	]);
});

it("counts failed inline save and restore calls separately", async () => {
	const w = await draftFixture();
	const before = desktopReviewDiagnostics();
	w.rpc.mockRejectedValue(new Error("disconnected"));
	await button(w.inline(), "Save correction").props.onPress();
	await button(w.inline(), "Check feedback").props.onPress();
	expect(desktopReviewDiagnostics().rpcFailed).toBe(before.rpcFailed + 2);
});

it("retains the correction after a lost save reply without exposing old context or replaying a write", async () => {
	const w = await draftFixture();
	w.rpc.mockRejectedValueOnce(new Error("disconnected"));
	await button(w.inline(), "Save correction").props.onPress();
	expect(w.inlineEditor.Text()).toBe("private correction");
	expect(JSON.stringify(w.inline())).not.toContain("supplied fact");
	w.rpc.mockResolvedValueOnce(response({ unavailable: true }));
	await button(w.inline(), "Check feedback").props.onPress();
	expect(w.inlineEditor.Text()).toBe("private correction");
	expect(JSON.stringify(w.inline())).not.toContain("supplied fact");
	prepareRestore(w);
	await button(w.inline(), "Check feedback").props.onPress();
	expect(button(w.inline(), "Save correction")).toBeDefined();
	expect(w.rpc.mock.calls.filter(([, method]) => method === "rateTurn")).toHaveLength(1);
	w.rpc.mockResolvedValueOnce(response({ unavailable: true }));
	await button(w.inline(), "Save correction").props.onPress();
	await button(w.inline(), "Skip").props.onPress();
	expect(w.inline()).toBeNull();
	expect(w.inlineEditor.Text()).toBe("");
});

it.each(["refocus", "blur while checking", "preferences"])(
	"keeps an unconfirmed correction private through an unavailable read: %s",
	async (reason) => {
		const w = await draftFixture();
		w.rpc.mockRejectedValueOnce(new Error("disconnected"));
		await button(w.inline(), "Save correction").props.onPress();
		const check = () => button(w.inline(), "Check feedback").props.onPress();
		if (reason === "preferences") {
			prepareRestore(w, item, { unavailable: true });
			await check();
		} else {
			const pending = Promise.withResolvers();
			if (reason === "blur while checking") w.rpc.mockReturnValueOnce(pending.promise);
			const checking = reason === "blur while checking" ? check() : undefined;
			w.ctx.FocusChanged.fire(false);
			expect(w.inline()).toBeNull();
			w.rpc.mockResolvedValueOnce(response({ unavailable: true }));
			await w.ctx.FocusChanged.fire(true);
			pending.resolve(response({ messageId: "m", item }));
			await checking;
		}
		expect(w.inlineEditor.Text()).toBe("private correction");
		expect(JSON.stringify(w.inline())).not.toMatch(/supplied fact|private correction/);
		expect(button(w.inline(), "Skip")).toBeDefined();
		prepareRestore(w);
		await check();
		expect(button(w.inline(), "Save correction")).toBeDefined();
		expect(w.inlineEditor.Text()).toBe("private correction");
		expect(w.rpc.mock.calls.filter(([, method]) => method === "rateTurn")).toHaveLength(1);
	},
);

it("keeps a write in flight across blur without restoring a second submit button", async () => {
	const w = await draftFixture();
	const pending = Promise.withResolvers();
	w.rpc.mockReturnValueOnce(pending.promise);
	const saving = button(w.inline(), "Save correction").props.onPress();
	w.ctx.FocusChanged.fire(false);
	await w.ctx.FocusChanged.fire(true);
	expect(button(w.inline(), "Save correction")).toBeUndefined();
	expect(w.rpc).toHaveBeenCalledTimes(3);
	pending.resolve(response({ saved: true }));
	await saving;
	expect(w.inline()).toBeNull();
	expect(w.inlineEditor.Text()).toBe("");
});

it("discards a deferred completion and an old draft when another execution starts", async () => {
	const w = await draftFixture();
	w.ctx.FocusChanged.fire(false);
	const start = () =>
		w.events.fire({ type: "session.execution.started", data: { sessionID: "s" } });
	start();
	await w.finish("s", "next");
	start();
	await w.ctx.FocusChanged.fire(true);
	expect(w.inlineEditor.Text()).toBe("");
	expect(w.inline()).toBeNull();
	expect(w.rpc).toHaveBeenCalledTimes(2);
});

it.each(["active", "intensive"])("offers one %s prompt without changing focus", async (mode) => {
	const w = windowFixture();
	prepareOffer(w, mode);
	await w.finish();
	await w.finish();
	expect(w.rpc.mock.calls.map(([, method, input]) => [method, input])).toEqual([
		["trainingPreferences", { sessionId: "s" }],
		["suggestTurn", { sessionId: "s", assistantId: "assistant", sampleBinding: "current" }],
	]);
	expect(JSON.stringify(w.inline())).toContain("supplied fact");
	expect(w.Layout.OpenPanel).not.toHaveBeenCalled();
	expect(w.Layout.Focus).not.toHaveBeenCalled();
	await button(w.inline(), "Skip").props.onPress();
	await w.finish();
	expect(w.inline()).toBeNull();
	expect(w.rpc).toHaveBeenCalledTimes(2);
	await w.open();
	expect(button(w.render(), "Helpful")).toBeDefined();
});

it.each([
	["Helpful", "useful"],
	["Not helpful", "irrelevant"],
	["Add correction", "wrong"],
])("saves %s once for the verified user message", async (label, action) => {
	const w = windowFixture();
	prepareOffer(w);
	await w.finish();
	let press = button(w.inline(), label).props.onPress;
	if (label === "Add correction") {
		expect(w.inlineEditor.Focus).not.toHaveBeenCalled();
		await press();
		expect(w.inlineEditor.Focus).toHaveBeenCalledOnce();
		await button(w.inline(), "Save correction").props.onPress();
		expect(w.rpc).toHaveBeenCalledTimes(2);
		w.inlineEditor.SetText("  revised fact  ");
		press = button(w.inline(), "Save correction").props.onPress;
	}
	w.rpc.mockResolvedValueOnce(response({ saved: true }));
	await Promise.all([press(), press()]);
	expect(w.rpc).toHaveBeenCalledTimes(3);
	expect(w.rpc.mock.calls[2].slice(1, 3)).toEqual([
		"rateTurn",
		{
			...turn,
			target: item.target,
			version: 0,
			action,
			correction: label === "Add correction" ? "revised fact" : undefined,
		},
	]);
	expect(w.inline()).toBeNull();
	expect(w.inlineEditor.Text()).toBe("");
});

it.each(["off", "on_demand", "unavailable"])("keeps %s turns quiet", async (mode) => {
	const w = windowFixture();
	w.rpc.mockResolvedValueOnce(response({ mode, enabled: mode !== "off", binding: "current" }));
	await w.finish();
	expect(w.rpc).toHaveBeenCalledOnce();
	expect(w.inline()).toBeNull();
});

it("ignores inactive sessions, historical renders, failed executions and background windows", async () => {
	const w = windowFixture();
	expect(w.inline()).toBeNull();
	await w.finish("other");
	w.events.fire({ type: "session.step.ended", data: { sessionID: "s", assistantMessageID: "a" } });
	w.events.fire({ type: "session.execution.failed", data: { sessionID: "s" } });
	w.events.fire({ type: "session.execution.succeeded", data: { sessionID: "s" } });
	w.route.server = "remote";
	await w.finish();
	w.route.server = "sidecar";
	w.ctx.FocusChanged.fire(false);
	await w.finish();
	expect(w.rpc).not.toHaveBeenCalled();
});

it.each(["route", "blur", "dispose", "next turn"])(
	"drops late suggestions on %s",
	async (reason) => {
		const w = windowFixture();
		const pending = Promise.withResolvers();
		w.rpc
			.mockResolvedValueOnce(response({ mode: "active", enabled: true, binding: "current" }))
			.mockReturnValueOnce(pending.promise);
		const result = w.finish();
		await vi.waitFor(() => expect(w.rpc).toHaveBeenCalledTimes(2));
		if (reason === "route") w.ctx.services.App.RouteChanged.fire();
		if (reason === "blur") w.ctx.FocusChanged.fire(false);
		if (reason === "dispose") w.ctx.Disposing.fire();
		if (reason === "next turn")
			w.events.fire({ type: "session.execution.started", data: { sessionID: "s" } });
		pending.resolve(response({ messageId: "m", item }));
		await result;
		expect(w.inline()).toBeNull();
	},
);

it("never falls back to another target when capture or sampling is unavailable", async () => {
	const w = windowFixture();
	w.rpc
		.mockResolvedValueOnce(response({ mode: "active", enabled: true, binding: "current" }))
		.mockResolvedValueOnce(response({ unavailable: true }));
	await w.finish();
	expect(w.inline()).toBeNull();
});

it("drops the correction draft and invalidates old buttons on navigation", async () => {
	const w = windowFixture();
	prepareOffer(w);
	await w.finish();
	expect(w.inline({ directory: "/other" })).toBeNull();
	expect(w.inline({ draft: true })).toBeNull();
	await button(w.inline(), "Add correction").props.onPress();
	w.inlineEditor.SetText("private");
	const press = button(w.inline(), "Save correction").props.onPress;
	w.ctx.services.App.RouteChanged.fire();
	await press();
	expect(w.inlineEditor.Text()).toBe("");
	expect(w.inline()).toBeNull();
	expect(w.rpc).toHaveBeenCalledTimes(2);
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
	expect(button(w.render(), "Helpful")).toBeDefined();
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

async function hiddenReview() {
	const w = windowFixture();
	await w.open();
	const later = { ...item, target: "two", excerpt: "second fact" };
	w.rpc
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ targets: [item, later] }));
	await w.press("Refresh context");
	w.press("Skip");
	w.editor.SetText("unsent correction");
	const stale = button(w.render(), "Wrong").props.onPress;
	w.ctx.FocusChanged.fire(false);
	return { w, later, stale };
}

it("brings back the same item and unsent correction when the window regains focus", async () => {
	const { w, later, stale } = await hiddenReview();
	expect(JSON.stringify(w.render())).not.toContain("second fact");
	expect(JSON.stringify(w.render())).toContain("Return to this window to continue your review.");
	expect(w.editor.Text()).toBe("");
	const pending = Promise.withResolvers();
	w.rpc
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ targets: [item, { ...later, excerpt: "fresh fact" }] }));
	const first = w.ctx.FocusChanged.fire(true);
	// Leaving again before the first read finishes must not lose the draft either.
	w.ctx.FocusChanged.fire(false);
	const second = w.ctx.FocusChanged.fire(true);
	await second;
	pending.resolve(response(currentPreference));
	await first;
	expect(JSON.stringify(w.render())).toContain("fresh fact");
	expect(w.editor.Text()).toBe("unsent correction");
	expect(w.rpc).toHaveBeenLastCalledWith("codemem.feedback", "listTurn", turn, expect.anything());
	await stale();
	expect(w.rpc.mock.calls.some(([, method]) => method === "rateTurn")).toBe(false);
});

it("does not put an unsent correction on another item after access changes", async () => {
	const { w } = await hiddenReview();
	w.rpc
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ targets: [item] }));
	await w.ctx.FocusChanged.fire(true);
	expect(JSON.stringify(w.render())).not.toContain("second fact");
	expect(JSON.stringify(w.render())).toContain("supplied fact");
	expect(w.editor.Text()).toBe("");
});

it.each(["route", "close"])("does not reopen a hidden review after %s", async (reason) => {
	const { w } = await hiddenReview();
	if (reason === "route") w.ctx.services.App.RouteChanged.fire();
	if (reason === "close") w.ctx.panel.onClose(turn);
	const calls = w.rpc.mock.calls.length;
	await w.ctx.FocusChanged.fire(true);
	expect(w.rpc).toHaveBeenCalledTimes(calls);
	expect(w.editor.Text()).toBe("");
});

it("keeps the draft when the Viewer is briefly unavailable on return", async () => {
	const { w, later } = await hiddenReview();
	w.rpc.mockRejectedValueOnce(new Error("unavailable"));
	await w.ctx.FocusChanged.fire(true);
	expect(JSON.stringify(w.render())).toContain("Context unavailable");
	w.rpc
		.mockResolvedValueOnce(response(currentPreference))
		.mockResolvedValueOnce(response({ targets: [item, later] }));
	await w.press("Refresh context");
	expect(JSON.stringify(w.render())).toContain("second fact");
	expect(w.editor.Text()).toBe("unsent correction");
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

const lookup = (sessionId, active) => ({
	type: "rpc.codemem.notifications.lookup",
	data: { sessionId, active },
});

it("shows a slow memory lookup in its own session until it ends", () => {
	const w = windowFixture();
	w.events.fire(lookup("other", true));
	expect(w.inline()).toBeNull();
	w.events.fire(lookup("s", true));
	expect(JSON.stringify(w.inline())).toContain("Looking up memories");
	expect(w.inline({ sessionId: "other" })).toBeNull();
	w.events.fire(lookup("s", false));
	expect(w.inline()).toBeNull();
});

it("stops showing a lookup when the turn ends without an update", () => {
	const w = windowFixture();
	w.events.fire(lookup("s", true));
	w.events.fire({ type: "session.execution.interrupted", data: { sessionID: "s" } });
	expect(w.inline()).toBeNull();
});

it("removes the card as soon as the next prompt is sent", async () => {
	const w = windowFixture();
	prepareOffer(w);
	await w.finish();
	expect(w.inline()).not.toBeNull();
	w.ctx.services.Composer.Submitted.fire({ sessionId: "other", mode: "default" });
	expect(w.inline()).not.toBeNull();
	w.ctx.services.Composer.Submitted.fire({ sessionId: "s", mode: "default" });
	expect(w.inline()).toBeNull();
});

it.each(["off", "intensive"])(
	"stops showing a lookup when a turn succeeds without an update, with training %s",
	async (mode) => {
		const w = windowFixture();
		if (mode === "off") w.rpc.mockResolvedValueOnce(response({ enabled: false }));
		else prepareOffer(w, mode);
		w.events.fire(lookup("s", true));
		await w.finish();
		expect(JSON.stringify(w.inline())).not.toContain("Looking up memories");
		expect(Boolean(button(w.inline(), "Helpful"))).toBe(mode === "intensive");
	},
);
