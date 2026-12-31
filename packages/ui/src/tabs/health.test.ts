import type { ComponentChildren } from "preact";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateStatus } from "../lib/api";
import * as api from "../lib/api";
import type {
	CachedStatsPayload,
	CachedUsagePayload,
	UsageEventSummary,
	UsageTotals,
} from "../lib/state";
import { beginHealthLoad, completeHealthLoad, healthNotLoaded, state } from "../lib/state";
import type { PeerSyncHealth } from "../lib/sync-health";
import {
	markHealthStatusUnchecked,
	renderHealthOverview,
	renderSessionSummary,
	renderStats,
} from "./health";
import { renderAutomaticRecall, renderUpdateBanner } from "./health/components";
import { cancelHealthUpdateStatus, loadHealthData } from "./health/lifecycle";
import { keptLocalProjects } from "./projects/project-record-state";

vi.mock("../components/primitives/tooltip", () => ({
	Tooltip: ({ children, label }: { children?: ComponentChildren; label?: string }) =>
		h("span", { "data-tooltip": label }, children),
	TooltipProvider: ({ children }: { children?: unknown }) => children,
}));

const availableStatus: UpdateStatus = {
	current_version: "0.40.2",
	channel: "latest",
	latest_version: "0.41.0",
	update_available: true,
	first_seen_at: "2026-08-10T12:00:00.000Z",
	checked_at: "2026-08-10T12:00:00.000Z",
	stale: false,
	install_kind: "npm-global",
	auto_update_eligible: false,
	recommended_action: "npm install -g codemem@0.41.0 @codemem/embeddings@0.41.0",
	newer_stable_version: null,
	newer_stable_action: null,
	error: null,
};

const usageTotals: UsageTotals = {
	tokens_read: 0,
	tokens_written: 0,
	tokens_saved: 0,
	count: 0,
	token_unit: "tokens",
	measured_count: 0,
	estimated_count: 0,
	unavailable_count: 0,
	legacy_text_length_count: 0,
	legacy_unclassified_count: 0,
};

function usageEvent(overrides: Partial<UsageEventSummary>): UsageEventSummary {
	return {
		event: "pack",
		count: 0,
		total_tokens_read: 0,
		total_tokens_written: 0,
		total_tokens_saved: 0,
		token_unit: "tokens",
		measured_count: 0,
		estimated_count: 0,
		unavailable_count: 0,
		legacy_text_length_count: 0,
		legacy_unclassified_count: 0,
		...overrides,
	};
}

function statsPayload(overrides: Partial<CachedStatsPayload> = {}): CachedStatsPayload {
	return {
		automatic_recall: null,
		database: {
			path: "/home/example/.codemem/codemem.db",
			size_bytes: 2_000_000,
			active_memory_items: 0,
			vector_coverage: 0,
			tags_coverage: 0,
		},
		maintenance_jobs: [],
		...overrides,
	};
}

function usagePayload(overrides: Partial<CachedUsagePayload> = {}): CachedUsagePayload {
	return {
		events: [],
		events_global: [],
		events_filtered: null,
		totals: usageTotals,
		totals_global: usageTotals,
		totals_filtered: null,
		recent_packs: [],
		...overrides,
	};
}

function setUpdateStatus(status: UpdateStatus | null): void {
	state.lastUpdateStatus = status;
}

function mockSuccessfulHealthReads(): void {
	vi.spyOn(api, "loadStats").mockResolvedValue(statsPayload());
	vi.spyOn(api, "loadUsage").mockResolvedValue(usagePayload());
	vi.spyOn(api, "loadSession").mockResolvedValue({
		total: 5,
		memories: 2,
		artifacts: 1,
		prompts: 2,
		observations: 2,
	});
	vi.spyOn(api, "loadRawEvents").mockResolvedValue({ pending: 0, sessions: 0 });
}

function renderOverview(): void {
	act(() => renderHealthOverview());
}

function peerHealth(healthState: PeerSyncHealth["state"]): PeerSyncHealth {
	const direction = {
		state: "stale" as const,
		last_attempt_at: null,
		last_success_at: "2020-01-01T00:00:00.000Z",
		operations_24h: null,
		pending_count: null,
		reason_code: null,
	};
	return { state: healthState, send: { ...direction }, receive: { ...direction } };
}

function updateBannerText(): string {
	return document.getElementById("healthUpdateBanner")?.textContent ?? "";
}

function expectStaleHealthMeta(): void {
	const healthMeta = document.getElementById("healthMeta");
	expect(healthMeta?.textContent).toContain("Stale data");
	const staleBadge = document.querySelector("#healthStatus .badge");
	expect(staleBadge?.textContent).toBe("Stale data");
}

beforeEach(() => {
	// Arrange shared Health DOM and otherwise healthy state.
	document.body.innerHTML = `
		<div id="healthUpdateBanner"></div>
		<div id="healthGrid"></div>
		<div id="automaticRecallStats"></div>
		<div id="healthStatus"><div id="healthMeta" role="status" aria-live="polite" aria-atomic="true"></div></div>
		<div id="healthActions"></div>
		<div id="healthDot"></div>
		<div id="statsGrid"></div>
		<div id="metaLine"></div>
		<div id="sessionGrid"></div>
		<div id="sessionMeta"></div>
	`;
	state.healthStats = completeHealthLoad(statsPayload());
	state.healthUsage = completeHealthLoad(usagePayload());
	state.healthSession = completeHealthLoad({
		total: 0,
		memories: 0,
		artifacts: 0,
		prompts: 0,
		observations: 0,
	});
	state.healthRawEvents = completeHealthLoad({ pending: 0, sessions: 0 });
	state.currentProject = "";
	state.lastSyncStatus = { enabled: false, daemon_state: "disabled" };
	state.lastSyncPeers = [];
	state.lastSyncAttempts = [];
});

it("marks the global Health indicator as unchecked when details are not loading", () => {
	const metaLine = document.getElementById("metaLine");
	state.healthStats = completeHealthLoad(
		statsPayload({
			database: {
				...statsPayload().database,
				path: "/home/example/.codemem/codemem.db",
				size_bytes: 2_000_000,
			},
		}),
	);
	renderStats();
	expect(metaLine?.textContent).toContain("codemem.db");
	markHealthStatusUnchecked();

	expect(document.getElementById("healthDot")?.className).toBe("health-dot status-unknown");
	expect(document.getElementById("healthDot")?.title).toBe("Open Health to check status");
	expect(metaLine?.textContent).toBe("");

	renderStats();
	expect(metaLine?.textContent).toContain("codemem.db");
});

it("animates loading while a stable announcer reports loading and completion", () => {
	state.healthStats = { status: "loading", previous: null, previousStatus: null };

	renderOverview();
	const announcer = document.getElementById("healthMeta");
	expect(announcer?.textContent).toBe("Loading · Loading health data…");
	expect(announcer?.getAttribute("role")).toBe("status");
	expect(announcer?.getAttribute("aria-live")).toBe("polite");
	expect(announcer?.getAttribute("aria-atomic")).toBe("true");
	expect(document.querySelector("#healthGrid [role='status']")).toBeNull();
	expect(document.querySelector("#healthStatus .presence-pip--syncing")).not.toBeNull();

	state.healthStats = completeHealthLoad(statsPayload());
	renderOverview();

	expect(document.getElementById("healthMeta")).toBe(announcer);
	expect(announcer?.textContent).toBe("Healthy · 0 issues");
	expect(document.querySelector("#healthGrid [role='status']")).toBeNull();
});

