import { expect, it, vi } from "vitest";
import { content, panelKeys, registerReview } from "../tui/panel.jsx";
import { choices, panelName } from "../tui/review.js";

vi.mock("solid-js", () => ({}));
vi.mock("react/jsx-dev-runtime", () => ({ jsxDEV: vi.fn() }));
vi.mock("react/jsx-runtime", () => ({ jsx: vi.fn() }));

it("registers both shortcuts to the same session panel", () => {
	const open = vi.fn(),
		stop = vi.fn();
	const slot = vi.fn(() => stop);
	const layer = vi.fn();
	expect(registerReview({ ui: { slot, panel: { open } }, keymap: { layer } })).toBe(stop);
	expect(slot.mock.calls[0][0].append).toBe("session.panel");
	const [command] = layer.mock.calls[0][0]().commands;
	expect(command).toMatchObject({
		id: panelName,
		palette: true,
		slash: { name: "codemem-review" },
	});
	command.run();
	expect(open).toHaveBeenCalledWith(panelName);
});

it("binds every displayed rating and navigation key and closes on Escape", () => {
	const close = vi.fn(),
		press = vi.fn();
	const commands = panelKeys({ close }, { press });
	const bindings = new Map(commands.map(({ bind, run }) => [bind, run]));
	const keys = ["left", "right", "j", "k", "s", "c", "t", "v", "f"];
	for (const item of [
		{ excerpt: null },
		{ excerpt: "fact", replacement: true, rating: "useful" },
	]) {
		for (const [key] of choices(item)) keys.push(key);
	}
	for (const key of keys) {
		bindings.get(key)();
		expect(press).toHaveBeenLastCalledWith(key);
	}
	bindings.get("escape")();
	expect(close).toHaveBeenCalledOnce();
});

it.each([true, undefined])("requires evidence before reporting empty retrieval: %s", (empty) => {
	const rendered = content({ targets: [{ excerpt: null, empty }], itemIndex: 0 });
	expect(rendered.includes("found no memories")).toBe(empty === true);
	expect(rendered).not.toContain("Supplied by Codemem");
	expect(rendered).toContain("Was anything missing?");
});

it("keeps stored text from reordering terminal labels", () => {
	const rendered = content({
		turns: [{ text: "abc\u202e" }],
		index: 0,
		targets: [{ excerpt: "test\u2066" }],
		itemIndex: 0,
	});
	expect(rendered).not.toMatch(/\p{Bidi_Control}/u);
});
