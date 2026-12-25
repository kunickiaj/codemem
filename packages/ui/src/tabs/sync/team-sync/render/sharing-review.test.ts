import { act } from "preact/test-utils";
import { afterEach, expect, it } from "vitest";
import { state } from "../../../../lib/state";
import { renderSyncSharingReview } from "./sharing-review";

afterEach(() => {
	state.lastSyncLegacySharedReview = null;
	state.lastSyncSharingReview = [];
	act(() => renderSyncSharingReview());
	document.body.replaceChildren();
});

it("keeps the Advanced review read-only even with an earlier server's suggestions", () => {
	document.body.innerHTML = `<section id="syncSharingReview" hidden>
		<div id="syncSharingReviewMeta"></div><div id="syncSharingReviewList"></div>
	</section>`;
	state.lastSyncSharingReview = [{ peer_name: "Current peer", shareable_count: 3 }];
	state.lastSyncLegacySharedReview = {
		has_data: true,
		memory_count: 2,
		target_scopes: [{ scope_id: "team", label: "Earlier destination" }],
		groups: ["Alpha", "Beta"].map((name) => ({
			display_project: name,
			workspace_identity: name,
			memory_count: 1,
			reassignable_memory_count: 1,
			suggested_scope_id: "team",
			suggestion_reason: "Review this destination.",
			memory_samples: [{ id: 1, title: `${name} example`, body_preview: "Saved text" }],
		})),
	};
	act(() => renderSyncSharingReview());

	const panel = document.getElementById("syncSharingReview");
	expect(panel?.hidden).toBe(false);
	expect(panel?.textContent).toContain("Read-only");
	expect(panel?.textContent).toContain("Current peer");
	expect(panel?.textContent).toContain("Review my memories in Feed");
	expect(panel?.textContent).not.toMatch(/preview|reassign|destination|promot|suggested/i);
	expect(panel?.querySelector("select, input[type=checkbox]")).toBeNull();
	expect(panel?.querySelectorAll("details")).toHaveLength(2);
	const search = panel?.querySelector<HTMLInputElement>('input[type="search"]');
	if (!search) throw new Error("Missing project search");
	act(() => {
		search.value = "ALPHA";
		search.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(panel?.textContent).toContain("Alpha example");
	expect(panel?.textContent).toContain("Saved text");
	expect(panel?.textContent).not.toContain("Beta example");
});