it("renders the four compact health tiles in contract order", () => {
	renderOverview();

	const tiles = [...document.querySelectorAll("#healthGrid .health-tile")];
	expect(tiles.map((tile) => tile.querySelector(".health-tile-label")?.textContent)).toEqual([
		"Pipeline",
		"Sync",
		"Retrieval",
		"Data freshness",
	]);
	expect(tiles.map((tile) => tile.querySelector(".health-tile-value")?.textContent)).toEqual([
		"Reliability unknown",
		"Off",
		"No packs yet",
		"No packs yet",
	]);
	expect(
		tiles.every(
			(tile) =>
				(tile
					.querySelector<HTMLElement>(".presence-pip")
					?.style.getPropertyValue("--presence-pip-size") ?? "") === "6px",
		),
	).toBe(true);
	expect(
		document
			.querySelector<HTMLElement>("#healthStatus .presence-pip")
			?.style.getPropertyValue("--presence-pip-size"),
	).toBe("8px");
	expect(document.querySelector("#healthGrid .stat")).toBeNull();
});

it.each([
	["exchange_succeeded", "OK", "online", 0, 0, 0],
	["needs_attention", "Needs attention", "attention", 1, 0, 0],
	["not_verified", "Not verified", "unknown", 0, 1, 0],
	["stale", "Stale", "degraded", 0, 0, 1],
] as const)(
	"renders aggregate %s without letting one peer's success override it",
	(healthState, label, tone, attention, unverified, stale) => {
		// Arrange
		state.lastSyncPeers = [
			{ peer_device_id: "good-peer", status: { sync_status: "ok", peer_state: "online" } },
			{ peer_device_id: "other-peer" },
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "ok",
			sync_health: {
				state: healthState,
				peer_count: 2,
				attention_count: attention,
				unverified_count: unverified,
				stale_count: stale,
			},
		};
		// Act
		renderOverview();
		// Assert
		const sync = document.querySelectorAll("#healthGrid .health-tile")[1];
		expect(sync?.querySelector(".health-tile-value")?.textContent).toBe(label);
		expect(sync?.querySelector(`.presence-pip--${tone}`)).not.toBeNull();
		expect(sync?.getAttribute("title")).toContain(
			`2 paired devices · ${attention} need attention · ${unverified} not verified · ${stale} stale`,
		);
	},
);

it.each([0, 0.5])("counts tag coverage %s with active memories as an issue", (coverage) => {
	const stats = statsPayload();
	stats.database.active_memory_items = 10;
	stats.database.tags_coverage = coverage;
	state.healthStats = completeHealthLoad(stats);
	renderHealthOverview();
	expect(document.getElementById("healthMeta")?.textContent).toContain("1 issue");
	expect(document.getElementById("healthMeta")?.textContent).toContain("low tag coverage");
	expect(document.getElementById("healthActions")?.textContent).toContain(
		"maintenance backfill tags --dry-run",
	);
});

it("does not recommend tag backfill for an empty database", () => {
	state.healthStats = completeHealthLoad(statsPayload());
	renderHealthOverview();
	expect(document.getElementById("healthMeta")?.textContent).toContain("0 issues");
	expect(document.getElementById("healthMeta")?.textContent).not.toContain("low tag coverage");
	expect(document.getElementById("healthActions")?.textContent).not.toContain("backfill-tags");
});

it("does not claim no packs when aggregate usage has no recent timestamp", () => {
	state.healthUsage = completeHealthLoad(
		usagePayload({
			events_global: [usageEvent({ event: "pack", total_tokens_read: 10 })],
			recent_packs: [],
		}),
	);
	renderHealthOverview();
	const freshness = [...document.querySelectorAll("#healthGrid .health-tile")].find(
		(node) => node.querySelector(".health-tile-label")?.textContent === "Data freshness",
	);
	expect(freshness?.textContent).toContain("Unknown");
});

it("marks pending pipeline work and the current sync problem as degraded", () => {
	state.healthRawEvents = completeHealthLoad({ pending: 3, sessions: 1 });
	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = { enabled: true, daemon_state: "stopped" };

	renderOverview();

	const values = [...document.querySelectorAll("#healthGrid .health-tile-value")];
	expect(values[0]?.textContent).toBe("3 pending · Reliability unknown");
	expect(values[0]?.querySelector(".presence-pip--degraded")).not.toBeNull();
	expect(values[1]?.textContent).toBe("Not verified");
	expect(values[1]?.querySelector(".presence-pip--unknown")).not.toBeNull();
});

it("marks pipeline reliability failures when the queue is clear", () => {
	state.healthStats = completeHealthLoad(
		statsPayload({
			reliability: {
				counts: { errored_batches: 0 },
				rates: { flush_success_rate: 0.8, dropped_event_rate: 0.03 },
			},
		}),
	);
	state.healthRawEvents = completeHealthLoad({ pending: 0, sessions: 0 });

	renderOverview();

	const pipeline = document.querySelectorAll("#healthGrid .health-tile-value")[0];
	expect(pipeline?.textContent).toBe("Events dropped");
	expect(pipeline?.querySelector(".presence-pip--attention")).not.toBeNull();
});

it.each([0, 1])("keeps missing pipeline reliability unknown with %i pending", (pending) => {
	state.healthStats = completeHealthLoad(statsPayload({ reliability: undefined }));
	state.healthRawEvents = completeHealthLoad({ pending, sessions: 0 });

	renderOverview();

	const pipeline = document.querySelectorAll("#healthGrid .health-tile-value")[0];
	expect(pipeline?.textContent).toBe(
		pending ? "1 pending · Reliability unknown" : "Reliability unknown",
	);
	expect(
		pipeline?.querySelector(pending ? ".presence-pip--degraded" : ".presence-pip--unknown"),
	).not.toBeNull();
});

it("keeps reliability severity visible when events are also pending", () => {
	state.healthStats = completeHealthLoad(
		statsPayload({
			reliability: {
				counts: { errored_batches: 0 },
				rates: { flush_success_rate: 0.8, dropped_event_rate: 0.03 },
			},
		}),
	);
	state.healthRawEvents = completeHealthLoad({ pending: 1_000, sessions: 1 });

	renderOverview();

	const pipeline = document.querySelectorAll("#healthGrid .health-tile-value")[0];
	expect(pipeline?.textContent).toBe("1,000 pending · Events dropped");
	expect(pipeline?.querySelector(".presence-pip--attention")).not.toBeNull();
});

it("counts failed maintenance in the headline", () => {
	state.healthStats = completeHealthLoad(
		statsPayload({
			maintenance_jobs: [
				{
					error: "Retry the maintenance job.",
					kind: "vector-backfill",
					message: "Search index build failed",
					progress: { current: 2, total: 10, unit: "items" },
					status: "failed",
					title: "Build search index",
				},
			],
		}),
	);

	renderOverview();

	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"1 issue · maintenance job failed",
	);
});

it("keeps replication unverified despite a recent daemon success", () => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = {
		daemon_state: "degraded",
		enabled: true,
		last_sync_at: new Date().toISOString(),
	};

	renderOverview();

	const sync = document.querySelectorAll("#healthGrid .health-tile-value")[1];
	expect(sync?.textContent).toBe("Not verified");
	expect(sync?.querySelector(".presence-pip--unknown")).not.toBeNull();
	expect(document.getElementById("healthMeta")?.textContent).toContain("0 issues");
});

it.each(["starting", "stopping"] as const)(
	"does not treat %s as replication evidence",
	(daemonState) => {
		state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
		state.lastSyncStatus = { daemon_state: daemonState, enabled: true };

		renderOverview();

		const sync = document.querySelectorAll("#healthGrid .health-tile-value")[1];
		expect(sync?.textContent).toBe("Not verified");
		expect(sync?.querySelector(".presence-pip--unknown")).not.toBeNull();
	},
);

it("describes issue drivers below the degraded status threshold", () => {
	state.healthRawEvents = completeHealthLoad({ pending: 200, sessions: 1 });

	renderOverview();

	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"1 issue · growing raw-event backlog",
	);
});

