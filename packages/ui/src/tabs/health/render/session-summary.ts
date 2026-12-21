/* Session summary renderer for the Health tab — reads the latest pack
 * from the usage payload and renders a small grid describing its size,
 * savings, and dedupe behavior, plus a scope/packs/last-pack meta line. */

import { formatReductionPercent, formatTimestamp, formatTokenCount } from "../../../lib/format";
import type { CachedSessionPayload, CachedUsagePayload, RecentPack } from "../../../lib/state";
import { healthData, healthResourceIsStale, state } from "../../../lib/state";
import { renderIcons, renderStatBlocks, renderText } from "../components";
import type { StatItem, UsageEvent } from "../types";

export function renderSessionSummary() {
	const sessionGrid = document.getElementById("sessionGrid");
	const sessionMeta = document.getElementById("sessionMeta");
	if (!sessionGrid || !sessionMeta) return;

	const usagePayload = healthData(state.healthUsage, state.currentProject);
	const sessionPayload = healthData(state.healthSession, state.currentProject);
	const { latestPack, packCount, packLine } = summarizePacks(usagePayload);
	const lastPackAt = latestPack?.created_at || "";
	let lastPackLine = lastPackAt ? `Last pack: ${formatTimestamp(lastPackAt)}` : "";
	if (!latestPack && packCount !== null) {
		lastPackLine =
			packCount > 0
				? "Last pack details unavailable"
				: "Size and savings appear after the first pack.";
	}
	const scopeLabel = state.currentProject ? "Project" : "All projects";
	const sessionLine = summarizeStoredItems(sessionPayload, state.healthSession.status === "failed");
	const items = buildSessionItems(latestPack, packCount);
	const staleLine = healthSummaryIsStale(usagePayload, sessionPayload) ? "Showing stale data" : "";
	renderText(
		sessionMeta,
		[scopeLabel, packLine, lastPackLine, sessionLine, staleLine].filter(Boolean).join(" · "),
	);
	renderStatBlocks(sessionGrid, items);
	renderIcons();
}

function summarizePacks(usagePayload: CachedUsagePayload | null): {
	latestPack: RecentPack | null;
	packCount: number | null;
	packLine: string;
} {
	if (!usagePayload) {
		return { latestPack: null, packCount: null, packLine: "Pack totals unavailable" };
	}
	const events: UsageEvent[] = usagePayload.events;
	const packCount = events.find((event) => event.event === "pack")?.count ?? 0;
	const unit = packCount === 1 ? "pack" : "packs";
	return {
		latestPack: usagePayload.recent_packs[0] ?? null,
		packCount,
		packLine: packCount ? `${packCount} ${unit}` : "No packs yet",
	};
}

function summarizeStoredItems(payload: CachedSessionPayload | null, failed: boolean): string {
	if (payload) return `${payload.total.toLocaleString()} stored items`;
	return failed ? "Stored-item totals unavailable" : "";
}

function healthSummaryIsStale(
	usagePayload: CachedUsagePayload | null,
	sessionPayload: CachedSessionPayload | null,
): boolean {
	return (
		(!!usagePayload && healthResourceIsStale(state.healthUsage, state.currentProject)) ||
		(!!sessionPayload && healthResourceIsStale(state.healthSession, state.currentProject))
	);
}

function buildSessionItems(
	latestPack: RecentPack | null | undefined,
	packCount: number | null,
): StatItem[] {
	const totals: StatItem[] =
		packCount === null ? [] : [{ label: "Packs", value: packCount, icon: "archive" }];
	if (!latestPack) return totals;
	const latestPackMeta = latestPack.metadata_json || {};
	const packTokens = latestPack.tokens_read ?? 0;
	const savedTokens = latestPack.tokens_saved ?? 0;
	const dedupedCount = latestPackMeta.exact_duplicates_collapsed ?? 0;
	const reductionPercent = formatReductionPercent(savedTokens, packTokens);
	return [
		{
			label: "Last pack savings",
			value: `${formatTokenCount(savedTokens)} (${reductionPercent})`,
			tooltip: `Estimate: ${savedTokens.toLocaleString()} saved`,
			icon: "trending-up",
		},
		{
			label: "Last pack size",
			value: formatTokenCount(packTokens),
			tooltip: `Estimate: ${packTokens.toLocaleString()} injected`,
			icon: "package",
		},
		{
			label: "Last pack deduped",
			value: dedupedCount.toLocaleString(),
			icon: "copy-check",
		},
		{
			label: "Exact dedupe",
			value: latestPackMeta.exact_dedupe_enabled ? "On" : "Off",
			icon: "shield-check",
		},
		...totals,
	];
}
