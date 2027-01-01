/* Peer status derivations — translate raw peer records (status,
 * last_error, has_error) into the UI status chip (connected /
 * needs-repair / offline / waiting) and the longer trust-summary
 * blurb (two-way trust / needs re-pairing / needs review, etc.). */

import {
	cleanText,
	type DirectSyncRefusal,
	directSyncRefusal,
	isConnectivityPeerError,
	isUnauthorizedPeerError,
	peerErrorText,
} from "./internal";
import type {
	PeerAuthorizedScopeLike,
	PeerDirection,
	PeerLike,
	PeerPerScopeSyncLike,
	PeerProjectScopeLike,
	PeerScopeRejectionReason,
	UiPeerTrustSummary,
	UiSyncStatus,
} from "./types";

// Direction hints describe observed activity, independently of backlog or completeness.
export function derivePeerDirection(peer: PeerLike): PeerDirection {
	const inCount = peer.sync_health?.receive?.operations_24h ?? 0;
	const outCount = peer.sync_health?.send?.operations_24h ?? 0;
	if (inCount > 0 && outCount > 0) return "bidirectional";
	if (outCount > 0) return "publishing";
	if (inCount > 0) return "subscribed";
	return "none";
}

export function derivePeerUiStatus(peer: PeerLike): UiSyncStatus {
	if (explicitPairingRefusal(peer)) return "needs-repair";
	// A peer this device won't sync with directly is reachable, so it isn't offline.
	if (directSyncRefusalSummary(peer)) return "needs-repair";
	const peerState = cleanText(peer?.status?.peer_state);
	if (peerState === "offline" || peerState === "stale") return "offline";
	const lastError = peerErrorText(peer);
	if (isUnauthorizedPeerError(lastError)) return "needs-repair";
	if (isConnectivityPeerError(lastError)) return "offline";
	if (peer?.has_error || peerState === "degraded") return "needs-repair";
	if (peerState === "online") return "connected";
	if (peer?.status?.fresh) return "connected";
	return "waiting";
}

function explicitPairingRefusal(peer: PeerLike): UiPeerTrustSummary | null {
	if (!peer.pairing_saved_at) return null;
	const failure = peer.sync_health?.authorization_failure;
	if (failure === "trust")
		return {
			state: "needs-review",
			badgeLabel: "Connection refused",
			description: "The other device did not authorize this connection.",
			isWarning: true,
		};
	if (failure === "scope")
		return {
			state: "needs-review",
			badgeLabel: "Space access refused",
			description: "The peer is not authorized for one or more Spaces.",
			isWarning: true,
		};
	return null;
}

const FIX_ADDRESS = "Fix address";
const HTTPS_ADDRESS_HELP =
	"Direct sync can't use the saved https:// address. Use the other device's http:// sync address or a relay available to both devices. Sync is encrypted either way.";