it("does not report unknown, unconfigured, or stale sync as online", () => {
	state.lastSyncStatus = { enabled: true };
	renderOverview();
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);

	state.lastSyncStatus = { enabled: true, daemon_state: "ok" };
	renderOverview();
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);

	state.lastSyncStatus = { enabled: true, daemon_state: "stopped" };
	renderOverview();
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);

	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "ok",
		last_sync_at: "2020-01-01T00:00:00.000Z",
	};
	renderOverview();
	const staleSync = document.querySelectorAll("#healthGrid .health-tile-value")[1];
	expect(staleSync?.textContent).toBe("Not verified");
	expect(staleSync?.querySelector(".presence-pip--unknown")).not.toBeNull();
});

it("treats an explicit stale daemon state as degraded even after a recent sync", () => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "stale",
		last_sync_at: new Date().toISOString(),
	};

	renderOverview();

	const sync = document.querySelectorAll("#healthGrid .health-tile-value")[1];
	expect(sync?.textContent).toBe("Not verified");
	expect(sync?.querySelector(".presence-pip--unknown")).not.toBeNull();
	expect(document.getElementById("healthMeta")?.textContent).toContain("sync daemon stale");
});

it("counts rebootstrapping as a health issue", () => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = { enabled: true, daemon_state: "rebootstrapping" };

	renderOverview();

	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"1 issue · sync daemon rebootstrapping",
	);
});

it("counts detected health risks instead of remediation rows", () => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a" }];
	state.lastSyncStatus = { enabled: true, daemon_state: "needs_attention" };

	renderOverview();

	expect(document.getElementById("healthMeta")?.textContent).toMatch(
		/^Degraded · 1 issue · sync needs manual attention/,
	);
});

it("explains a local sync error without recommending a restart or blind retry", () => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a", name: "Work laptop" }];
	state.lastSyncStatus = { enabled: true, daemon_state: "error" };
	renderOverview();
	expect(document.getElementById("healthMeta")?.textContent).toContain("background sync failed");
	const actions = document.getElementById("healthActions")?.textContent ?? "";
	expect(actions).toContain("unresolved error");
	expect(actions).toContain("codemem sync doctor");
	expect(actions).not.toContain("restart");
	expect(actions).not.toContain("Sync now");
});

it("shows a safe coordinator timeout reason when the daemon reports it", () => {
	state.lastSyncPeers = [
		{
			peer_device_id: "peer-a",
			name: "Work laptop",
			has_error: true,
			status: { peer_state: "degraded" },
		},
	];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "error",
		daemon_issue_code: "coordinator_timeout",
	};
	renderOverview();
	expect(document.getElementById("healthActions")?.textContent).toContain(
		"Coordinator sync requests timed out",
	);
	expect(document.getElementById("healthActions")?.textContent).not.toContain("restart");
	expect(document.getElementById("healthActions")?.textContent).not.toContain("Work laptop");
});

it("shows a coordinator sync failure even when no peers are configured", () => {
	state.lastSyncPeers = [];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "error",
		daemon_issue_code: "coordinator_timeout",
	};
	renderOverview();
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);
	expect(document.getElementById("healthActions")?.textContent).toContain(
		"Coordinator sync requests timed out",
	);
	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"coordinator sync requests timed out",
	);
});

it("names affected devices from safe status and recent failed attempts", () => {
	state.lastSyncPeers = [
		{ peer_device_id: "peer-a", name: "Work laptop", status: { peer_state: "online" } },
		{ peer_device_id: "peer-b", name: "Home desktop", status: { peer_state: "degraded" } },
	];
	state.lastSyncAttempts = [
		{ peer_device_id: "peer-a", status: "error", finished_at: new Date().toISOString() },
	];
	state.lastSyncStatus = { enabled: true, daemon_state: "degraded" };
	renderOverview();
	const actions = document.getElementById("healthActions")?.textContent ?? "";
	expect(actions).toContain("Home desktop");
	expect(actions).toContain("Work laptop");
	expect(actions).not.toContain("peer-a");
	expect(actions).not.toContain("restart");
});

it("does not hide a failed device just because another device synced recently", () => {
	state.lastSyncPeers = [
		{ peer_device_id: "peer-a", name: "Work laptop", status: { peer_state: "online" } },
		{ peer_device_id: "peer-b", name: "Home desktop", status: { peer_state: "online" } },
	];
	state.lastSyncAttempts = [
		{ peer_device_id: "peer-b", status: "error", finished_at: new Date().toISOString() },
		{ peer_device_id: "peer-a", status: "ok", finished_at: new Date().toISOString() },
	];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "degraded",
		last_sync_at: new Date().toISOString(),
	};
	renderOverview();
	expect(document.getElementById("healthActions")?.textContent).toContain("Home desktop");
	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"sync with paired devices failed",
	);
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);
});

it("shows a failed device when the daemon reports ok after a different peer succeeds", () => {
	state.lastSyncPeers = [
		{ peer_device_id: "peer-a", name: "Work laptop", status: { peer_state: "online" } },
		{ peer_device_id: "peer-b", name: "Home desktop", status: { peer_state: "online" } },
	];
	state.lastSyncAttempts = [
		{ peer_device_id: "peer-b", status: "ok", finished_at: new Date().toISOString() },
		{ peer_device_id: "peer-a", status: "error", finished_at: new Date().toISOString() },
	];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "ok",
		last_sync_at: new Date().toISOString(),
	};
	renderOverview();
	expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
		"Not verified",
	);
	expect(document.getElementById("healthMeta")?.textContent).toContain(
		"sync with paired devices failed",
	);
	expect(document.getElementById("healthActions")?.textContent).toContain("Work laptop");
});

it("does not treat a future-dated failed attempt as recent after the clock moves", () => {
	state.lastSyncPeers = [
		{ peer_device_id: "peer-a", name: "Work laptop", status: { peer_state: "online" } },
	];
	state.lastSyncAttempts = [
		{
			peer_device_id: "peer-a",
			status: "error",
			finished_at: new Date(Date.now() + 60_000).toISOString(),
		},
	];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "ok",
		last_sync_at: new Date().toISOString(),
	};
	renderOverview();
	expect(document.getElementById("healthActions")?.textContent).not.toContain("Work laptop");
	expect(document.getElementById("healthMeta")?.textContent).toContain("0 issues");
});

it("names a failed peer when its attempt fell outside the five-row activity preview", () => {
	state.lastSyncPeers = [
		{
			peer_device_id: "peer-a",
			name: "Work laptop",
			status: { peer_state: "online", recent_failed_attempt: true },
		},
	];
	state.lastSyncAttempts = [
		{ peer_device_id: "peer-b", status: "ok", finished_at: new Date().toISOString() },
	];
	state.lastSyncStatus = {
		enabled: true,
		daemon_state: "degraded",
		last_sync_at: new Date().toISOString(),
	};
	renderOverview();
	expect(document.getElementById("healthActions")?.textContent).toContain("Work laptop");
});

it.each([
	[false, "offline"],
	[true, "offline"],
	[false, "stale"],
	[true, "stale"],
	[false, "unknown"],
	[true, "unknown"],
] as const)(
	"keeps unavailable peers neutral with directional health %s and presence %s",
	(hasHealth, peerState) => {
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				name: "Work laptop",
				has_error: true,
				sync_health: hasHealth ? peerHealth("stale") : undefined,
				status: { peer_state: peerState, recent_failed_attempt: true },
			},
		];
		state.lastSyncAttempts = [
			{ peer_device_id: "peer-a", status: "error", finished_at: new Date().toISOString() },
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "offline-peers",
			last_sync_at: "2020-01-01T00:00:00.000Z",
			sync_health: {
				state: "stale",
				peer_count: 1,
				attention_count: 0,
				unverified_count: 0,
				stale_count: 1,
			},
		};
		renderOverview();
		expect(document.getElementById("healthMeta")?.textContent).toBe("Healthy · 0 issues");
		expect(document.getElementById("healthActions")?.textContent).toBe("");
		const sync = document.querySelectorAll("#healthGrid .health-tile")[1];
		expect(sync?.querySelector(".health-tile-value")?.textContent).toBe("Waiting for devices");
		expect(sync?.querySelector(".presence-pip--unknown")).not.toBeNull();
		expect(sync?.getAttribute("title")).toContain("1 stale");
		expect(state.lastSyncStatus.last_sync_at).toBe("2020-01-01T00:00:00.000Z");
		expect(state.lastSyncPeers[0]?.sync_health?.send.last_success_at).toBe(
			hasHealth ? "2020-01-01T00:00:00.000Z" : undefined,
		);
	},
);

