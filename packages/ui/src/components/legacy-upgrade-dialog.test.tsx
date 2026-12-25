import type { ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./primitives/radix-dialog", () => {
	let previouslyOpen = false;
	return {
		RadixDialog: (props: {
			children?: ComponentChildren;
			contentId: string;
			onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
			onOpenAutoFocus?: (event: { preventDefault: () => void }) => void;
			onOpenChange: (open: boolean) => void;
			open: boolean;
		}) => {
			if (!props.open) {
				if (previouslyOpen) {
					queueMicrotask(() => props.onCloseAutoFocus?.({ preventDefault: () => undefined }));
				}
				previouslyOpen = false;
				return null;
			}
			if (!previouslyOpen) {
				queueMicrotask(() => props.onOpenAutoFocus?.({ preventDefault: () => undefined }));
			}
			previouslyOpen = true;
			return (
				<div
					id={props.contentId}
					onKeyDown={(event) => {
						if (event.key === "Escape") props.onOpenChange(false);
					}}
					role="dialog"
				>
					{props.children}
				</div>
			);
		},
		RadixDialogTitle: ({ children, id }: { children?: ComponentChildren; id?: string }) => (
			<h2 id={id}>{children}</h2>
		),
	};
});

import type { SyncLegacySharedReviewItem } from "../tabs/sync/components/sync-sharing-review";
import {
	hideLegacyUpgradeDialog,
	type LegacyUpgradeDialogActions,
	mountLegacyUpgradeDialog,
	showLegacyUpgradeDialog,
} from "./legacy-upgrade-dialog";

afterEach(() => {
	hideLegacyUpgradeDialog();
	document.body.replaceChildren();
});

function reviewGroup(name: string) {
	return {
		displayProject: name,
		identitySource: "git_remote",
		lastUpdatedAt: null,
		memoryCount: 3,
		memorySamples: [],
		peerOwnedMemoryCount: 0,
		reassignableMemoryCount: 3,
		suggestedScopeId: "scope-team",
		suggestionReason: null,
		workspaceIdentity: `workspace-${name}`,
	};
}

function legacyReview(groups: string[]): SyncLegacySharedReviewItem | null {
	if (groups.length === 0) return null;
	return {
		groups: groups.map(reviewGroup),
		memoryCount: groups.length * 3,
		scopeId: "legacy-shared-review",
		totalGroupCount: groups.length,
	};
}

function mountDialog(overrides: Partial<LegacyUpgradeDialogActions> = {}) {
	const trigger = document.createElement("button");
	trigger.textContent = "Open";
	document.body.append(trigger);
	const mount = document.createElement("div");
	document.body.append(mount);
	const actions = {
		onDismiss: vi.fn(),
		onReviewProjects: vi.fn(),
		readReview: vi.fn(() => legacyReview(["alpha", "beta"])),
		...overrides,
	};
	mountLegacyUpgradeDialog(mount, actions);
	return { actions, mount, trigger };
}