/** What each direct sync refusal means for the person, and what to do. Matches `codemem sync doctor`. */
const DIRECT_SYNC_REFUSAL_SUMMARIES: Record<DirectSyncRefusal, UiPeerTrustSummary> = {
	peer_key_missing: {
		state: "needs-repairing",
		badgeLabel: "Needs re-pairing",
		description:
			"This device has no saved key for the other device, so it can't sync with it over an encrypted connection. Pair again using a pairing code from the other device.",
		isWarning: true,
	},
	legacy_not_allowed: {
		state: "needs-review",
		badgeLabel: "Encrypted sync failed",
		description:
			"The devices couldn't open an encrypted connection. Check that both devices run the latest codemem. If they do, check the saved address and network connection.",
		isWarning: true,
	},
	peer_outdated: {
		state: "needs-review",
		badgeLabel: "Update needed",
		description:
			"This device runs a version of codemem that can't sync with this one. Update codemem on it, and sync resumes by itself.",
		isWarning: true,
	},
	peer_off: {
		state: "needs-review",
		badgeLabel: "Settings differ",
		description:
			"The other device has sync_exchange turned off and this device has it on, so nothing moves between them. Set sync_exchange to the same value on both.",
		isWarning: true,
	},
	other_pair_kind: {
		state: "needs-review",
		badgeLabel: "Coordinator differs",
		description:
			"This device knows the other one from a coordinator group, but not the other way round, so nothing moves between them. Check that both use the same coordinator URL and group.",
		isWarning: true,
	},
	off_here: {
		state: "needs-review",
		badgeLabel: "Settings differ",
		description:
			"This device has sync_exchange turned off and the other device has it on, so nothing moves between them. Set sync_exchange to the same value on both.",
		isWarning: true,
	},
	other_pair_kind_here: {
		state: "needs-review",
		badgeLabel: "Coordinator differs",
		description:
			"The other device knows this one from a coordinator group, but not the other way round, so nothing moves between them. Check that both use the same coordinator URL and group.",
		isWarning: true,
	},

	noise_required: {
		state: "needs-review",
		badgeLabel: "Encrypted sync failed",
		description:
			"The other device used encrypted sync before but didn't offer it this time, so this device sent nothing. Check that the other device runs a current codemem. If it does, something on the network may be blocking the encrypted connection.",
		isWarning: true,
	},
	address_has_path: {
		state: "needs-review",
		badgeLabel: FIX_ADDRESS,
		description:
			"A saved address for the other device has a path, and codemem needs the address without one, such as http://host:7337. Pair again using the address without the path.",
		isWarning: true,
	},
	https_not_allowed: {
		state: "needs-review",
		badgeLabel: FIX_ADDRESS,
		description: HTTPS_ADDRESS_HELP,
		isWarning: true,
	},
	noise_required_https: {
		state: "needs-review",
		badgeLabel: FIX_ADDRESS,
		description: HTTPS_ADDRESS_HELP,
		isWarning: true,
	},
};

/** The badge and next step for a reported refusal code, or null. Devices and the sync view share it. */
export function directSyncRefusalView(value: unknown): UiPeerTrustSummary | null {
	const refusal = directSyncRefusal(value);
	return refusal ? DIRECT_SYNC_REFUSAL_SUMMARIES[refusal] : null;
}

function directSyncRefusalSummary(peer: PeerLike): UiPeerTrustSummary | null {
	if (!peer?.has_error) return null;
	return directSyncRefusalView(peer.direct_sync_refusal);
}

function unverifiedPeerTrust(peer: PeerLike): UiPeerTrustSummary {
	if (peer.pairing_saved_at)
		return {
			state: "trusted-by-you",
			badgeLabel: "Pairing saved",
			description: "No connection has been verified since you paired.",
			isWarning: false,
		};
	return {
		state: "trusted-by-you",
		badgeLabel: "Waiting on other device",
		description:
			"This device is already trusted here. Finish setup on the other device before sync can run both ways.",
		isWarning: false,
	};
}

export function derivePeerTrustSummary(peer: PeerLike): UiPeerTrustSummary {
	const refusal = explicitPairingRefusal(peer) ?? directSyncRefusalSummary(peer);
	if (refusal) return refusal;
	const peerStatus = peer?.status || {};
	const peerState = cleanText(peerStatus.peer_state);
	const lastError = peerErrorText(peer);
	const syncOk =
		cleanText(peerStatus.sync_status) === "ok" || cleanText(peerStatus.ping_status) === "ok";
	if (peerState === "offline" || peerState === "stale") {
		return {
			state: "offline",
			badgeLabel: "Offline",
			description: "This device was paired before, but it is offline right now.",
			isWarning: true,
		};
	}
	if (isUnauthorizedPeerError(lastError)) {
		return {
			state: "needs-repairing",
			badgeLabel: "Needs re-pairing",
			description:
				"This device no longer accepts this one. Pair again from the other device, or remove this local record if it no longer belongs here.",
			isWarning: true,
		};
	}
	if (isConnectivityPeerError(lastError)) {
		return {
			state: "offline",
			badgeLabel: "Offline",
			description:
				"This device is saved here, but none of its last known addresses are responding right now.",
			isWarning: true,
		};
	}
	if (syncOk || peerState === "online") {
		return {
			state: "mutual-trust",
			badgeLabel: "Two-way trust",
			description: "Both devices trust each other and sync can run in both directions.",
			isWarning: false,
		};
	}
	if (peer?.has_error || peerState === "degraded") {
		return {
			state: "needs-review",
			badgeLabel: "Needs review",
			description:
				"This device has a sync problem that needs review before you trust the current state again.",
			isWarning: true,
		};
	}
	return unverifiedPeerTrust(peer);
}