it.each([
	["ok", "offline"],
	["degraded", "offline"],
	["ok", "stale"],
	["degraded", "stale"],
] as const)(
	"keeps mixed peers neutral despite daemon %s and unavailable presence %s",
	(daemonState, peerState) => {
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				status: { peer_state: "online" },
				sync_health: peerHealth("exchange_succeeded"),
			},
			{
				peer_device_id: "peer-b",
				has_error: true,
				status: { peer_state: peerState, recent_failed_attempt: true },
				sync_health: peerHealth("stale"),
			},
		];
		state.lastSyncAttempts = [
			{ peer_device_id: "peer-b", status: "error", finished_at: new Date().toISOString() },
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: daemonState,
			last_sync_at: "2020-01-01T00:00:00.000Z",
			sync_health: {
				state: "stale",
				peer_count: 2,
				attention_count: 0,
				unverified_count: 0,
				stale_count: 1,
			},
		};

		renderOverview();

		expect(document.getElementById("healthMeta")?.textContent).toBe("Healthy · 0 issues");
		expect(document.getElementById("healthActions")?.textContent).toBe("");
		expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
			"Waiting for devices",
		);
	},
);

it.each(["stale", "not_verified", "exchange_succeeded"] as const)(
	"ignores online raw failures when directional health is %s",
	(healthState) => {
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				has_error: true,
				status: { peer_state: "degraded", recent_failed_attempt: true },
				sync_health: peerHealth(healthState),
			},
		];
		state.lastSyncAttempts = [
			{ peer_device_id: "peer-a", status: "error", finished_at: new Date().toISOString() },
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "degraded",
			last_sync_at: "2020-01-01T00:00:00.000Z",
		};

		renderOverview();

		expect(document.getElementById("healthMeta")?.textContent).toContain("0 issues");
		expect(document.getElementById("healthActions")?.textContent).toBe("");
	},
);

it.each(["online", undefined])(
	"treats offline-peers as informational despite raw presence %s",
	(peerState) => {
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				status: { peer_state: peerState },
				sync_health: peerHealth("stale"),
			},
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "offline-peers",
			last_sync_at: "2020-01-01T00:00:00.000Z",
			sync_health: {
				state: "stale",
				peer_count: 1,
				attention_count: 0,
				unverified_count: 0,
				stale_count: 1,
			},
		};

		renderOverview();

		expect(document.getElementById("healthMeta")?.textContent).toBe("Healthy · 0 issues");
		expect(document.getElementById("healthActions")?.textContent).toBe("");
		expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
			"Waiting for devices",
		);
	},
);

it.each(["offline", "stale", "unknown"])(
	"keeps actionable directional errors visible with presence %s",
	(peerState) => {
		const health = peerHealth("needs_attention");
		health.send.state = "needs_attention";
		health.send.reason_code = "transfer_failed";
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				name: "Work laptop",
				status: { peer_state: peerState },
				sync_health: health,
			},
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: "offline-peers",
			sync_health: {
				state: "needs_attention",
				peer_count: 1,
				attention_count: 1,
				unverified_count: 0,
				stale_count: 0,
			},
		};

		renderOverview();

		expect(document.getElementById("healthMeta")?.textContent).toContain(
			"device sync needs attention",
		);
		expect(document.getElementById("healthActions")?.textContent).toContain("Work laptop");
		expect(document.getElementById("healthActions")?.textContent).toContain("codemem sync doctor");
		expect(document.querySelectorAll("#healthGrid .health-tile-value")[1]?.textContent).toBe(
			"Needs attention",
		);
	},
);

it.each(["error", "ok"] as const)(
	"preserves coordinator errors with offline peers and daemon %s",
	(daemonState) => {
		state.lastSyncPeers = [
			{
				peer_device_id: "peer-a",
				status: { peer_state: "offline" },
				sync_health: peerHealth("stale"),
			},
		];
		state.lastSyncStatus = {
			enabled: true,
			daemon_state: daemonState,
			daemon_issue_code: "coordinator_timeout",
			last_sync_at: "2020-01-01T00:00:00.000Z",
		};

		renderOverview();

		expect(document.getElementById("healthMeta")?.textContent).toContain(
			"coordinator sync requests timed out",
		);
		expect(document.getElementById("healthActions")?.textContent).toContain(
			"Coordinator sync requests timed out",
		);
		expect(document.getElementById("healthActions")?.textContent).toContain("codemem sync doctor");
	},
);

it.each([
	["stopped", "sync daemon stopped", "codemem serve start"],
	["needs_attention", "sync needs manual attention", "codemem sync doctor"],
	["stale", "sync daemon stale", "codemem sync doctor"],
	["error", "background sync failed", "codemem sync doctor"],
] as const)("preserves daemon %s with only offline peers", (daemonState, driver, command) => {
	state.lastSyncPeers = [{ peer_device_id: "peer-a", status: { peer_state: "offline" } }];
	state.lastSyncStatus = { enabled: true, daemon_state: daemonState };

	renderOverview();

	expect(document.getElementById("healthMeta")?.textContent).toContain(driver);
	expect(document.getElementById("healthActions")?.textContent).toContain(command);
});

it("does not rewrite an unchanged Health announcement", () => {
	const announcer = document.getElementById("healthMeta");

	renderOverview();
	const announcement = announcer?.firstChild;
	renderOverview();

	expect(announcer?.firstChild).toBe(announcement);
});

it("does not animate a failed Health state", () => {
	state.healthStats = { status: "failed", error: "stats unavailable" };
	state.healthRawEvents = { status: "loading", previous: null, previousStatus: null };

	renderOverview();

	expect(document.querySelector("#healthGrid .health-loading-icon")).toBeNull();
	expect(document.querySelector("#healthGrid [role='status']")).toBeNull();
	expect(document.querySelector("#healthStatus .health-status-word")?.textContent).toBe(
		"Unavailable",
	);
});

it("replaces loading presence when the initial Health load fails", () => {
	state.healthStats = { status: "loading", previous: null, previousStatus: null };
	renderOverview();
	expect(document.querySelector("#healthStatus .presence-pip--syncing")).not.toBeNull();

	state.healthStats = { status: "failed", error: "stats unavailable" };
	renderOverview();

	expect(document.querySelector("#healthStatus .presence-pip--syncing")).toBeNull();
	expect(document.querySelector("#healthStatus .presence-pip--unknown")).not.toBeNull();
});

it("does not animate a not-loaded Health state", () => {
	state.healthStats = healthNotLoaded();

	renderOverview();

	expect(document.querySelector("#healthGrid .health-loading-icon")).toBeNull();
	expect(document.querySelector("#healthGrid [role='status']")).toBeNull();
	expect(document.querySelector("#healthStatus .health-status-word")?.textContent).toBe(
		"Not loaded",
	);
});

it("keeps stale warnings visible while retrying a stale resource", () => {
	state.healthStats = beginHealthLoad({
		status: "stale",
		snapshot: { data: statsPayload(), loadedAt: 123, scopeKey: "" },
		error: "stats timeout",
	});
	state.healthSession = beginHealthLoad({
		status: "stale",
		snapshot: {
			data: { total: 1, memories: 1, artifacts: 0, prompts: 0, observations: 0 },
			loadedAt: 123,
			scopeKey: "",
		},
		error: "session timeout",
	});

	renderStats();
	renderOverview();
	renderSessionSummary();

	expectStaleHealthMeta();
	expect(document.getElementById("metaLine")?.textContent).toContain("showing stale data");
	expect(document.getElementById("sessionMeta")?.textContent).toContain("Showing stale data");
});

