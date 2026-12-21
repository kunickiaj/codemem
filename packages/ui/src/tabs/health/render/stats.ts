/* Stats renderer for the Health tab — reads usage totals and database
 * state off the global store, builds the StatItem grid (including
 * project-filtered variants when a project is selected), and writes a
 * meta line describing the database path and size. */

import {
	collapseHome,
	formatBytes,
	formatMultiplier,
	formatPercent,
	formatReductionPercent,
	formatTokenCount,
} from "../../../lib/format";
import type { CachedStatsPayload, CachedUsagePayload } from "../../../lib/state";
import { healthData, healthResourceIsStale, state } from "../../../lib/state";
import { renderIcons, renderStatBlocks, renderText } from "../components";
import type { StatItem } from "../types";
import { selectPackUsage } from "../usage";

function appendRawEventStats(items: StatItem[], pending: number, sessions: number): void {
	if (pending > 0) {
		items.push({
			label: "Raw events pending",
			value: pending,
			tooltip: "Pending raw events waiting to be flushed",
			icon: "activity",
		});
		return;
	}
	if (sessions > 0) {
		items.push({
			label: "Raw sessions",
			value: sessions,
			tooltip: "Sessions with pending raw events",
			icon: "inbox",
		});
	}
}

function packStats(usage: CachedUsagePayload | null, project: string): StatItem[] {
	if (!usage) return [];
	const isFiltered = !!(project && usage.totals_filtered);
	const packUsage = selectPackUsage(usage, isFiltered);
	if (!packUsage) return [];
	const globalPackUsage = isFiltered ? selectPackUsage(usage, false) : null;

	const globalLineRead = globalPackUsage
		? `\nGlobal: ${globalPackUsage.total_tokens_read.toLocaleString()} estimated injected`
		: "";
	const globalLineSaved = globalPackUsage
		? `\nGlobal: ${globalPackUsage.total_tokens_saved.toLocaleString()} estimated saved`
		: "";

	return [
		{
			label: isFiltered ? "Savings (project)" : "Savings",
			value: formatTokenCount(packUsage.total_tokens_saved),
			tooltip: `Estimated tokens saved by reusing compressed memories: ${packUsage.total_tokens_saved.toLocaleString()}${globalLineSaved}`,
			icon: "trending-up",
		},
		{
			label: isFiltered ? "Injected (project)" : "Injected",
			value: formatTokenCount(packUsage.total_tokens_read),
			tooltip: `Estimated tokens injected into context (pack size): ${packUsage.total_tokens_read.toLocaleString()}${globalLineRead}`,
			icon: "book-open",
		},
		{
			label: isFiltered ? "Reduction (project)" : "Reduction",
			value: formatReductionPercent(packUsage.total_tokens_saved, packUsage.total_tokens_read),
			tooltip: `Estimated percent reduction from reuse. Factor: ${formatMultiplier(packUsage.total_tokens_saved, packUsage.total_tokens_read)}.${globalLineRead}${globalLineSaved}`,
			icon: "percent",
		},
	];
}

export function renderStats() {
	const statsGrid = document.getElementById("statsGrid");
	const metaLine = document.getElementById("metaLine");
	if (!statsGrid) return;
	const db = healthData(state.healthStats)?.database;
	const raw = healthData(state.healthRawEvents);
	const project = state.currentProject;
	const items = packStats(healthData(state.healthUsage, project), project);
	if (db)
		items.push(
			{ label: "Active memories", value: db.active_memory_items, icon: "check-circle" },
			{
				label: "Embedding coverage",
				value: formatPercent(db.vector_coverage),
				tooltip: "Share of active memories with embeddings",
				icon: "layers",
			},
			{
				label: "Tag coverage",
				value: formatPercent(db.tags_coverage),
				tooltip: "Share of active memories with tags",
				icon: "tag",
			},
		);
	if (raw) appendRawEventStats(items, raw.pending ?? 0, raw.sessions ?? 0);

	renderStatBlocks(statsGrid, items);

	if (metaLine) renderStatsMeta(metaLine, db, project);
	renderIcons();
}

function renderStatsMeta(
	metaLine: HTMLElement,
	db: CachedStatsPayload["database"] | null | undefined,
	project: string,
): void {
	if (!db) {
		renderText(metaLine, healthResourceMessage(state.healthStats, "Database metrics"));
		return;
	}
	const projectSuffix = project ? ` · project: ${project}` : "";
	const staleSuffix = healthResourceIsStale(state.healthStats) ? " · showing stale data" : "";
	const dbPath = collapseHome(db.path);
	renderText(
		metaLine,
		`DB: ${dbPath} · ${formatBytes(db.size_bytes)}${projectSuffix}${staleSuffix}`,
	);
}

function healthResourceMessage(
	resource: { status: "not_loaded" | "loading" | "available" | "failed" | "stale" },
	label: string,
): string {
	if (resource.status === "loading") return `Loading ${label.toLowerCase()}…`;
	if (resource.status === "failed") return `${label} failed to load`;
	return `${label} not loaded`;
}
