import { type ComponentChild, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openActionMenu } from "../../menu-test-utils";
import { ProjectRowMenu } from "./ProjectRowMenu";

let mount: HTMLDivElement;

function mountMenu(content: ComponentChild) {
	mount = document.createElement("div");
	document.body.append(mount);
	act(() => render(content, mount));
	return mount;
}

function projectProps() {
	return {
		label: "API",
		canChangeProject: true,
		canForget: true,
		onExplainProjectChange: vi.fn(),
		onExplainSpaceChange: vi.fn(),
		onForget: vi.fn(),
	};
}

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
});

describe("ProjectRowMenu gates", () => {
	it.each([
		["Space change unavailable…", "onExplainSpaceChange"],
		["Project change unavailable…", "onExplainProjectChange"],
		["Forget local memories…", "onForget"],
	] as const)("routes %s to its own callback", (label, callback) => {
		// Arrange
		const props = projectProps();
		mountMenu(<ProjectRowMenu {...props} />);
		const menu = openActionMenu(mount);
		const item = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
			(node) => node.textContent === label,
		);
		// Act
		act(() => item?.click());
		// Assert
		expect(props[callback]).toHaveBeenCalledTimes(1);
		for (const name of ["onExplainProjectChange", "onExplainSpaceChange", "onForget"] as const) {
			if (name !== callback) expect(props[name]).not.toHaveBeenCalled();
		}
	});

	it("omits the Space explanation when the Space column settles it, and blocks gated actions", () => {
		// Arrange
		const props = {
			...projectProps(),
			canChangeProject: false,
			canForget: false,
			onExplainSpaceChange: null,
		};
		mountMenu(<ProjectRowMenu {...props} />);
		const menu = openActionMenu(mount);
		const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
		// Act
		act(() => {
			for (const item of items) item.click();
		});
		// Assert
		expect(items.map((item) => item.textContent)).toEqual([
			"Project change unavailable…",
			"Forget local memories…",
		]);
		expect(items.every((item) => item.disabled)).toBe(true);
		expect(items.at(-1)?.classList.contains("danger")).toBe(true);
		for (const name of ["onExplainProjectChange", "onForget"] as const)
			expect(props[name]).not.toHaveBeenCalled();
	});
});