it("keeps last known critical risks visible when their snapshots are stale", () => {
	state.healthStats = {
		status: "stale",
		snapshot: {
			data: statsPayload({
				reliability: {
					counts: { errored_batches: 5 },
					rates: { flush_success_rate: 0.5, dropped_event_rate: 0.1 },
				},
			}),
			loadedAt: 123,
			scopeKey: "",
		},
		error: "stats timeout",
	};
	state.healthRawEvents = {
		status: "stale",
		snapshot: { data: { pending: 1_000, sessions: 1 }, loadedAt: 123, scopeKey: "" },
		error: "raw events timeout",
	};

	renderOverview();

	expect(document.getElementById("healthDot")?.title).toBe("Attention");
	expect(document.getElementById("healthMeta")?.textContent).toMatch(
		/^Attention · 4 issues · high raw-event backlog/,
	);
});

describe("Usage metric provenance", () => {
	it("renders pack estimates instead of mixed observer and pack totals", () => {
		state.healthUsage = completeHealthLoad(
			usagePayload({
				totals_global: { ...usageTotals, tokens_read: 1_010, tokens_saved: 40 },
				events_global: [
					usageEvent({ event: "observer_call", total_tokens_read: 1_000, measured_count: 1 }),
					usageEvent({
						event: "pack",
						total_tokens_read: 10,
						total_tokens_saved: 40,
						estimated_count: 1,
					}),
				],
			}),
		);

		renderStats();
		renderHealthOverview();

		const stats = [...document.querySelectorAll("#statsGrid .stat")];
		const injected = stats.find((node) => node.querySelector(".label")?.textContent === "Injected");
		expect(injected?.querySelector(".value")?.textContent).toBe("10 tokens");
		expect(injected?.parentElement?.getAttribute("data-tooltip")).toContain(
			"Estimated tokens injected",
		);
		const retrieval = [...document.querySelectorAll("#healthGrid .health-tile")].find(
			(node) => node.querySelector(".health-tile-label")?.textContent === "Retrieval",
		);
		expect(retrieval?.textContent).toContain("80%");
		expect(retrieval?.getAttribute("title")).toContain("memory reuse");
	});

	it("renders unknown retrieval health when pack reduction is unavailable", () => {
		state.healthUsage = completeHealthLoad(
			usagePayload({
				events_global: [usageEvent({ event: "pack", total_tokens_read: 0, total_tokens_saved: 0 })],
			}),
		);

		renderHealthOverview();

		const retrieval = [...document.querySelectorAll("#healthGrid .health-tile")].find(
			(node) => node.querySelector(".health-tile-label")?.textContent === "Retrieval",
		);
		expect(retrieval?.textContent).toContain("Unknown");
		expect(retrieval?.querySelector(".presence-pip--unknown")).not.toBeNull();
	});

	it("renders unknown freshness for an invalid pack timestamp", () => {
		state.healthUsage = completeHealthLoad(
			usagePayload({
				events_global: [usageEvent({ event: "pack", total_tokens_read: 10 })],
				recent_packs: [
					{ created_at: "not-a-date", metadata_json: null, tokens_read: 10, tokens_saved: 5 },
				],
			}),
		);

		renderHealthOverview();

		const freshness = [...document.querySelectorAll("#healthGrid .health-tile")].find(
			(node) => node.querySelector(".health-tile-label")?.textContent === "Data freshness",
		);
		expect(freshness?.textContent).toContain("Unknown");
		expect(freshness?.querySelector(".presence-pip--unknown")).not.toBeNull();
	});

	it("keeps global pack values distinct in project tooltips", () => {
		state.currentProject = "codemem";
		state.healthUsage = completeHealthLoad(
			usagePayload({
				totals_filtered: { ...usageTotals, tokens_read: 10, tokens_saved: 40 },
				events: [usageEvent({ total_tokens_read: 10, total_tokens_saved: 40 })],
				events_filtered: [usageEvent({ total_tokens_read: 10, total_tokens_saved: 40 })],
				events_global: [usageEvent({ total_tokens_read: 100, total_tokens_saved: 400 })],
			}),
			Date.now(),
			"codemem",
		);

		renderStats();

		const injected = [...document.querySelectorAll("#statsGrid .stat")].find(
			(node) => node.querySelector(".label")?.textContent === "Injected (project)",
		);
		expect(injected?.parentElement?.getAttribute("data-tooltip")).toContain(
			"Global: 100 estimated injected",
		);
	});
});

describe("Progressive Health loads", () => {
	it("renders local results before release discovery and other reads settle", async () => {
		state.activeTab = "health";
		setUpdateStatus(null);
		state.healthStats = healthNotLoaded();
		state.healthUsage = healthNotLoaded();
		state.healthSession = healthNotLoaded();
		state.healthRawEvents = healthNotLoaded();
		let resolveUsage: ((payload: CachedUsagePayload) => void) | undefined;
		let resolveUpdate: ((status: UpdateStatus) => void) | undefined;
		mockSuccessfulHealthReads();
		vi.spyOn(api, "loadUpdateStatus").mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveUpdate = resolve;
				}),
		);
		vi.mocked(api.loadUsage).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveUsage = resolve;
				}),
		);

		const loading = loadHealthData();
		await vi.waitFor(() => expect(state.healthStats.status).toBe("available"));
		expect(state.healthUsage.status).toBe("loading");
		expect(document.getElementById("statsGrid")?.textContent).toContain("0");
		expect(state.lastUpdateStatus).toBeNull();
		resolveUsage?.(usagePayload());
		await loading;
		expect(state.lastUpdateStatus).toBeNull();
		resolveUpdate?.(availableStatus);
		await vi.waitFor(() => expect(state.lastUpdateStatus).toEqual(availableStatus));
		expect(updateBannerText()).toContain("0.41.0");
	});

	it("keeps a single pending release lookup across multiple completed Health polls", async () => {
		state.activeTab = "health";
		setUpdateStatus(null);
		mockSuccessfulHealthReads();
		let resolveUpdate: ((status: UpdateStatus) => void) | undefined;
		const lookup = vi.spyOn(api, "loadUpdateStatus").mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveUpdate = resolve;
				}),
		);

		await loadHealthData();
		await loadHealthData();
		await loadHealthData();
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(state.lastUpdateStatus).toBeNull();
		resolveUpdate?.(availableStatus);
		await vi.waitFor(() => expect(state.lastUpdateStatus).toEqual(availableStatus));
		expect(updateBannerText()).toContain("0.41.0");
	});

	it("keeps a late update notice from an older or aborted load out of the current view", async () => {
		state.activeTab = "health";
		setUpdateStatus(null);
		mockSuccessfulHealthReads();
		const resolveUpdates: Array<(status: UpdateStatus) => void> = [];
		vi.spyOn(api, "loadUpdateStatus").mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveUpdates.push(resolve);
				}),
		);
		const first = new AbortController();
		await loadHealthData({ signal: first.signal });
		first.abort();
		const second = loadHealthData();
		await second;
		resolveUpdates[0]?.(availableStatus);
		await Promise.resolve();
		expect(state.lastUpdateStatus).toBeNull();
		resolveUpdates[1]?.(availableStatus);
		await vi.waitFor(() => expect(state.lastUpdateStatus).toEqual(availableStatus));
	});
});

