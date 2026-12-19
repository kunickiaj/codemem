import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpacesPanel, type SpacesPanelData, type SpacesPanelState } from "./spaces-panel";

const data: SpacesPanelData = {
	spaces: [
		{
			id: "workshop",
			label: "Workshop",
			devices: [
				{ id: "self", name: "This device", thisDevice: true },
				{ id: "lathe", name: "Lathe", thisDevice: false },
			],
			projects: [
				{ id: "atlas", label: "Atlas", memoryCount: 2 },
				{ id: "lantern", label: "Lantern", memoryCount: 1200 },
			],
		},
		{ id: "studio", label: "Studio", devices: [], projects: [] },
	],
	localLabel: "Paired devices",
	localProjects: [{ id: "sketchbook", label: "Sketchbook", memoryCount: 0 }],
	reviewProjects: [{ id: "paper-trail", label: "Paper Trail" }],
};

let root: HTMLDivElement;

beforeEach(() => {
	root = document.createElement("div");
	document.body.append(root);
});

afterEach(() => {
	render(null, root);
	root.remove();
});

function show(state: SpacesPanelState = { status: "ready", data }, onRetry = vi.fn()) {
	render(<SpacesPanel state={state} onRetry={onRetry} />, root);
	return onRetry;
}

const cards = () => [...root.querySelectorAll("article")];
const chips = (node: Element) => [...node.querySelectorAll("span")].map((chip) => chip.textContent);

describe("SpacesPanel", () => {
	it("shows one card per Space, then the device-local Space under its supplied name", () => {
		show();

		expect(cards().map((card) => card.querySelector("h3")?.textContent)).toEqual([
			"Workshop",
			"Studio",
			"Paired devices",
		]);
		for (const card of cards()) {
			expect(card.getAttribute("aria-labelledby")).toBe(card.querySelector("h3")?.id);
		}
		expect(chips(cards()[2])).toEqual(["Sketchbook · 0"]);
	});

	it("lists each Space's devices and Projects with memory counts", () => {
		show();

		const [workshop, studio] = cards();
		expect([...workshop.querySelectorAll("strong")].map((label) => label.textContent)).toEqual([
			"Devices · 2",
			"Projects · 2",
		]);
		expect(chips(workshop)).toEqual(["This device", "Lathe", "Atlas · 2", "Lantern · 1,200"]);
		expect(workshop.querySelector('[title="Lantern: 1,200 memories"]')).not.toBeNull();
		expect(chips(studio)).toEqual(["None", "None"]);
	});

	it("collapses long chip lists behind a toggle", () => {
		const projects = Array.from({ length: 10 }, (_, index) => ({
			id: `p${index}`,
			label: `P${index}`,
			memoryCount: 1,
		}));
		show({
			status: "ready",
			data: {
				spaces: [],
				localLabel: "This device only",
				localProjects: projects,
				reviewProjects: [],
			},
		});

		const more = root.querySelector<HTMLButtonElement>(".recipient-policy-sharing-more");
		expect(more?.textContent).toBe("+2 more");
		expect(chips(cards()[0])).toHaveLength(8);
		act(() => more?.click());
		expect(chips(cards()[0])).toHaveLength(10);
		expect(more?.textContent).toBe("Show fewer");
	});

	it("explains Projects split across Spaces above the cards", () => {
		show();

		const notice = root.querySelector('[role="note"]');
		expect(notice?.querySelector("strong")?.textContent).toBe("Projects in more than one Space");
		expect(chips(notice as Element)).toEqual(["Paper Trail"]);
		expect(notice?.compareDocumentPosition(cards()[0]) ?? 0).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	});

	it("shows the empty state without cards, notice, or Retry", () => {
		show({
			status: "ready",
			data: { spaces: [], localLabel: "Paired devices", localProjects: [], reviewProjects: [] },
		});

		expect(root.textContent).toContain("This device is not in any Space yet.");
		expect(cards()).toHaveLength(0);
		expect(root.querySelector('[role="note"], button')).toBeNull();
	});

	it("announces loading without an empty result or Retry", () => {
		show({ status: "loading" });

		expect(root.querySelector('[role="status"]')?.textContent).toBe("Loading Spaces…");
		expect(root.textContent).not.toContain("not in any Space");
		expect(root.querySelector("button, article")).toBeNull();
	});

	it("shows Retry when Spaces are unavailable and calls the supplied callback", () => {
		const onRetry = show({ status: "unavailable" });

		expect(root.querySelector('[role="status"]')?.textContent).toBe("Could not load Spaces.");
		const retry = root.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		retry?.click();
		expect(onRetry).toHaveBeenCalledExactlyOnceWith();
	});
});
