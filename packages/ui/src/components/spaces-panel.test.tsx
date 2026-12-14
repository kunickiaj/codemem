import { render } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpacesPanel, type SpacesPanelData, type SpacesPanelState } from "./spaces-panel";

const data: SpacesPanelData = {
	spaces: [
		{
			id: "workshop",
			label: "Workshop",
			projects: [
				{ id: "atlas", label: "Atlas", memoryCount: 2 },
				{ id: "lantern", label: "Lantern", memoryCount: null },
			],
		},
		{ id: "studio", label: "Studio", projects: [] },
	],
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

describe("SpacesPanel", () => {
	it("shows the Spaces, local projects, and split placements as separate groups", () => {
		show();

		expect([...root.querySelectorAll("h2, h3")].map((heading) => heading.textContent)).toEqual([
			"Spaces",
			"This device only",
			"Review",
		]);
		const [local, review] = root.querySelectorAll("h3");
		expect(local.parentElement?.querySelector("li")?.textContent).toBe("Sketchbook · 0 memories");
		expect(review.parentElement?.querySelector("li")?.textContent).toBe("Paper Trail");
		expect(root.querySelectorAll("button, a, input")).toHaveLength(0);
	});

	it("uses focusable native summaries and lets each Space open independently", () => {
		show();

		const [workshop, studio] = root.querySelectorAll("details");
		const summary = workshop.querySelector("summary");
		expect(summary).toBe(workshop.firstElementChild);
		expect(summary?.textContent).toBe("Workshop 2 projects");
		expect(workshop.open).toBe(false);
		summary?.focus();
		expect(document.activeElement).toBe(summary);
		// jsdom exposes focus and activation but does not synthesize clicks from key presses.
		summary?.click();
		expect(workshop.open).toBe(true);
		expect(studio.open).toBe(false);
		summary?.click();
		expect(workshop.open).toBe(false);
	});

	it("omits an unknown memory count and describes an empty Space", () => {
		show();

		const [workshop, studio] = root.querySelectorAll("details");
		expect([...workshop.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
			"Atlas · 2 memories",
			"Lantern",
		]);
		expect(studio.querySelector("p")?.textContent).toBe("No projects");
	});

	it("shows the ready empty state without a local group, Review group, or Retry button", () => {
		show({ status: "ready", data: { spaces: [], localProjects: [], reviewProjects: [] } });

		expect(root.textContent).toContain("No Spaces yet");
		expect(root.textContent).not.toContain("This device only");
		expect(root.textContent).not.toContain("Review");
		expect(root.querySelector("button, summary")).toBeNull();
	});

	it("announces loading without showing an empty result or a Retry button", () => {
		show({ status: "loading" });

		expect(root.querySelector('[role="status"]')?.textContent).toBe("Loading Spaces…");
		expect(root.textContent).not.toContain("No Spaces yet");
		expect(root.querySelector("button, summary")).toBeNull();
	});

	it("shows Retry when Spaces are unavailable and calls the supplied callback on activation", () => {
		const onRetry = show({ status: "unavailable" });

		expect(root.querySelector('[role="status"]')?.textContent).toBe("Could not load Spaces.");
		expect(root.textContent).not.toContain("No Spaces yet");
		expect(onRetry).not.toHaveBeenCalled();
		const retry = root.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		expect(retry?.disabled).toBe(false);
		retry?.click();
		expect(onRetry).toHaveBeenCalledExactlyOnceWith();
	});
});