describe("Health load cancellation and retry", () => {
	it("shows release discovery errors without blocking Health data", async () => {
		state.activeTab = "health";
		setUpdateStatus(null);
		mockSuccessfulHealthReads();
		vi.spyOn(api, "loadUpdateStatus").mockRejectedValueOnce(new Error("registry timeout"));

		await loadHealthData();

		expect(state.healthStats.status).toBe("available");
		expect(state.lastUpdateStatus).toMatchObject({ unavailable: true, error: "registry timeout" });
		vi.mocked(api.loadUpdateStatus).mockResolvedValueOnce(availableStatus);
		await loadHealthData();
		await vi.waitFor(() => expect(state.lastUpdateStatus).toEqual(availableStatus));
	});

	it("ignores a late release result after navigation cancels the lookup", async () => {
		state.activeTab = "health";
		setUpdateStatus(null);
		mockSuccessfulHealthReads();
		let resolveUpdate: ((status: UpdateStatus) => void) | undefined;
		vi.spyOn(api, "loadUpdateStatus").mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveUpdate = resolve;
				}),
		);
		await loadHealthData();
		cancelHealthUpdateStatus();
		state.activeTab = "feed";
		resolveUpdate?.(availableStatus);
		await Promise.resolve();
		expect(state.lastUpdateStatus).toBeNull();
	});

	it("ignores local results from an older refresh even without an abort", async () => {
		mockSuccessfulHealthReads();
		let resolveOldStats: ((payload: CachedStatsPayload) => void) | undefined;
		vi.mocked(api.loadStats).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveOldStats = resolve;
				}),
		);
		const oldLoad = loadHealthData();
		await loadHealthData();
		resolveOldStats?.(
			statsPayload({ database: { ...statsPayload().database, active_memory_items: 99 } }),
		);
		await oldLoad;
		expect(state.healthStats.status).toBe("available");
		expect(document.getElementById("statsGrid")?.textContent).not.toContain("99");
	});
});

describe("Health resource load outcomes", () => {
	it("keeps successful resources when one Health request fails", async () => {
		state.healthStats = healthNotLoaded();
		state.healthUsage = healthNotLoaded();
		state.healthSession = healthNotLoaded();
		state.healthRawEvents = healthNotLoaded();
		mockSuccessfulHealthReads();
		vi.mocked(api.loadUsage).mockRejectedValueOnce(new Error("usage unavailable"));

		await loadHealthData();

		expect(state.healthStats.status).toBe("available");
		expect(state.healthUsage).toEqual({ status: "failed", error: "usage unavailable" });
		expect(state.healthSession).toMatchObject({
			status: "available",
			snapshot: { data: { total: 5 } },
		});
		expect(state.healthRawEvents.status).toBe("available");
		expect(document.getElementById("healthStatus")?.textContent).toContain("Unavailable");
		expect(document.getElementById("healthStatus")?.textContent).not.toContain("Healthy");
		expect(document.querySelectorAll("#sessionGrid .stat")).toHaveLength(0);
		expect(document.getElementById("statsGrid")?.textContent).not.toContain("n/a");
		expect(document.getElementById("statsGrid")?.textContent).toContain("Active memories");
		expect(document.getElementById("sessionMeta")?.textContent).toContain(
			"Pack totals unavailable",
		);
	});
});

describe("Health pack metrics", () => {
	it("renders a measured zero only when usage loaded successfully", () => {
		state.healthUsage = completeHealthLoad(usagePayload());

		renderSessionSummary();

		const packs = [...document.querySelectorAll("#sessionGrid .stat")].find(
			(node) => node.querySelector(".label")?.textContent === "Packs",
		);
		expect(packs?.querySelector(".value")?.textContent).toBe("0");
		expect(document.querySelectorAll("#sessionGrid .stat")).toHaveLength(1);
		expect(document.getElementById("sessionMeta")?.textContent).toContain("No packs yet");
		expect(document.getElementById("sessionMeta")?.textContent).toContain("first pack");
	});

	it("keeps pack totals when the latest pack details are unavailable", () => {
		state.healthUsage = completeHealthLoad(
			usagePayload({ events: [usageEvent({ event: "pack", count: 3 })], recent_packs: [] }),
		);
		renderSessionSummary();
		expect(document.querySelector("#sessionGrid .value")?.textContent).toBe("3");
		expect(document.getElementById("sessionMeta")?.textContent).toContain(
			"Last pack details unavailable",
		);
	});
});

describe("Health refresh outcomes", () => {
	it("retains prior data explicitly as stale after a failed refresh", async () => {
		state.healthStats = completeHealthLoad(
			statsPayload({
				database: { ...statsPayload().database, active_memory_items: 7 },
			}),
			123,
		);
		mockSuccessfulHealthReads();
		vi.mocked(api.loadStats).mockRejectedValueOnce(new Error("stats timeout"));

		await loadHealthData();

		expect(state.healthStats).toEqual({
			status: "stale",
			error: "stats timeout",
			snapshot: {
				data: expect.objectContaining({
					database: expect.objectContaining({ active_memory_items: 7 }),
				}),
				loadedAt: 123,
				scopeKey: "",
			},
		});
		expect(document.getElementById("healthStatus")?.textContent).toContain("Stale");
		expectStaleHealthMeta();
		expect(document.getElementById("metaLine")?.textContent).toContain("showing stale data");
	});

	it("does not commit Health responses after the refresh is aborted", async () => {
		state.healthStats = completeHealthLoad(
			statsPayload({
				database: { ...statsPayload().database, active_memory_items: 7 },
			}),
			123,
		);
		mockSuccessfulHealthReads();
		vi.mocked(api.loadStats).mockResolvedValueOnce(
			statsPayload({
				database: { ...statsPayload().database, active_memory_items: 99 },
			}),
		);
		const controller = new AbortController();
		controller.abort();

		await loadHealthData({ signal: controller.signal });

		expect(state.healthStats.status).toBe("loading");
		expect(state.healthStats).toMatchObject({
			previous: { data: { database: { active_memory_items: 7 } }, loadedAt: 123 },
		});
		expect(document.getElementById("statsGrid")?.textContent).toContain("7");
		expect(document.getElementById("statsGrid")?.textContent).not.toContain("99");
	});

	it("does not reuse stale data after the project scope changes", async () => {
		state.healthUsage = completeHealthLoad(usagePayload(), 123, "old-project");
		state.currentProject = "new-project";
		mockSuccessfulHealthReads();
		vi.mocked(api.loadUsage).mockRejectedValueOnce(new Error("usage unavailable"));

		await loadHealthData();

		expect(state.healthUsage).toEqual({ status: "failed", error: "usage unavailable" });
		expect(document.getElementById("healthStatus")?.textContent).toContain("Unavailable");
	});

	it("clears prior-project values before the new project requests settle", async () => {
		state.currentProject = "old-project";
		state.healthUsage = completeHealthLoad(
			usagePayload({ events: [usageEvent({ count: 7 })] }),
			123,
			"old-project",
		);
		renderSessionSummary();
		expect(document.getElementById("sessionMeta")?.textContent).toContain("7 packs");
		state.currentProject = "new-project";
		let resolveUsage: ((payload: CachedUsagePayload) => void) | undefined;
		mockSuccessfulHealthReads();
		vi.mocked(api.loadUsage).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveUsage = resolve;
				}),
		);

		const loading = loadHealthData();

		expect(document.getElementById("sessionMeta")?.textContent).toContain(
			"Pack totals unavailable",
		);
		expect(document.getElementById("sessionMeta")?.textContent).not.toContain("7 packs");
		resolveUsage?.(usagePayload());
		await loading;
	});
});

afterEach(() => {
	cancelHealthUpdateStatus();
	vi.restoreAllMocks();
	state.activeTab = "feed";
	setUpdateStatus(null);
	for (const id of ["healthUpdateBanner", "healthGrid", "automaticRecallStats", "healthActions"]) {
		const element = document.getElementById(id);
		if (element) act(() => render(null, element));
	}
	document.body.innerHTML = "";
});