describe("LegacyUpgradeDialog", () => {
	it("uses Radix modal focus and Escape cleanup while preserving dismissal", async () => {
		const { actions, trigger } = mountDialog();
		trigger.focus();

		act(() => showLegacyUpgradeDialog({ groupCount: 2, memoryCount: 12 }));
		await vi.waitFor(() => {
			expect(document.activeElement).toBe(document.getElementById("legacyUpgradeReviewGroups"));
		});
		expect(document.getElementById("legacyUpgradeSummary")?.textContent).toContain(
			"12 memories in 2 projects",
		);
		expect(document.getElementById("legacyUpgradeDescription")?.textContent).toContain(
			"can’t move them to a Space",
		);

		const checkbox = document.getElementById("legacyUpgradeDontShow") as HTMLInputElement;
		checkbox.checked = true;
		act(() => {
			document.activeElement?.dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
			);
		});

		await vi.waitFor(() => {
			expect(document.getElementById("legacyUpgradeModal")).toBeNull();
			expect(document.activeElement).toBe(trigger);
		});
		expect(actions.onDismiss).toHaveBeenCalledOnce();
	});

	it("does not close from the backdrop and keeps the project list in the dialog", async () => {
		const { actions } = mountDialog();
		act(() => showLegacyUpgradeDialog({ groupCount: 1, memoryCount: 4 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());

		act(() => document.getElementById("legacyUpgradeModal")?.click());
		expect(document.getElementById("legacyUpgradeModal")).not.toBeNull();

		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());
		expect(actions.onReviewProjects).not.toHaveBeenCalled();
		expect(document.getElementById("legacyUpgradeModal")).not.toBeNull();
	});

	it("saves Don't show this again before the project list replaces the checkbox", async () => {
		const saved: Array<boolean | undefined> = [];
		mountDialog({
			onDismiss: vi.fn(() => {
				saved.push(
					(document.getElementById("legacyUpgradeDontShow") as HTMLInputElement | null)?.checked,
				);
			}),
		});
		act(() => showLegacyUpgradeDialog({ groupCount: 1, memoryCount: 4 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());
		(document.getElementById("legacyUpgradeDontShow") as HTMLInputElement).checked = true;

		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());

		expect(saved).toEqual([true]);
		expect(document.getElementById("legacyUpgradeDontShow")).toBeNull();
		expect(document.getElementById("legacyUpgradeModal")).not.toBeNull();
	});

	it("shows the group review in the dialog and moves focus to it", async () => {
		mountDialog();
		act(() => showLegacyUpgradeDialog({ groupCount: 2, memoryCount: 6 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());

		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());

		const review = document.getElementById("legacyUpgradeReview");
		await vi.waitFor(() => expect(document.activeElement).toBe(review));
		expect(document.getElementById("legacyUpgradeTitle")?.textContent).toBe(
			"Review older shared memories",
		);
		expect(review?.textContent).toContain("alpha");
		expect(review?.textContent).toContain("beta");
		expect(document.getElementById("legacyUpgradeReviewGroups")).toBeNull();
	});

	it("keeps older groups readable even when cached status offers a destination", async () => {
		mountDialog();
		act(() => showLegacyUpgradeDialog({ groupCount: 2, memoryCount: 6 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());
		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());
		const review = document.getElementById("legacyUpgradeReview");
		expect(review?.textContent).toContain("Read-only");
		expect(review?.textContent).toContain("alpha");
		expect(review?.textContent).toContain("beta");
		expect(review?.querySelector("select, input[type=checkbox]")).toBeNull();
		expect(review?.textContent).not.toMatch(/preview|reassign|suggested|select visible/i);
	});
});

describe("LegacyUpgradeDialog review stage", () => {
	it("says when nothing is left to review", async () => {
		mountDialog({ readReview: vi.fn(() => null) });
		act(() => showLegacyUpgradeDialog({ groupCount: 1, memoryCount: 3 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());

		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());

		expect(document.getElementById("legacyUpgradeReview")?.textContent).toBe(
			"There are no older shared memories to show.",
		);
	});

	it("closes from the review and sends Manage all projects to Projects", async () => {
		const { actions } = mountDialog();
		act(() => showLegacyUpgradeDialog({ groupCount: 2, memoryCount: 6 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());
		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());

		act(() => document.getElementById("legacyUpgradeClose")?.click());
		expect(actions.onDismiss).toHaveBeenCalledTimes(2);
		expect(document.getElementById("legacyUpgradeModal")).toBeNull();

		act(() => showLegacyUpgradeDialog({ groupCount: 2, memoryCount: 6 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());
		expect(document.getElementById("legacyUpgradeReview")).toBeNull();
		act(() => document.getElementById("legacyUpgradeReviewGroups")?.click());
		const manageAll = [...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Manage all projects",
		);
		act(() => manageAll?.click());
		expect(actions.onReviewProjects).toHaveBeenCalledOnce();
		expect(document.getElementById("legacyUpgradeModal")).toBeNull();
	});

	it("routes Manage all projects from the summary to Projects", async () => {
		const { actions } = mountDialog();
		act(() => showLegacyUpgradeDialog({ groupCount: 1, memoryCount: 4 }));
		await vi.waitFor(() => expect(document.getElementById("legacyUpgradeModal")).not.toBeNull());

		act(() => document.getElementById("legacyUpgradeReviewProjects")?.click());

		expect(actions.onDismiss).toHaveBeenCalledOnce();
		expect(actions.onReviewProjects).toHaveBeenCalledOnce();
	});
});