const SCOPE_REJECTION_REASON_LABELS: Record<PeerScopeRejectionReason, string> = {
	missing_scope: "Missing scope id",
	sender_not_member: "Sender not a scope member",
	receiver_not_member: "Receiver not a scope member",
	stale_epoch: "Stale or revoked membership",
	scope_mismatch: "Scope mismatch",
	unreadable_version: "Unreadable memory version",
	visibility_filter: "Visibility filter",
	project_filter: "Project filter",
};

export interface PeerScopeRejectionsView {
	total: number;
	badgeLabel: string | null;
	reasons: Array<{ reason: PeerScopeRejectionReason; label: string; count: number }>;
	lastAt: string | null;
}

/**
 * Translate the per-peer scope-rejection summary returned by /api/sync/peers
 * into a UI-ready view. Returns total=0 when nothing has been rejected, in
 * which case the row should not display a rejection badge or detail block.
 */
export function derivePeerScopeRejectionsView(peer: PeerLike): PeerScopeRejectionsView {
	const summary = peer?.scope_rejections;
	const total = Math.max(0, Number(summary?.total ?? 0));
	if (!summary || total === 0) {
		return { total: 0, badgeLabel: null, reasons: [], lastAt: null };
	}
	const reasons: Array<{ reason: PeerScopeRejectionReason; label: string; count: number }> = [];
	for (const [reason, count] of Object.entries(summary.by_reason ?? {})) {
		const numeric = Math.max(0, Number(count ?? 0));
		if (numeric === 0) continue;
		const key = reason as PeerScopeRejectionReason;
		reasons.push({
			reason: key,
			label: SCOPE_REJECTION_REASON_LABELS[key] ?? reason,
			count: numeric,
		});
	}
	reasons.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
	const badgeLabel = total === 1 ? "1 sync rejection" : `${total.toLocaleString()} sync rejections`;
	return {
		total,
		badgeLabel,
		reasons,
		lastAt: summary.last_at ?? null,
	};
}

function cleanList(values: unknown): string[] {
	return Array.isArray(values)
		? values.map((item) => cleanText(item)).filter((item): item is string => Boolean(item))
		: [];
}

function shortList(values: string[], emptyLabel: string): string {
	if (values.length === 0) return emptyLabel;
	const visible = values.slice(0, 3).join(", ");
	const remaining = values.length - 3;
	return remaining > 0 ? `${visible} +${remaining.toLocaleString()} more` : visible;
}

function labelPart(value: string | null, fallback: string): string {
	return value ? value.replaceAll("_", " ") : fallback;
}

export interface PeerAuthorizedDomainViewItem {
	scopeId: string;
	label: string;
	detail: string;
}

export interface PeerAuthorizedDomainsView {
	total: number;
	badgeLabel: string;
	isWarning: boolean;
	domains: PeerAuthorizedDomainViewItem[];
	emptyMessage: string;
}

export interface PeerGrantRoleMismatchView {
	isVisible: boolean;
	badgeLabel: string | null;
	title: string;
	message: string;
	detail: string;
}

export type PeerScopeSyncStatus = "received" | "pending";

export interface PeerScopeSyncViewItem {
	scopeId: string;
	label: string;
	status: PeerScopeSyncStatus;
	badgeLabel: string;
	detail: string;
}

