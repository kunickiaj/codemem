import { expect, it, vi } from "vitest";
import { registerReview } from "../tui/panel.jsx";

const { jsx, signal, cleanup } = vi.hoisted(() => ({
	jsx: (type, props) => ({ type, props }),
	signal: { value: undefined },
	cleanup: [],
}));
vi.mock("react/jsx-dev-runtime", () => ({ jsxDEV: jsx }));
vi.mock("react/jsx-runtime", () => ({ jsx, jsxs: jsx }));
vi.mock("solid-js", () => ({
	Show: "show",
	onCleanup: (fn) => cleanup.push(fn),
	createSignal: (initial) => {
		if (initial) {
			let value = initial;
			return [
				() => value,
				(next) => {
					value = next;
				},
			];
		}
		return [
			() => signal.value,
			(v) => {
				signal.value = v;
			},
		];
	},
}));

const qualified = `${"long ".repeat(100)}unless offline`;
function feedback() {
	return {
		trainingPreferences: vi.fn(async () => ({
			mode: "intensive",
			enabled: true,
			binding: "bound",
		})),
		listTurn: vi.fn(async () => ({
			targets: [
				{
					target: "t",
					excerpt: qualified,
					replacement: true,
					version: 0,
					rating: null,
				},
			],
			suggested: "t",
		})),
	};
}

function terminal(selection) {
	const events = new Map();
	return {
		width: 80,
		height: 24,
		getSelection: () => ({ getSelectedText: selection }),
		on: (name, handler) => events.set(name, handler),
		off: (name) => events.delete(name),
		shrink() {
			this.height = 10;
			events.get("resize")();
		},
	};
}

function mount({ background = false } = {}) {
	signal.value = undefined;
	const listeners = new Map();
	const slots = new Map();
	const location = { directory: "/checkout" };
	const route = { type: "session", sessionID: background ? "other" : "s" };
	const selection = vi.fn(() => "");
	const renderer = terminal(selection);
	const client = feedback();
	const message = { type: "user", id: "user", time: { created: Date.now() + 1 } };
	const stop = registerReview({
		location,
		client: { rpc: () => client },
		renderer,
		keymap: { layer: vi.fn() },
		ui: {
			router: { current: () => route },
			panel: { current: () => undefined },
			slot: ({ append, render }) => {
				slots.set(append, render);
				return vi.fn();
			},
		},
		data: {
			on: (name, fn) => {
				listeners.set(name, fn);
				return () => listeners.delete(name);
			},
			session: { get: () => ({ location }), message: { list: () => [message] } },
		},
	});
	function open() {
		route.sessionID = "s";
		const show = slots.get("session.composer.top")({ sessionID: "s" });
		const component = show.props.children("s");
		return component.type(component.props).props.children;
	}
	return {
		open,
		renderer,
		selection,
		client,
		finish: () =>
			listeners.get("session.execution.succeeded")?.({ location, data: { sessionID: "s" } }),
		dispose: () => {
			for (const fn of cleanup.splice(0)) fn();
			stop();
		},
	};
}

function render(text = "unless offline") {
	const f = mount();
	const view = f.open();
	const choose = vi.fn();
	const model = { excerpt: text, replacement: true, choose };
	function layout(width) {
		view(model).props.onSizeChange.call({ width });
		const body = view(model).props.children[0].props.children;
		const [excerpt, row] = body.props.children;
		const actions = row.props.children ?? [row];
		return { text: [excerpt.props.children].flat().join(""), actions };
	}
	const { text: displayed, actions } = layout(80);
	const helpful = actions[0];
	return { ...f, choose, layout, displayed, actions, events: helpful.type(helpful.props).props };
}

it.each([qualified, "界".repeat(60)])(
	"offers only review and skip for oversized text: %s",
	(text) => {
		const f = render(text);
		expect(f.displayed).toContain("/codemem-review");
		expect(f.actions.map((action) => action.props.label)).toEqual(["Skip"]);
		f.events.onMouse({ type: "down", button: 0, x: 1, y: 1 });
		f.events.onMouse({ type: "up", button: 0, x: 1, y: 1 });
		expect(f.choose).toHaveBeenCalledExactlyOnceWith("skip");
		f.dispose();
	},
);

it("removes rating controls when resizing would clip the full excerpt", () => {
	const f = render("x".repeat(90));
	expect(f.actions).toHaveLength(4);
	expect(f.layout(50).actions).toHaveLength(1);
	expect(f.layout(80).actions).toHaveLength(4);
	f.renderer.shrink();
	expect(f.layout(80).actions).toHaveLength(1);
	f.dispose();
});

it("requires a left press and release on the action without text selection", () => {
	const f = render();
	const mouse = (type) => f.events.onMouse({ type, button: 0, x: 1, y: 2 });
	mouse("up");
	expect(f.choose).not.toHaveBeenCalled();
	mouse("down");
	f.selection.mockReturnValue("selected");
	mouse("up");
	expect(f.choose).not.toHaveBeenCalled();
	f.selection.mockReturnValue("");
	for (const type of ["drag", "out", "drag-end"]) {
		mouse("down");
		mouse(type);
		mouse("up");
	}
	expect(f.choose).not.toHaveBeenCalled();
	mouse("down");
	mouse("up");
	expect(f.choose).toHaveBeenCalledExactlyOnceWith("useful");
	f.dispose();
});

it("keeps the qualifier visible before a rating", () => {
	const { layout, dispose } = render();
	expect(layout(47).text).toContain("unless offline");
	expect(
		layout(47)
			.actions.map((action) => `[${action.props.label}]`)
			.join(" "),
	).toHaveLength(47);
	expect(layout(46).actions.map((action) => action.props.label)).toEqual(["Skip"]);
	dispose();
});

it("identifies replacement text", () => {
	const { displayed, dispose } = render();
	expect(displayed).toContain("Replacement");
	dispose();
});

it("waits for the session to become active before sampling its completed turn", async () => {
	const f = mount({ background: true });
	await f.finish();
	expect(f.client.trainingPreferences).not.toHaveBeenCalled();
	f.open();
	await vi.waitFor(() => expect(signal.value?.replacement).toBe(true), { timeout: 200 });
	expect(f.client.listTurn.mock.calls[0][0]).toEqual({
		sessionId: "s",
		messageId: "user",
		sampleBinding: "bound",
	});
	f.dispose();
});
