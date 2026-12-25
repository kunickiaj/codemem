/* Sharing review renderer for the team-sync card — renders the
 * "Teammates are receiving your memories" review surface and routes
 * the "Review" CTA back to the Feed tab filtered by the current actor. */

import { h } from "preact";
import { setFeedScopeFilter, state } from "../../../../lib/state";
import { clearSyncMount, renderIntoSyncMount } from "../../components/render-root";
import {
	SyncSharingReview,
	type SyncSharingReviewItem,
} from "../../components/sync-sharing-review";
import { legacySharedReviewView } from "./legacy-review-view";

function openFeedSharingReview() {
	setFeedScopeFilter("mine");
	state.feedQuery = "";
	window.location.hash = "feed";
}

function openProjectsReview() {
	window.location.hash = "projects";
}

export function renderSyncSharingReview() {
	const panel = document.getElementById("syncSharingReview");
	const meta = document.getElementById("syncSharingReviewMeta");
	const list = document.getElementById("syncSharingReviewList") as HTMLElement | null;
	if (!panel || !meta || !list) return;
	const title = panel.querySelector<HTMLElement>(".settings-group-title");
	const items = Array.isArray(state.lastSyncSharingReview) ? state.lastSyncSharingReview : [];
	const legacyReview = legacySharedReviewView(state.lastSyncLegacySharedReview);
	if (!items.length && !legacyReview) {
		clearSyncMount(list);
		panel.hidden = true;
		return;
	}
	panel.hidden = false;
	if (title) title.textContent = legacyReview ? "Sharing review" : "What teammates will receive";
	const scopeLabel = state.currentProject
		? `current project (${state.currentProject})`
		: "all allowed projects";
	meta.textContent = items.length
		? `Teammates receive memories from ${scopeLabel} by default. Use Only me on a memory when it should stay local.`
		: "These memories were shared before codemem had Spaces.";
	const reviewItems: SyncSharingReviewItem[] = items.map((item) => ({
		actorDisplayName: String(item.actor_display_name || item.actor_id || "unknown"),
		actorId: String(item.actor_id || "unknown"),
		peerName: String(item.peer_name || item.peer_device_id || "Device"),
		privateCount: Number(item.private_count || 0),
		scopeLabel: String(item.scope_label || "All allowed projects"),
		shareableCount: Number(item.shareable_count || 0),
	}));
	renderIntoSyncMount(
		list,
		h(SyncSharingReview, {
			items: reviewItems,
			legacyReview,
			onLegacyReview: openProjectsReview,
			onReview: openFeedSharingReview,
		}),
	);
}