export interface PeerScopeSyncView {
	total: number;
	rows: PeerScopeSyncViewItem[];
	emptyMessage: string;
}

export function derivePeerAuthorizedDomainsView(peer: PeerLike): PeerAuthorizedDomainsView {
	const domains = (Array.isArray(peer.authorized_scopes) ? peer.authorized_scopes : [])
		.map((scope: PeerAuthorizedScopeLike): PeerAuthorizedDomainViewItem | null => {
			const scopeId = cleanText(scope.scope_id);
			const rawLabel = cleanText(scope.label);
			if (!scopeId && !rawLabel) return null;
			const label = rawLabel || "Untitled Space";
			const detail = [
				labelPart(cleanText(scope.kind), "user"),
				labelPart(cleanText(scope.authority_type), "local"),
				`${labelPart(cleanText(scope.role), "member")} role`,
			]
				.filter(Boolean)
				.join(" · ");
			return { scopeId: scopeId || label, label, detail };
		})
		.filter((item): item is PeerAuthorizedDomainViewItem => item != null);
	const total = domains.length;
	return {
		total,
		badgeLabel: total === 1 ? "1 Space" : total > 1 ? `${total} Spaces` : "No Space access",
		isWarning: total === 0,
		domains,
		emptyMessage:
			"No Space access grants exist for this device yet. Advanced project filters cannot send data by themselves.",
	};
}

export function derivePeerScopeSyncView(peer: PeerLike): PeerScopeSyncView {
	const rows = (Array.isArray(peer.per_scope_sync) ? peer.per_scope_sync : [])
		.map((scope: PeerPerScopeSyncLike): PeerScopeSyncViewItem | null => {
			const scopeId = cleanText(scope.scope_id);
			const rawLabel = cleanText(scope.label);
			if (!scopeId && !rawLabel) return null;
			const label = rawLabel || "Untitled Space";
			const lastApplied = cleanText(scope.last_applied_cursor);
			const lastAcked = cleanText(scope.last_acked_cursor);
			const bootstrapped = scope.bootstrapped === true || Boolean(lastApplied);
			const status: PeerScopeSyncStatus = bootstrapped ? "received" : "pending";
			const authority = labelPart(cleanText(scope.authority_type), "local");
			const epoch = Number(scope.membership_epoch ?? 0);
			const detail = [
				`Scope id: ${scopeId || "unknown"}`,
				`${authority} authority`,
				Number.isFinite(epoch) ? `membership epoch ${epoch}` : null,
				lastApplied ? `last applied ${lastApplied}` : null,
				lastAcked ? `last acknowledged ${lastAcked}` : null,
			]
				.filter((value): value is string => Boolean(value))
				.join(" · ");
			return {
				scopeId: scopeId || label,
				label,
				status,
				badgeLabel: status === "received" ? "Received" : "Pending",
				detail,
			};
		})
		.filter((item): item is PeerScopeSyncViewItem => item != null);
	return {
		total: rows.length,
		rows,
		emptyMessage:
			"No per-Space sync progress is available yet. Run sync after both devices have Space access.",
	};
}

const PERSONAL_SCOPE_WORDS = ["personal", "private", "home", "mine", "me"];
const OSS_SCOPE_WORDS = ["oss", "open source", "opensource", "community", "public"];
const WORK_LIKE_SCOPE_WORDS = ["work", "client"];
const LOCAL_SCOPE_WORDS = ["local", "legacy", "review"];

function scopeSearchText(scope: PeerAuthorizedScopeLike): string {
	return [scope.scope_id, scope.label, scope.kind, scope.authority_type]
		.map((value) => cleanText(value) ?? "")
		.join(" ")
		.toLowerCase();
}

function scopeIdentitySearchText(scope: PeerAuthorizedScopeLike): string {
	return [scope.scope_id, scope.label, scope.kind]
		.map((value) => cleanText(value) ?? "")
		.join(" ")
		.toLowerCase();
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasScopeWord(scope: PeerAuthorizedScopeLike, words: string[]): boolean {
	const text = scopeSearchText(scope);
	return words.some((word) => {
		const escaped = escapeRegex(word.toLowerCase());
		return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text);
	});
}