describe("Automatic recall disclosure", () => {
	const stats = {
		availability: "available",
		periodStart: "2026-08-08T12:00:00.000Z",
		periodEnd: "2026-09-07T12:00:00.000Z",
		windowLimit: 1000,
		captureVersion: "opencode-retained-v1",
		freshEvaluations: 4,
		evaluationsWithDuplicates: 1,
		candidateItems: 8,
		duplicatesOmitted: 2,
		beforeTokens: 100,
		afterTokens: 60,
		estimatedTokensAvoided: 40,
		missingRetainedMetadata: 1,
		invalidRetainedMetadata: 0,
		packMetadataGaps: 0,
		unmeasuredAttempts: 2,
	};
	function draw(payload: unknown) {
		const container = document.getElementById("automaticRecallStats");
		act(() => renderAutomaticRecall(container, payload));
		return container as HTMLElement;
	}
	it("shows measured recall outcomes as the existing stat tiles", () => {
		const container = draw(stats);
		const details = container.querySelector("details") as HTMLDetailsElement;
		expect(details.open).toBe(false);
		expect(details.querySelector("summary")?.textContent).toBe("Automatic recall");
		expect(details.querySelector("section")?.getAttribute("aria-label")).toBe(
			"Automatic recall measurements",
		);
		expect([...container.querySelectorAll(".stat .label")].map((node) => node.textContent)).toEqual(
			["Recalls with repeats", "Memories skipped", "Repeated tokens removed", "Recalls checked"],
		);
		expect([...container.querySelectorAll(".stat .value")].map((node) => node.textContent)).toEqual(
			["25%", "2", "~40 tokens", "4"],
		);
		expect(container.textContent).not.toContain(stats.periodStart);
		expect(container.textContent).not.toContain("opencode-retained-v1");
		expect(container.querySelector(`time[datetime="${stats.periodStart}"]`)).not.toBeNull();
		expect(container.querySelector(`time[datetime="${stats.periodEnd}"]`)).not.toBeNull();
		expect(container.querySelectorAll("dl")).toHaveLength(0);
		expect(container.querySelectorAll(".stat[tabindex='0']")).toHaveLength(4);
		expect(container.querySelector("[data-tooltip*='1 of 4 automatic recalls']")).not.toBeNull();
		expect(
			container.querySelector("[data-tooltip*='Some results may be incomplete']"),
		).not.toBeNull();
		details.open = true;
		draw({ ...stats, unmeasuredAttempts: 3 });
		expect(details.open).toBe(true);
	});
	it("distinguishes an empty window from zero measured savings", () => {
		const empty = Object.fromEntries(
			Object.entries(stats).map(([key, value]) => [
				key,
				typeof value === "number" && key !== "windowLimit" ? 0 : value,
			]),
		);
		const noData = draw({ ...empty, availability: "no_data", unmeasuredAttempts: 404 });
		expect(noData.textContent).toContain("No recalls were checked, so savings are unknown");
		expect([...noData.querySelectorAll(".stat .label")].map((node) => node.textContent)).toEqual([
			"Recalls checked",
			"Not checked",
		]);
		expect([...noData.querySelectorAll(".stat .value")].map((node) => node.textContent)).toEqual([
			"0",
			"404",
		]);
		const measuredZero = draw({
			...stats,
			evaluationsWithDuplicates: 0,
			duplicatesOmitted: 0,
			afterTokens: 100,
			estimatedTokensAvoided: 0,
		});
		expect(
			[...measuredZero.querySelectorAll(".stat .value")].map((node) => node.textContent),
		).toEqual(["0%", "0", "~0 tokens", "4"]);
	});
	it("keeps a small nonzero reduction distinct from zero", () => {
		const container = draw({
			...stats,
			freshEvaluations: 900,
			evaluationsWithDuplicates: 2,
			candidateItems: 900,
			duplicatesOmitted: 2,
			missingRetainedMetadata: 0,
		});
		expect(container.querySelector(".stat .value")?.textContent).toBe("<1%");
	});
	it("keeps a high non-total reduction distinct from 100 percent", () => {
		const container = draw({
			...stats,
			freshEvaluations: 900,
			evaluationsWithDuplicates: 899,
			candidateItems: 900,
			duplicatesOmitted: 899,
			beforeTokens: 900,
			afterTokens: 1,
			estimatedTokensAvoided: 899,
			missingRetainedMetadata: 0,
		});
		expect(container.querySelector(".stat .value")?.textContent).toBe(">99%");
	});
	it.each([
		undefined,
		{},
		{ ...stats, freshEvaluations: -1 },
		{ ...stats, estimatedTokensAvoided: 999 },
		{ ...stats, periodStart: "invalid" },
	])("fails closed for absent or invalid stats", (payload) => {
		expect(draw(payload).textContent).toContain("Automatic recall details aren’t available");
	});
});

describe("Health update banner", () => {
	it("loads update status only once after the Health tab becomes active", async () => {
		// Arrange
		vi.spyOn(api, "loadStats").mockResolvedValue(statsPayload());
		vi.spyOn(api, "loadUsage").mockResolvedValue(usagePayload());
		vi.spyOn(api, "loadSession").mockResolvedValue({
			total: 0,
			memories: 0,
			artifacts: 0,
			prompts: 0,
			observations: 0,
		});
		vi.spyOn(api, "loadRawEvents").mockResolvedValue({ pending: 0, sessions: 0 });
		const loadUpdateStatus = vi.spyOn(api, "loadUpdateStatus").mockResolvedValue(availableStatus);

		// Act
		state.activeTab = "feed";
		await loadHealthData();
		state.activeTab = "health";
		await loadHealthData();
		await loadHealthData();

		// Assert
		expect(loadUpdateStatus).toHaveBeenCalledTimes(1);
	});

	it("shows the current installed version as up to date", () => {
		// Arrange
		setUpdateStatus({
			...availableStatus,
			latest_version: "0.40.2",
			update_available: false,
			recommended_action: "No action required; codemem is up to date.",
		});

		// Act
		renderOverview();

		// Assert
		expect(updateBannerText()).toBe("Up to date · 0.40.2");
		expect(updateBannerText()).not.toContain("npm install");
		const banner = document.querySelector("#healthUpdateBanner [role='status']");
		expect(banner?.getAttribute("aria-label")).toBe("Codemem update status");
		expect(banner?.getAttribute("aria-atomic")).toBe("true");
		expect(banner?.querySelector("[data-lucide]")?.getAttribute("data-lucide")).toBe(
			"circle-arrow-up",
		);
	});

	it("describes repository source without release freshness claims", () => {
		setUpdateStatus({
			...availableStatus,
			current_version: "0.44.0",
			latest_version: "0.44.2",
			update_available: true,
			stale: true,
			install_kind: "repo-dev",
			recommended_action:
				"Package-release updates do not apply to repository source. Run git pull, pnpm install, and pnpm build in the codemem repository.",
		});

		renderOverview();

		const banner = document.querySelector("#healthUpdateBanner .badge");
		expect(banner?.textContent).toBe("Source build · 0.44.0");
		expect(banner?.getAttribute("title")).toContain("Package metadata version: 0.44.0");
		expect(banner?.getAttribute("title")).toContain("git pull, pnpm install, and pnpm build");
		expect(
			document.querySelector("#healthUpdateBanner .health-update-detail")?.textContent,
		).toContain("git pull, pnpm install, and pnpm build");
		expect(updateBannerText()).not.toMatch(/up to date|outdated|0\.44\.2 is available/i);
	});

	it("includes fresh repository-source errors in the update status", () => {
		setUpdateStatus({
			...availableStatus,
			current_version: "0.44.0",
			install_kind: "repo-dev",
			error: "release cache is read-only",
		});

		renderOverview();

		expect(
			document.querySelector("#healthUpdateBanner .health-update-detail")?.textContent,
		).toContain("release cache is read-only");
	});

	it("shows unavailable status for an unsupported installed version", () => {
		// Arrange
		setUpdateStatus({
			...availableStatus,
			current_version: "0.41.0-rc.1",
			channel: null,
			latest_version: null,
			update_available: false,
			recommended_action: "Verify the current codemem version and try again.",
			error: "unsupported installed release channel",
		});

		// Act
		renderOverview();

		// Assert
		expect(updateBannerText()).toContain("Unsupported channel");
		expect(
			document.querySelector("#healthUpdateBanner .health-update-detail")?.textContent,
		).toContain("Verify the current codemem version and try again.");
		expect(document.querySelector("#healthUpdateBanner .badge")?.getAttribute("title")).toContain(
			"Verify the current codemem version and try again.",
		);
		expect(updateBannerText()).not.toMatch(/up to date|latest stable release/i);
	});
});

