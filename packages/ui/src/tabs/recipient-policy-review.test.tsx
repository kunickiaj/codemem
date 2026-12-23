import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({
	RecipientPolicyReviewStaleError: class RecipientPolicyReviewStaleError extends Error {},
	resolveRecipientPolicyReview: vi.fn(),
	resolveRecipientPolicyReviewBulk: vi.fn(),
}));

import * as api from "../lib/api";
import type {
	RecipientPolicyBlockedItemV1,
	RecipientPolicyReviewItemV1,
	RecipientPolicyReviewListV1,
} from "../lib/api/sync";
import { OptionalSharingSuggestions, renderRecipientPolicyReview } from "./recipient-policy-review";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}

function reviewItem(
	overrides: Partial<RecipientPolicyReviewItemV1> = {},
): RecipientPolicyReviewItemV1 {
	const preview = {
		affectedDeviceCount: 1,
		affectedMemoryCount: 3,
		affectedProjectCount: 1,
		effect: "none" as const,
		effectiveDevices: [
			{
				assignment: "assigned" as const,
				deviceId: "device-fixture",
				displayName: "Fixture device",
				identityId: "identity-fixture",
			},
		],
		projects: [{ canonicalIdentity: "project-fixture", displayName: "Fixture project" }],
		requiresDecisionInput: false,
	};
	return {
		conditionCode: "suggest_team_candidate",
		finding: "Older sharing needs a decision.",
		options: [
			{
				affectedDeviceCount: 1,
				affectedMemoryCount: 3,
				affectedProjectCount: 1,
				decision: "keep_current_setup",
				effect: "none",
				label: "Keep current setup unchanged",
				preview,
			},
		],
		projectGroup: { displayName: "Fixture project", identity: "project-fixture" },
		reason: "Review the existing sharing evidence.",
		recommendedDecision: "keep_current_setup",
		resolution: null,
		reviewItemId: "review-fixture",
		sourceFingerprint: "fingerprint-fixture",
		state: "open",
		version: 1,
		...overrides,
	};
}

function itemWithChoices(
	id: string,
	displayName: string,
	requiresDecisionInput = false,
): RecipientPolicyReviewItemV1 {
	const item = reviewItem({
		projectGroup: { displayName, identity: `project-${id}` },
		reviewItemId: `review-${id}`,
		sourceFingerprint: `fingerprint-${id}`,
	});
	item.options = [
		...item.options,
		{
			...item.options[0],
			decision: "reject_suggestion",
			label: "Reject suggestion",
			preview: { ...item.options[0].preview, requiresDecisionInput },
		},
	];
	return item;
}

function review(overrides: Partial<RecipientPolicyReviewListV1> = {}): RecipientPolicyReviewListV1 {
	return {
		blockedItems: [],
		categoryCounts: { actionableReview: 1, blockedRepair: 0, preservedContinuity: 0 },
		continuity: null,
		reviewItems: [reviewItem()],
		version: 1,
		...overrides,
	};
}

function blockedItem(): RecipientPolicyBlockedItemV1 {
	return {
		blockedItemId: "blocked-fixture",
		finding: "Project identity needs repair.",
		ownerLabel: "Project owner",
		reason: "The source identity is unstable.",
		repair: {
			kind: "reassign_project",
			label: "Repair project identity",
			projectIdentity: "project-fixture",
		},
		repairAction: "Choose a stable project identity.",
		version: 1,
	};
}