function isPersonalOrOssScope(scope: PeerAuthorizedScopeLike): boolean {
	return hasScopeWord(scope, PERSONAL_SCOPE_WORDS) || hasScopeWord(scope, OSS_SCOPE_WORDS);
}

function isLocalOrLegacyScope(scope: PeerAuthorizedScopeLike): boolean {
	const text = scopeIdentitySearchText(scope);
	return LOCAL_SCOPE_WORDS.some((word) => {
		const escaped = escapeRegex(word.toLowerCase());
		return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(text);
	});
}

function isWorkLikeScope(scope: PeerAuthorizedScopeLike): boolean {
	return (
		!isPersonalOrOssScope(scope) &&
		(!isLocalOrLegacyScope(scope) || hasScopeWord(scope, WORK_LIKE_SCOPE_WORDS))
	);
}

export function derivePeerGrantRoleMismatchView(peer: PeerLike): PeerGrantRoleMismatchView {
	const scopes = Array.isArray(peer.authorized_scopes) ? peer.authorized_scopes : [];
	const hasCoordinatorContext = Boolean(
		cleanText(peer.discovered_via_group_id) || cleanText(peer.discovered_via_coordinator_id),
	);
	if (!hasCoordinatorContext || scopes.length === 0) {
		return { badgeLabel: null, detail: "", isVisible: false, message: "", title: "" };
	}
	const hasPersonalOrOssGrant = scopes.some(isPersonalOrOssScope);
	const hasWorkLikeGrant = scopes.some(isWorkLikeScope);
	if (!hasPersonalOrOssGrant || hasWorkLikeGrant) {
		return { badgeLabel: null, detail: "", isVisible: false, message: "", title: "" };
	}
	return {
		badgeLabel: "Review Space fit",
		detail:
			"Team discovery helps find the device, and advanced project filters only narrow already-authorized Spaces. Neither one grants missing work/client Space access.",
		isVisible: true,
		message:
			"This Team-discovered device has personal or OSS Space access, but no separate work/client-like Space access. If this device is meant for work/client sync, grant that Space explicitly before treating sync as validated.",
		title: "Check this device's Space access",
	};
}

export interface PeerProjectNarrowingView {
	hasAdvancedFilters: boolean;
	statusLabel: string;
	summary: string;
	note: string;
	sourceLabel: string;
	includeLabel: string;
	excludeLabel: string;
}

function hasActiveProjectNarrowing(include: string[], exclude: string[]): boolean {
	const normalizedInclude = include.map((item) => item.trim()).filter(Boolean);
	const includeNarrows = normalizedInclude.length > 0 && !normalizedInclude.includes("*");
	return includeNarrows || exclude.length > 0;
}

export function derivePeerProjectNarrowingView(
	scope: PeerProjectScopeLike | null | undefined,
): PeerProjectNarrowingView {
	const effectiveInclude = cleanList(scope?.effective_include);
	const effectiveExclude = cleanList(scope?.effective_exclude);
	const sourceLabel = scope?.inherits_global ? "Global defaults" : "Device override";
	const includeLabel = `Include filter: ${shortList(effectiveInclude, "all projects")}`;
	const excludeLabel = `Exclude filter: ${shortList(effectiveExclude, "no exclusions")}`;
	const hasAdvancedFilters = hasActiveProjectNarrowing(effectiveInclude, effectiveExclude);
	return {
		hasAdvancedFilters,
		statusLabel: hasAdvancedFilters ? "Advanced filters active" : "No advanced filters",
		sourceLabel,
		includeLabel,
		excludeLabel,
		summary: `${sourceLabel}. ${includeLabel}; ${excludeLabel}.`,
		note: "Advanced filters only narrow data after Space access; they never grant access to another Space.",
	};
}