describe("Health update banner channels and guidance", () => {
	it("identifies an up-to-date rc installation as rc", () => {
		setUpdateStatus({
			...availableStatus,
			current_version: "0.44.0-rc.2",
			channel: "rc",
			latest_version: "0.44.0-rc.2",
			update_available: false,
			recommended_action: "No action required; codemem is on the latest rc release.",
		});

		renderOverview();

		expect(document.querySelector("#healthUpdateBanner .badge")?.getAttribute("title")).toMatch(
			/latest rc release/i,
		);
		expect(updateBannerText()).not.toMatch(/latest stable release/i);
	});

	it("identifies an up-to-date alpha installation as alpha", () => {
		setUpdateStatus({
			...availableStatus,
			current_version: "0.44.0-alpha.2",
			channel: "alpha",
			latest_version: "0.44.0-alpha.2",
			update_available: false,
			recommended_action: "No action required; codemem is on the latest alpha release.",
		});

		renderOverview();

		expect(document.querySelector("#healthUpdateBanner .badge")?.getAttribute("title")).toMatch(
			/latest alpha release/i,
		);
		expect(updateBannerText()).not.toMatch(/latest stable release/i);
	});

	it("shows an available release with npm-global installation guidance", () => {
		// Arrange
		setUpdateStatus(availableStatus);

		// Act
		renderOverview();

		// Assert
		expect(updateBannerText()).toContain("Update available · 0.41.0");
		expect(document.getElementById("healthUpdateCommand")?.textContent).toBe(
			availableStatus.recommended_action,
		);
		expect(document.querySelector("#healthUpdateBanner .badge-online")).not.toBeNull();
		const copy = document.querySelector<HTMLButtonElement>("#healthUpdateBanner button");
		expect(copy?.title).toBe(availableStatus.recommended_action);
		expect(copy?.getAttribute("aria-describedby")).toBe("healthUpdateCommand");
	});

	it("qualifies stale release guidance as cached instead of presenting it as fresh", () => {
		// Arrange
		setUpdateStatus({ ...availableStatus, stale: true, error: "registry offline" });

		// Act
		renderOverview();

		// Assert
		expect(updateBannerText()).toMatch(/cached|stale/i);
		expect(
			document.querySelector("#healthUpdateBanner .badge[title*='stale']")?.getAttribute("title"),
		).toContain("registry offline");
		expect(document.querySelector<HTMLButtonElement>("#healthUpdateBanner button")?.title).toBe(
			availableStatus.recommended_action,
		);
	});

	it("shows a fresh cache-write error in the live update status", () => {
		setUpdateStatus({ ...availableStatus, error: "release cache is read-only" });

		renderOverview();

		expect(
			document.querySelector("#healthUpdateBanner .health-update-detail")?.textContent,
		).toContain("release cache is read-only");
		expect(document.querySelector("#healthUpdateBanner .badge-online")).not.toBeNull();
	});

	it("shows a recoverable unavailable state without claiming the installation is current", () => {
		// Arrange
		setUpdateStatus({
			unavailable: true,
			...availableStatus,
			latest_version: null,
			update_available: false,
			first_seen_at: null,
			checked_at: null,
			install_kind: "unknown",
			recommended_action: "Check network access and try again.",
			error: "registry request timed out",
		});

		// Act
		renderOverview();

		// Assert
		expect(updateBannerText()).toMatch(/unavailable|could not check|couldn't check/i);
		expect(document.querySelector("#healthUpdateBanner .badge")?.getAttribute("title")).toContain(
			"registry request timed out",
		);
		expect(document.querySelector("#healthUpdateBanner .badge")?.getAttribute("title")).toContain(
			"Check network access and try again.",
		);
		expect(
			document.querySelector("#healthUpdateBanner .health-update-detail")?.textContent,
		).toContain("Check network access and try again.");
		expect(updateBannerText()).not.toMatch(/up to date/i);
	});

	it("keeps Docker guidance rebuild-only and never offers an in-container update", () => {
		// Arrange
		setUpdateStatus({
			...availableStatus,
			install_kind: "docker",
			recommended_action:
				"Set CODEMEM_VERSION=0.41.0, then run CODEMEM_VERSION=0.41.0 docker compose build --pull and docker compose up -d.",
		});

		// Act
		renderOverview();

		// Assert
		const guidance = document.querySelector<HTMLButtonElement>("#healthUpdateBanner button")?.title;
		expect(guidance).toContain("CODEMEM_VERSION=0.41.0");
		expect(guidance).toContain("docker compose build --pull");
		expect(guidance).toContain("docker compose up -d");
		expect(guidance).not.toMatch(/npm install|codemem update install|self-update/i);
	});
});

describe("Update banner", () => {
	it("offers the newer stable release instead of calling an old beta up to date", () => {
		const container = document.createElement("div");

		renderUpdateBanner(container, {
			...availableStatus,
			current_version: "0.50.0-beta.6",
			channel: "beta",
			latest_version: "0.50.0-beta.6",
			update_available: false,
			recommended_action: "No action required; codemem is on the latest beta release.",
			newer_stable_version: "0.55.1",
			newer_stable_action: "npm install -g codemem@0.55.1",
		});

		expect(container.textContent).toContain("Stable update available · 0.55.1");
		expect(container.querySelector("#healthUpdateCommand")?.textContent).toBe(
			"npm install -g codemem@0.55.1",
		);
		expect(container.textContent).toContain("Copy command");
	});
});

describe("Projects whose new memories stay on this device", () => {
	const kept = (project_name: string) => ({
		project_name,
		memories: 1,
		newest_at: "2026-12-29T10:00:00.000Z",
		reason: "no_record" as const,
		name_source: "chosen" as const,
		remote: null,
	});
	const actions = () => document.getElementById("healthActions")?.textContent ?? "";

	afterEach(() => {
		keptLocalProjects.value = [];
		window.location.hash = "";
	});

	it("names one Project with the admin's step, without reporting a sync problem", () => {
		keptLocalProjects.value = [kept("garden")];
		renderOverview();

		expect(actions()).toContain(
			"New memories of garden stay on this device. An admin chooses its Space.",
		);
		expect(actions()).toContain("codemem sync doctor");
		expect(document.getElementById("healthMeta")?.textContent).toContain("0 issues");
		const open = [...document.querySelectorAll<HTMLButtonElement>("#healthActions button")].find(
			(button) => button.textContent === "Open Projects",
		);
		act(() => open?.click());
		expect(window.location.hash).toBe("#projects");
	});

	it("names two of several Projects", () => {
		keptLocalProjects.value = ["garden", "notes", "orchard"].map(kept);
		renderOverview();

		expect(actions()).toContain(
			"New memories of 3 Projects stay on this device: garden, notes +1 more.",
		);
	});

	it("reads them with the other Health data", async () => {
		mockSuccessfulHealthReads();
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/kept-local")
				? new Response(JSON.stringify({ items: [kept("garden")] }))
				: new Response("{}", { status: 503 }),
		);

		await loadHealthData();

		expect(actions()).toContain("New memories of garden stay on this device.");
		vi.unstubAllGlobals();
	});
});