describe("recipient policy optional review", () => {
	beforeEach(() => {
		document.body.innerHTML = '<div id="mount"></div>';
		vi.mocked(api.resolveRecipientPolicyReview).mockResolvedValue({
			errorCode: null,
			idempotent: false,
			reviewItemId: "review-fixture",
			sourceFingerprint: "fingerprint-fixture",
			status: "applied",
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
		document.body.innerHTML = "";
	});

	it("makes local suggestions optional and records only an explicitly applied choice", async () => {
		const item = reviewItem();
		const base = item.options[0];
		item.options.push(
			{ ...base, decision: "apply_recommendation", label: "Use the local Identity" },
			{ ...base, decision: "keep_project_local", label: "Keep Project local" },
			{
				...base,
				decision: "choose_recipients",
				label: "Choose recipients",
				preview: { ...base.preview, requiresDecisionInput: true },
			},
		);
		item.recommendedDecision = "apply_recommendation";
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(mount, review({ reviewItems: [item] }));

		const note = "Apply saves your answer. It doesn't change who receives memories.";
		expect(mount.querySelectorAll(".recipient-policy-review-note")).toHaveLength(1);
		expect(mount.querySelector(".recipient-policy-review-note")?.textContent).toBe(note);
		expect(mount.textContent).not.toContain("Optional review");
		expect(mount.textContent).not.toContain("It does not grant or revoke access");
		expect(mount.textContent).not.toContain("ready to record");
		expect(mount.textContent).not.toContain("Not recorded");
		expect(mount.textContent).not.toContain("Apply all");
		expect(mount.textContent).not.toContain("Suggested:");
		expect(mount.textContent).not.toContain("actionable");
		expect(mount.textContent).not.toContain("Use the local Identity");
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		expect(api.resolveRecipientPolicyReviewBulk).not.toHaveBeenCalled();
		const select = mount.querySelector<HTMLSelectElement>("select");
		if (!select) throw new Error("decision select missing");
		expect([...select.options].map((option) => option.textContent)).toContain(
			"Record local preference (access unchanged)",
		);
		act(() => {
			select.value = "keep_project_local";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		await act(async () => {
			mount.querySelector<HTMLButtonElement>('[data-review-control="apply"]')?.click();
			await Promise.resolve();
		});
		expect(api.resolveRecipientPolicyReview).toHaveBeenCalledExactlyOnceWith({
			decision: "keep_project_local",
			reviewItemId: item.reviewItemId,
			sourceFingerprint: item.sourceFingerprint,
		});
	});
});

describe("recipient policy review pending guards", () => {
	beforeEach(() => {
		document.body.innerHTML = '<div id="mount"></div>';
		vi.mocked(api.resolveRecipientPolicyReview).mockResolvedValue({
			errorCode: null,
			idempotent: false,
			reviewItemId: "review-fixture",
			sourceFingerprint: "fingerprint-fixture",
			status: "applied",
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
		document.body.innerHTML = "";
	});

	it("keeps decision controls pending until a slow refresh settles", async () => {
		const refresh = deferred();
		const onRefresh = vi.fn(() => refresh.promise);
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(mount, review(), { onRefresh });
		const apply = mount.querySelector<HTMLButtonElement>('[data-review-control="apply"]');
		const select = mount.querySelector<HTMLSelectElement>(".recipient-policy-review-select");
		expect(select?.classList.contains("project-domain-select")).toBe(false);
		if (!apply || !select) throw new Error("review controls missing");

		await act(async () => {
			act(() => {
				apply.click();
				apply.click();
			});
			await Promise.resolve();
		});

		expect(api.resolveRecipientPolicyReview).toHaveBeenCalledTimes(1);
		expect(onRefresh).toHaveBeenCalledTimes(1);
		expect(apply.disabled).toBe(true);
		expect(select.disabled).toBe(true);
		apply.click();
		expect(api.resolveRecipientPolicyReview).toHaveBeenCalledTimes(1);
		act(() => renderRecipientPolicyReview(mount, review(), { onRefresh }));
		const remountedApply = mount.querySelector<HTMLButtonElement>('[data-review-control="apply"]');
		const remountedSelect = mount.querySelector<HTMLSelectElement>(
			".recipient-policy-review-select",
		);
		expect(remountedApply?.disabled).toBe(true);
		expect(remountedSelect?.disabled).toBe(true);

		await act(async () => {
			refresh.resolve();
			await refresh.promise;
		});

		expect(remountedApply?.disabled).toBe(false);
		expect(remountedSelect?.disabled).toBe(false);
	});

	it("runs a blocked repair once for same-turn clicks", async () => {
		const repair = deferred();
		const onRepair = vi.fn(() => repair.promise);
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(
			mount,
			review({
				blockedItems: [blockedItem()],
				categoryCounts: { actionableReview: 0, blockedRepair: 1, preservedContinuity: 0 },
				reviewItems: [],
			}),
			{ onRepair },
		);
		const button = mount.querySelector<HTMLButtonElement>("button[aria-describedby]");
		if (!button) throw new Error("repair control missing");

		await act(async () => {
			act(() => {
				button.click();
				button.click();
			});
			await Promise.resolve();
		});

		expect(onRepair).toHaveBeenCalledExactlyOnceWith(blockedItem().repair, button);
		act(() =>
			renderRecipientPolicyReview(
				mount,
				review({
					blockedItems: [blockedItem()],
					categoryCounts: { actionableReview: 0, blockedRepair: 1, preservedContinuity: 0 },
					reviewItems: [],
				}),
				{ onRepair },
			),
		);
		const remountedButton = mount.querySelector<HTMLButtonElement>("button[aria-describedby]");
		expect(remountedButton?.disabled).toBe(true);

		await act(async () => {
			repair.resolve();
			await repair.promise;
		});

		expect(remountedButton?.disabled).toBe(false);
	});
});

describe("recipient policy review responses", () => {
	afterEach(() => {
		vi.clearAllMocks();
		document.body.innerHTML = "";
	});

	it("excludes input-required actions and leaves their recommended choice unselected", () => {
		document.body.innerHTML = '<div id="mount"></div>';
		const item = reviewItem();
		const base = item.options[0];
		item.options.push(
			...(
				[
					"choose_recipients",
					"attach_device_to_identity",
					"create_identity",
					"remove_stale_device",
				] as const
			).map((decision) => ({
				...base,
				decision,
				label: decision,
				preview: { ...base.preview, requiresDecisionInput: true },
			})),
		);
		item.recommendedDecision = "choose_recipients";
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(mount, review({ reviewItems: [item] }));
		const select = mount.querySelector<HTMLSelectElement>("select");
		const apply = mount.querySelector<HTMLButtonElement>('[data-review-control="apply"]');
		if (!select || !apply) throw new Error("review controls missing");
		expect([...select.options].map((option) => option.value)).toEqual(["", "keep_current_setup"]);
		expect(select.selectedOptions[0]?.textContent).toBe("Choose a review response");
		expect(apply.disabled).toBe(true);
		expect(mount.textContent).toContain("Choose recipients first (Update sharing, below)");
		apply.click();
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
		expect(api.resolveRecipientPolicyReviewBulk).not.toHaveBeenCalled();
		act(() => {
			select.value = "keep_current_setup";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(select.value).toBe("keep_current_setup");
		expect(apply.disabled).toBe(false);
		expect(api.resolveRecipientPolicyReview).not.toHaveBeenCalled();
	});
});

describe("recipient policy review bulk actions", () => {
	beforeEach(() => {
		document.body.innerHTML = '<div id="mount"></div>';
		vi.mocked(api.resolveRecipientPolicyReviewBulk).mockImplementation(async (requests) => ({
			results: requests.map((request) => ({
				errorCode: null,
				idempotent: false,
				reviewItemId: request.reviewItemId,
				sourceFingerprint: request.sourceFingerprint,
				status: "applied" as const,
			})),
			version: 1,
		}));
	});

	afterEach(() => {
		vi.clearAllMocks();
		document.body.innerHTML = "";
	});

	it("applies each selected row's current decision in one request", async () => {
		const first = itemWithChoices("first", "First project");
		const second = itemWithChoices("second", "Second project");
		const onRefresh = vi.fn();
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(mount, review({ reviewItems: [first, second] }), {
			onRefresh,
		});
		const selects = mount.querySelectorAll<HTMLSelectElement>(".recipient-policy-review-select");
		act(() => {
			selects[1].value = "reject_suggestion";
			selects[1].dispatchEvent(new Event("change", { bubbles: true }));
			mount.querySelector<HTMLInputElement>('input[aria-label^="Select First project:"]')?.click();
			mount.querySelector<HTMLInputElement>('input[aria-label^="Select Second project:"]')?.click();
		});

		await act(async () => {
			const apply = [...mount.querySelectorAll("button")].find((button) =>
				button.textContent?.startsWith("Apply selected"),
			);
			apply?.click();
			await Promise.resolve();
		});

		expect(api.resolveRecipientPolicyReviewBulk).toHaveBeenCalledWith([
			{
				decision: "keep_current_setup",
				reviewItemId: "review-first",
				sourceFingerprint: "fingerprint-first",
			},
			{
				decision: "reject_suggestion",
				reviewItemId: "review-second",
				sourceFingerprint: "fingerprint-second",
			},
		]);
		expect(onRefresh).toHaveBeenCalledTimes(1);
	});

	it("selects all ready rows, applies them, and skips choices requiring input", async () => {
		const actionable = itemWithChoices("ready", "Ready project");
		const blocked = itemWithChoices("blocked", "Blocked project", true);
		blocked.recommendedDecision = "reject_suggestion";
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(mount, review({ reviewItems: [actionable, blocked] }));

		act(() => {
			mount
				.querySelector<HTMLInputElement>('input[aria-label="Select all ready review decisions"]')
				?.click();
		});
		await act(async () => {
			const applySelected = [...mount.querySelectorAll("button")].find(
				(button) => button.textContent === "Apply selected (1)",
			);
			applySelected?.click();
			await Promise.resolve();
		});

		expect(api.resolveRecipientPolicyReviewBulk).toHaveBeenCalledWith([
			{
				decision: "keep_current_setup",
				reviewItemId: "review-ready",
				sourceFingerprint: "fingerprint-ready",
			},
		]);
		expect(
			mount.querySelector<HTMLInputElement>('input[aria-label^="Select Blocked project:"]')
				?.disabled,
		).toBe(true);
	});

	it("does not bulk-submit a row already applying individually", async () => {
		const pending = deferred();
		vi.mocked(api.resolveRecipientPolicyReview).mockReturnValueOnce(
			pending.promise.then(() => ({
				errorCode: null,
				idempotent: false,
				reviewItemId: "review-ready",
				sourceFingerprint: "fingerprint-ready",
				status: "applied" as const,
			})),
		);
		const mount = document.getElementById("mount");
		if (!mount) throw new Error("review mount missing");
		renderRecipientPolicyReview(
			mount,
			review({ reviewItems: [itemWithChoices("ready", "Ready project")] }),
		);

		await act(async () => {
			mount.querySelector<HTMLButtonElement>('[data-review-control="apply"]')?.click();
			await Promise.resolve();
		});
		act(() => {
			mount.querySelector<HTMLInputElement>('input[aria-label^="Select Ready project:"]')?.click();
		});
		const applySelected = [...mount.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.textContent?.startsWith("Apply selected"),
		);
		expect(applySelected?.disabled).toBe(true);
		applySelected?.click();
		expect(api.resolveRecipientPolicyReview).toHaveBeenCalledTimes(1);
		expect(api.resolveRecipientPolicyReviewBulk).not.toHaveBeenCalled();

		await act(async () => {
			pending.resolve();
			await pending.promise;
		});
	});
});

let reviewMount: HTMLElement;
let optionalMount: HTMLElement;

function optionalItem(id: string, displayName: string): RecipientPolicyReviewItemV1 {
	return { ...itemWithChoices(id, displayName), conditionCode: "suggest_local_identity" };
}

function renderBoth(list: RecipientPolicyReviewListV1, onRefresh?: () => Promise<void>) {
	act(() => {
		renderRecipientPolicyReview(reviewMount, list, { onRefresh });
		render(<OptionalSharingSuggestions />, optionalMount);
	});
}

const summary = () => optionalMount.querySelector("summary");
const details = () => optionalMount.querySelector("details");

function withOptionalMounts() {
	beforeEach(() => {
		document.body.innerHTML = '<div id="mount"></div><div id="optional"></div>';
		reviewMount = document.getElementById("mount") as HTMLElement;
		optionalMount = document.getElementById("optional") as HTMLElement;
		vi.mocked(api.resolveRecipientPolicyReview).mockResolvedValue({
			errorCode: null,
			idempotent: false,
			reviewItemId: "review-one",
			sourceFingerprint: "fingerprint-one",
			status: "applied",
		});
	});

	afterEach(() => {
		act(() => {
			renderRecipientPolicyReview(reviewMount, review({ reviewItems: [] }));
			render(null, optionalMount);
		});
		vi.clearAllMocks();
		document.body.innerHTML = "";
	});
}

describe("optional sharing suggestions", () => {
	withOptionalMounts();

	it("moves local Identity suggestions into one collapsed disclosure and hides an empty card", () => {
		renderBoth(
			review({ reviewItems: [optionalItem("one", "Atlas"), optionalItem("two", "Birch")] }),
		);

		expect(reviewMount.hidden).toBe(true);
		expect(reviewMount.textContent).toBe("");
		expect(summary()?.textContent).toBe("2 optional sharing suggestions");
		expect(details()?.open).toBe(false);
		expect(optionalMount.querySelectorAll(".recipient-policy-review-note")).toHaveLength(1);
		expect(optionalMount.textContent).toContain("Apply selected (0)");
	});

	it("names a single suggestion in the singular", () => {
		renderBoth(review({ reviewItems: [optionalItem("one", "Atlas")] }));

		expect(summary()?.textContent).toBe("1 optional sharing suggestion");
	});

	it("keeps team candidates and unassigned devices in the Sharing review card", () => {
		const team = itemWithChoices("team", "Team project");
		const device = {
			...itemWithChoices("device", "Device project"),
			conditionCode: "unassigned_effective_device" as const,
		};
		renderBoth(review({ reviewItems: [team, device, optionalItem("one", "Atlas")] }));

		expect(reviewMount.hidden).toBe(false);
		expect(reviewMount.querySelector("h2")?.textContent).toBe("Sharing review 2");
		expect(reviewMount.textContent).toContain("Team project");
		expect(reviewMount.textContent).toContain("Device project");
		expect(reviewMount.textContent).not.toContain("Atlas");
		expect(reviewMount.querySelectorAll(".recipient-policy-review-note")).toHaveLength(1);
		expect(summary()?.textContent).toBe("1 optional sharing suggestion");
	});

	it("shows the card for blocked repairs alone and no disclosure without suggestions", () => {
		renderBoth(review({ blockedItems: [blockedItem()], reviewItems: [] }));

		expect(reviewMount.hidden).toBe(false);
		expect(reviewMount.textContent).toContain("Blocked repairs");
		expect(details()).toBeNull();
		expect(optionalMount.querySelector('[role="status"]')).not.toBeNull();
	});

	it("defers long blocked lists and keeps them open across refreshes", () => {
		const blockedItems = Array.from({ length: 120 }, (_, i) => ({
			...blockedItem(),
			blockedItemId: `blocked-${i}`,
		}));
		const show = () => renderBoth(review({ blockedItems, reviewItems: [] }));
		show();
		const rows = () => reviewMount.querySelectorAll(".recipient-policy-blocked-item");
		expect(rows()).toHaveLength(0);
		const toggle = reviewMount.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(toggle?.textContent).toContain("Blocked repairs 120");
		act(() => toggle?.click());
		expect(rows()).toHaveLength(120);
		show();
		expect(rows()).toHaveLength(120);
		act(() => toggle?.click());
		expect(rows()).toHaveLength(0);
	});

	it("stays open across a refresh while suggestions remain", () => {
		renderBoth(
			review({ reviewItems: [optionalItem("one", "Atlas"), optionalItem("two", "Birch")] }),
		);
		act(() => {
			const element = details();
			if (!element) throw new Error("disclosure missing");
			element.open = true;
			element.dispatchEvent(new Event("toggle"));
		});

		renderBoth(review({ reviewItems: [optionalItem("two", "Birch")] }));

		expect(details()?.open).toBe(true);
		expect(summary()?.textContent).toBe("1 optional sharing suggestion");
	});
});

describe("optional sharing suggestion focus", () => {
	withOptionalMounts();

	it("moves focus to the summary and keeps the result when the saved row leaves", async () => {
		const remaining = review({ reviewItems: [optionalItem("two", "Birch")] });
		const onRefresh = vi.fn(async () => {
			renderBoth(remaining, onRefresh);
		});
		renderBoth(
			review({ reviewItems: [optionalItem("one", "Atlas"), optionalItem("two", "Birch")] }),
			onRefresh,
		);
		const apply = optionalMount.querySelector<HTMLButtonElement>('[data-review-control="apply"]');
		if (!apply) throw new Error("apply missing");
		act(() => apply.focus());

		await act(async () => {
			apply.click();
			await Promise.resolve();
		});
		await act(async () => {
			await Promise.resolve();
		});

		expect(onRefresh).toHaveBeenCalledTimes(1);
		expect(optionalMount.textContent).not.toContain("Atlas");
		expect(document.activeElement).toBe(summary());
		expect(optionalMount.querySelector('[role="status"]')?.textContent).toBe("Applied");
	});

	it("shows a failed apply's message in the open disclosure and announces it once", async () => {
		vi.mocked(api.resolveRecipientPolicyReview).mockRejectedValueOnce(
			new Error("Coordinator offline"),
		);
		renderBoth(review({ reviewItems: [optionalItem("one", "Atlas")] }));
		act(() => {
			const element = details();
			if (!element) throw new Error("disclosure missing");
			element.open = true;
			element.dispatchEvent(new Event("toggle"));
		});
		const apply = optionalMount.querySelector<HTMLButtonElement>('[data-review-control="apply"]');
		if (!apply) throw new Error("apply missing");

		await act(async () => {
			apply.click();
			await Promise.resolve();
		});

		await vi.waitFor(() =>
			expect(details()?.querySelector(".recipient-policy-review-status")?.textContent).toBe(
				"Coordinator offline",
			),
		);
		const visible = details()?.querySelector(".recipient-policy-review-status");
		expect(visible?.closest(".sr-only")).toBeNull();
		expect(visible?.getAttribute("aria-hidden")).toBe("true");
		const live = optionalMount.querySelectorAll('[aria-live="polite"]');
		expect(live).toHaveLength(1);
		expect(live[0]?.textContent).toBe("Coordinator offline");
		expect(optionalMount.textContent).toContain("Atlas");
	});

	it("leaves focus alone when it moved out of the list on purpose", () => {
		const outside = document.createElement("button");
		document.body.append(outside);
		renderBoth(
			review({ reviewItems: [optionalItem("one", "Atlas"), optionalItem("two", "Birch")] }),
		);
		const select = optionalMount.querySelector<HTMLSelectElement>("select");
		act(() => select?.focus());
		act(() => outside.focus());

		renderBoth(review({ reviewItems: [optionalItem("two", "Birch")] }));

		expect(document.activeElement).toBe(outside);
	});
});
