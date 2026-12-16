/// <reference types="vite/client" />

import type { ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import html from "../static/index.html?raw";
import { trackAppListeners } from "./app-test-utils";

// Mock the external Select runtime, not the project-filter or primitive wrapper.
vi.mock("@radix-ui/react-select", async () => {
	const { h } = await import("preact");
	type Props = { children?: ComponentChild; [key: string]: unknown };
	const container = ({ children, ...props }: Props) => h("div", props, children);
	return {
		Root: ({ children }: Props) => h("div", null, children),
		Trigger: ({ children, ...props }: Props) => h("button", props, children),
		Value: ({ placeholder }: Props) => h("span", null, placeholder as string),
		Icon: container,
		Portal: container,
		Content: container,
		Viewport: container,
		Item: container,
		ItemText: container,
		ItemIndicator: container,
	};
});

const mocks = vi.hoisted(() => ({
	loadConfigData: vi.fn(),
	loadCoordinatorAdminData: vi.fn(),
	loadFeedData: vi.fn(),
	loadHealthData: vi.fn(),
	markHealthStatusUnchecked: vi.fn(),
	refreshViewerStatus: vi.fn(),
	loadPairingData: vi.fn(),
	loadProjectsData: vi.fn(),
	loadProjects: vi.fn(),
	loadRecipientPolicySharingData: vi.fn(),
	loadSyncData: vi.fn(),
	pingViewerReady: vi.fn(),
	refreshDiagnostics: vi.fn(),
	isSettingsOpen: vi.fn(),
	requestRefresh: null as null | (() => void),
	resumePolling: null as null | (() => void),
	stopPolling: null as null | (() => void),
	initSyncTab: vi.fn(),
	loadViewerStatus: vi.fn(),
	triggerSync: vi.fn(),
}));

vi.mock("./app-sharing", () => ({
	createRecipientPolicySharingLoader: vi.fn(() => mocks.loadRecipientPolicySharingData),
}));
vi.mock("./components/diagnostics", () => ({
	closeDiagnosticsDrawer: vi.fn(),
	coordinatedRefreshDiagnosticsDrawer: mocks.refreshDiagnostics,
	initDiagnosticsEntryPoints: vi.fn(),
	mountDiagnosticsDrawer: vi.fn(),
	recordViewerConnectionEvent: vi.fn(),
}));
vi.mock("./components/primitives/toast", () => ({ mountToastHost: vi.fn(), pushToast: vi.fn() }));
vi.mock("./lib/api", () => ({
	loadDeviceIdentityInventory: vi.fn(async () => ({ version: 1, items: [] })),
	loadCoordinatorAdminStatus: vi.fn(async () => ({})),
	loadProjectScopeInventory: vi.fn(async () => ({
		projects: [],
		has_more: false,
		limit: 250,
		offset: 0,
	})),
	loadProjects: mocks.loadProjects,
	loadRecipientPolicyIntent: vi.fn(async () => ({
		version: 1,
		identities: [],
		teams: [],
		teamMemberships: [],
		identityDevices: [],
		projectRecipients: [],
	})),
	loadRecipientPolicyReconciliationStatus: vi.fn(async () => ({ version: 1, items: [] })),
	loadRuntimeInfo: vi.fn(async () => ({ version: "test" })),
	loadSyncStatus: vi.fn(async () => ({})),
	loadViewerStatus: mocks.loadViewerStatus,
	triggerSync: mocks.triggerSync,
	pingViewerReady: mocks.pingViewerReady,
}));
vi.mock("./tabs/coordinator-admin", () => ({
	initCoordinatorAdminTab: vi.fn(),
	loadCoordinatorAdminData: mocks.loadCoordinatorAdminData,
}));
vi.mock("./tabs/coordinator-admin/data/status-refresh", () => ({
	beginStandaloneCoordinatorAdminStatusRefresh: vi.fn(() => 1),
	refreshCoordinatorAdminStatusForGeneration: vi.fn(async () => undefined),
}));
vi.mock("./tabs/devices", () => ({ mountDevices: vi.fn() }));
vi.mock("./tabs/feed", () => ({
	initFeedTab: vi.fn(),
	loadFeedData: mocks.loadFeedData,
	updateFeedView: vi.fn(),
}));
vi.mock("./tabs/health", () => ({
	cancelHealthUpdateStatus: vi.fn(),
	initHealthTab: vi.fn(),
	loadHealthData: mocks.loadHealthData,
	markHealthStatusUnchecked: mocks.markHealthStatusUnchecked,
	refreshViewerStatus: mocks.refreshViewerStatus,
}));
const learning = vi.hoisted(() => ({
	leave: vi.fn(),
	refresh: vi.fn().mockResolvedValue(true),
	revalidate: vi.fn().mockResolvedValue(true),
}));
vi.mock("./tabs/learning", () => ({ createLearningTab: () => learning }));
vi.mock("./tabs/legacy-team-setup-dialog", () => ({
	mountLegacyTeamSetupDialog: vi.fn(),
	openLegacyTeamSetup: vi.fn(() => true),
}));
vi.mock("./tabs/projects", () => ({
	initProjectsTab: vi.fn(),
	loadProjectsData: mocks.loadProjectsData,
}));
vi.mock("./tabs/recipient-policy-projects", async (importOriginal) => ({
	...(await importOriginal<typeof import("./tabs/recipient-policy-projects")>()),
	toRecipientPolicyManagementProjects: vi.fn(() => []),
}));
vi.mock("./tabs/settings", () => ({
	initSettings: vi.fn((stopPolling: () => void, resumePolling: () => void, refresh: () => void) => {
		mocks.stopPolling = stopPolling;
		mocks.resumePolling = resumePolling;
		mocks.requestRefresh = refresh;
	}),
	isSettingsOpen: mocks.isSettingsOpen,
	loadConfigData: mocks.loadConfigData,
}));
vi.mock("./tabs/sync", () => ({
	initSyncTab: mocks.initSyncTab,
	invalidateSyncPeerScopeCache: vi.fn(),
	loadPairingData: mocks.loadPairingData,
	loadSyncData: mocks.loadSyncData,
}));
vi.mock("./tabs/sync/sync-view-controller", () => ({ applySyncSubView: vi.fn() }));
vi.mock("./tabs/sync/view-model/peer-status", () => ({
	derivePeerUiStatus: vi.fn(() => "available"),
}));

function bodyMarkup(): string {
	return html.match(/<body[^>]*>([\s\S]*?)<\/body>/)?.[1] ?? "";
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, reject, resolve };
}

function rejectOnAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return operation;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		operation.then(resolve, reject);
	});
}

let visibilityState: DocumentVisibilityState;
let focused: boolean;
let removeAppListeners: () => void;

afterEach(() => removeAppListeners?.());

async function elapse(milliseconds: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(milliseconds);
	});
}

function changeFocus(nextFocused: boolean) {
	focused = nextFocused;
	window.dispatchEvent(new Event(nextFocused ? "focus" : "blur"));
}

async function setupRefreshAppTest(
	options: {
		tab?: string;
		focused?: boolean;
		preserveInitialCalls?: boolean;
		manualSync?: boolean;
		initialStatus?: Promise<{ identity: { actor_id: string } }>;
	} = {},
) {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
	vi.clearAllMocks();
	vi.resetModules();
	mocks.stopPolling = null;
	mocks.isSettingsOpen.mockReturnValue(false);
	visibilityState = "visible";
	focused = options.focused ?? true;
	vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
	vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibilityState);
	removeAppListeners = trackAppListeners();
	localStorage.clear();
	localStorage.setItem("codemem-theme", "light");
	document.body.innerHTML = bodyMarkup();
	window.location.hash = options.tab ?? "projects";
	mocks.loadConfigData.mockResolvedValue(undefined);
	mocks.loadCoordinatorAdminData.mockResolvedValue(true);
	mocks.loadFeedData.mockResolvedValue(undefined);
	mocks.loadHealthData.mockResolvedValue(undefined);
	mocks.refreshViewerStatus.mockResolvedValue(undefined);
	mocks.loadPairingData.mockResolvedValue(true);
	mocks.loadProjectsData.mockResolvedValue(true);
	mocks.loadProjects.mockResolvedValue(["Codemem"]);
	mocks.loadRecipientPolicySharingData.mockResolvedValue(true);
	mocks.loadSyncData.mockResolvedValue(true);
	mocks.pingViewerReady.mockResolvedValue(true);
	mocks.refreshDiagnostics.mockResolvedValue(undefined);
	mocks.initSyncTab.mockReset();
	if (options.manualSync) {
		const { refreshViewerStatus } = await import("./tabs/health/lifecycle");
		const { initTeamSyncEvents } = await import(
			"./tabs/sync/team-sync/events/init-team-sync-events"
		);
		mocks.refreshViewerStatus.mockImplementation(refreshViewerStatus);
		mocks.loadViewerStatus.mockResolvedValue({ identity: { actor_id: "actor-one" } });
		if (options.initialStatus) mocks.loadViewerStatus.mockReturnValueOnce(options.initialStatus);
		mocks.initSyncTab.mockImplementation(() => initTeamSyncEvents());
	}
	await import("./app");
	await act(async () => {
		await vi.advanceTimersByTimeAsync(100);
	});
	if (options.preserveInitialCalls) return;
	mocks.loadProjectsData.mockClear();
	mocks.loadHealthData.mockClear();
	mocks.markHealthStatusUnchecked.mockClear();
	mocks.refreshViewerStatus.mockClear();
}

describe("manual sync app lifecycle", () => {
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	async function devicesSyncAll() {
		const { mountDevices } = await import("./tabs/devices");
		const options = vi.mocked(mountDevices).mock.calls.at(-1)?.[5];
		if (!options?.onSyncAll) throw new Error("Devices did not receive Sync all devices");
		return options.onSyncAll;
	}

	it("rejects Sync all devices while the initial actor request is pending", async () => {
		// Arrange: keep the real status loader waiting with the production null actor.
		const status = deferred<{ identity: { actor_id: string } }>();
		await setupRefreshAppTest({ manualSync: true, tab: "devices", initialStatus: status.promise });
		const { state } = await import("./lib/state");
		const syncAll = await devicesSyncAll();
		// Act
		await act(async () => {
			await syncAll();
		});
		// Assert
		expect(state.viewerActorId).toBeNull();
		expect(mocks.triggerSync).not.toHaveBeenCalled();
		expect(document.getElementById("operationStatusRoot")?.textContent).toBe("");
	}, 20_000); // The first test in the file pays for importing the whole app.

	it("starts Sync all devices only on request, after the initial status completes", async () => {
		// Arrange: initialization must know the person through the real status load path.
		const status = deferred<{ identity: { actor_id: string } }>();
		const sync = deferred<{ items: [] }>();
		await setupRefreshAppTest({ manualSync: true, tab: "devices", initialStatus: status.promise });
		mocks.triggerSync.mockReturnValueOnce(sync.promise);
		const syncAll = await devicesSyncAll();
		// Act
		await act(async () => status.resolve({ identity: { actor_id: "actor-one" } }));
		// Assert: loading identity alone does not request a sync.
		expect(mocks.triggerSync).not.toHaveBeenCalled();
		// Act: only the subsequent user action starts work under the known actor.
		await act(async () => {
			void syncAll();
		});
		await act(async () => sync.resolve({ items: [] }));
		await elapse(80);
		// Assert: the post-sync status refresh cannot turn this into an actor-switch warning.
		expect(mocks.triggerSync).toHaveBeenCalledOnce();
		expect(mocks.loadViewerStatus).toHaveBeenCalledTimes(2);
		expect(
			document.getElementById("operationStatusRoot")?.querySelector('[data-tone="success"]'),
		).not.toBeNull();
		expect(document.getElementById("operationStatusRoot")?.textContent).not.toMatch(/confirm/i);
	});

	it.each(["success", "surface failure", "read failure"] as const)(
		"preserves the confirmed result after a debounced view refresh: %s",
		async (outcome) => {
			// Arrange: use the app's actual refresh callback, not a rejected callback promise.
			await setupRefreshAppTest({ manualSync: true, tab: "devices" });
			mocks.triggerSync.mockResolvedValueOnce({ items: [] });
			const syncAll = await devicesSyncAll();
			mocks.loadSyncData.mockClear();
			if (outcome === "read failure") {
				mocks.loadSyncData.mockRejectedValueOnce(new Error("View unavailable"));
			} else {
				mocks.loadSyncData.mockResolvedValueOnce(outcome === "success");
			}
			// Act
			await act(async () => {
				await syncAll();
			});
			const host = document.getElementById("operationStatusRoot");
			const confirmed = host?.textContent;
			await elapse(80);
			// Assert: refresh feedback belongs to the existing refresh channel, not the sync result.
			expect(mocks.loadSyncData).toHaveBeenCalledOnce();
			expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe(
				outcome === "success" ? "idle" : "error",
			);
			expect(host?.querySelector('[data-tone="success"]')).not.toBeNull();
			expect(host?.textContent).toBe(confirmed);
			expect(mocks.triggerSync).toHaveBeenCalledOnce();
		},
	);
});

describe("app refresh session wiring", () => {
	beforeEach(() => setupRefreshAppTest());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it("mounts a compact project control and refreshes state when selecting and clearing a project", async () => {
		// Objective: the header uses the shared primitive and All Projects resets the active filter.
		// Arrange
		const { requestProjectFilterChange } = await import("./components/project-filter");
		const { state } = await import("./lib/state");
		const trigger = document.getElementById("projectFilter");
		expect(trigger?.tagName).toBe("BUTTON");
		expect(trigger?.classList.contains("radix-select-trigger")).toBe(true);
		expect(trigger?.dataset.size).toBe("compact");
		expect(trigger?.getAttribute("aria-label")).toBe("Project filter");

		// Act
		act(() => {
			requestProjectFilterChange("Codemem");
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(state.currentProject).toBe("Codemem");
		expect(document.getElementById("projectFilter")?.dataset.value).toBe("Codemem");
		expect(mocks.loadProjectsData).toHaveBeenCalledOnce();

		// Act
		act(() => {
			requestProjectFilterChange("");
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(state.currentProject).toBe("");
		expect(document.getElementById("projectFilter")?.dataset.value).toBe("");
		expect(document.getElementById("projectFilter")?.textContent).toContain("All Projects");
		expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
	});

	it("cancels a hidden-tab refresh and starts a fresh refresh when visibility returns", async () => {
		// Objective: hidden tabs must cancel active work, ignore its late result, and resume successfully.
		// Arrange
		const staleRefresh = deferred<boolean>();
		mocks.loadProjectsData.mockReturnValueOnce(staleRefresh.promise).mockResolvedValueOnce(true);

		// Act
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_100);
		});
		const staleSignal = mocks.loadProjectsData.mock.calls[0]?.[0]?.signal as AbortSignal;
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		staleRefresh.resolve(false);
		await act(async () => {
			await staleRefresh.promise;
			await vi.advanceTimersByTimeAsync(0);
		});

		visibilityState = "visible";
		document.dispatchEvent(new Event("visibilitychange"));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(staleSignal.aborted).toBe(true);
		expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("idle");
	});

	it.each(["tab switch", "project change"] as const)(
		"cancels an active refresh on %s and ignores its late completion",
		async (cancellation) => {
			// Objective: navigation and project changes must prevent stale refreshes from owning UI state.
			// Arrange
			const staleRefresh = deferred<boolean>();
			mocks.loadProjectsData.mockReturnValueOnce(staleRefresh.promise).mockResolvedValueOnce(true);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_100);
			});
			const staleSignal = mocks.loadProjectsData.mock.calls[0]?.[0]?.signal as AbortSignal;

			// Act
			if (cancellation === "tab switch") {
				document.getElementById("tabBtn-health")?.click();
			} else {
				const { requestProjectFilterChange } = await import("./components/project-filter");
				act(() => {
					requestProjectFilterChange("Codemem");
				});
			}
			staleRefresh.resolve(false);
			await act(async () => {
				await staleRefresh.promise;
				await vi.advanceTimersByTimeAsync(100);
			});

			// Assert
			expect(staleSignal.aborted).toBe(true);
			expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("idle");
			if (cancellation === "tab switch") {
				expect(mocks.loadSyncData).toHaveBeenCalled();
			} else {
				expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
			}
		},
	);

	it.each([
		["projects", mocks.loadProjectsData],
		["sharing", mocks.loadRecipientPolicySharingData],
	] as const)("keeps the %s Team summary inside the refresh session", async (tab, loader) => {
		document.getElementById(`tabBtn-${tab}`)?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		expect(loader).toHaveBeenLastCalledWith(
			expect.objectContaining({ awaitTeamSetupSummary: true, signal: expect.any(AbortSignal) }),
		);
	});
});

describe("Sharing refresh with person settings open", () => {
	beforeEach(() => setupRefreshAppTest({ tab: "sharing" }));
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it("waits to refresh Sharing until person settings closes", async () => {
		// Objective: a merge or removal result stays readable; a refresh would drop the person's card and its dialog.
		// Arrange
		const dialog = document.createElement("div");
		dialog.id = "recipientPolicyPersonSettingsDialog";
		document.body.append(dialog);
		mocks.loadRecipientPolicySharingData.mockClear();

		// Act
		await elapse(5_100);

		// Assert
		expect(mocks.loadRecipientPolicySharingData).not.toHaveBeenCalled();
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).not.toBe("error");

		// Act
		dialog.remove();
		await elapse(5_100);

		// Assert
		expect(mocks.loadRecipientPolicySharingData).toHaveBeenCalled();
	});
});

describe("app refresh deadlines", () => {
	beforeEach(() => setupRefreshAppTest());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it("reports a timed-out refresh and permits a later refresh to succeed", async () => {
		// Objective: a 15-second deadline must fail one session without poisoning a later session.
		// Arrange
		mocks.stopPolling?.();
		const timedOutRefresh = deferred<boolean>();
		mocks.loadProjectsData
			.mockImplementationOnce(({ signal }) => rejectOnAbort(timedOutRefresh.promise, signal))
			.mockResolvedValueOnce(true);

		// Act
		document.getElementById("tabBtn-projects")?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});
		const timedOutSignal = mocks.loadProjectsData.mock.calls[0]?.[0]?.signal as AbortSignal;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_000);
		});

		// Assert
		expect(timedOutSignal.aborted).toBe(true);
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("error");

		// Arrange
		// The next request is already mocked as successful.

		// Act
		document.getElementById("tabBtn-projects")?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("idle");
	});

	it("releases the refresh gate when diagnostics never settles", async () => {
		// Objective: every participant in a refresh shares the aggregate deadline.
		// Arrange
		mocks.stopPolling?.();
		const stalledDiagnostics = deferred<void>();
		mocks.refreshDiagnostics
			.mockReturnValueOnce(stalledDiagnostics.promise)
			.mockResolvedValue(undefined);

		// Act
		document.getElementById("tabBtn-projects")?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(15_100);
		});

		// Assert
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("error");

		// Act
		document.getElementById("tabBtn-projects")?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("idle");
	});

	it("does not start a debounced refresh after the tab becomes hidden", async () => {
		// Objective: pausing must clear refresh work that has not started yet.
		// Act
		document.getElementById("tabBtn-projects")?.click();
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});

		// Assert
		expect(mocks.loadProjectsData).not.toHaveBeenCalled();
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("paused");
	});

	it("marks an active refresh paused when Settings stops polling", async () => {
		const activeRefresh = deferred<boolean>();
		mocks.loadProjectsData.mockReturnValueOnce(activeRefresh.promise);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_100);
		});

		mocks.stopPolling?.();

		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("paused");
		await act(async () => {
			activeRefresh.resolve(false);
			await activeRefresh.promise;
			await vi.advanceTimersByTimeAsync(0);
		});
	});

	it("drops a queued refresh when an active refresh is hidden", async () => {
		// Objective: cancellation must not drain queued work while refreshes are paused.
		// Arrange
		const activeRefresh = deferred<boolean>();
		mocks.loadProjectsData.mockReturnValueOnce(activeRefresh.promise);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_100);
		});
		mocks.requestRefresh?.();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
		});
		const { state } = await import("./lib/state");
		expect(state.refreshQueued).toBe(true);

		// Act
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		activeRefresh.resolve(true);
		await act(async () => {
			await activeRefresh.promise;
			await vi.advanceTimersByTimeAsync(0);
		});

		// Assert
		expect(mocks.loadProjectsData).toHaveBeenCalledTimes(1);
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("paused");
	});

	it("does not let a canceled timeout probe replace the hidden-tab state", async () => {
		// Objective: cancellation during the post-timeout readiness probe must revoke write ownership.
		// Arrange
		mocks.stopPolling?.();
		const timedOutRefresh = deferred<boolean>();
		const readinessProbe = deferred<boolean>();
		mocks.loadProjectsData.mockImplementationOnce(({ signal }) =>
			rejectOnAbort(timedOutRefresh.promise, signal),
		);
		mocks.pingViewerReady.mockReturnValueOnce(readinessProbe.promise);
		document.getElementById("tabBtn-projects")?.click();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(100);
			await vi.advanceTimersByTimeAsync(15_000);
		});

		// Act
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		readinessProbe.resolve(false);
		await act(async () => {
			await readinessProbe.promise;
			await vi.advanceTimersByTimeAsync(0);
		});

		// Assert
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("paused");
		expect(document.getElementById("viewerReconnectOverlay")?.hidden).toBe(true);
	});
});

describe("app Health polling", () => {
	beforeEach(() => setupRefreshAppTest());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it("polls lightweight status without loading detailed Health data off-tab", async () => {
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_100);
		});

		expect(mocks.refreshViewerStatus).toHaveBeenCalledOnce();
		expect(mocks.loadHealthData).not.toHaveBeenCalled();
		expect(mocks.markHealthStatusUnchecked).toHaveBeenCalled();
	});

	it("loads detailed Health data on a visible Health polling tick", async () => {
		const { state } = await import("./lib/state");
		state.activeTab = "health";

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_100);
		});

		expect(mocks.refreshViewerStatus).toHaveBeenCalledOnce();
		expect(mocks.loadHealthData).toHaveBeenCalledOnce();
		expect(mocks.markHealthStatusUnchecked).not.toHaveBeenCalled();
	});

	it.each(["success", "failure"] as const)(
		"limits automatic Health detail attempts to 30 seconds after %s while status stays at 5 seconds",
		async (outcome) => {
			// Objective: failed attempts must not turn the lightweight cadence into detail retries.
			// Arrange
			const { state } = await import("./lib/state");
			state.activeTab = "health";
			if (outcome === "failure")
				mocks.loadHealthData.mockRejectedValueOnce(new Error("unavailable"));

			// Act
			await elapse(5_000);

			// Assert
			expect(mocks.loadHealthData).toHaveBeenCalledOnce();
			expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe(
				outcome === "failure" ? "error" : "idle",
			);

			// Act
			await elapse(29_979);

			// Assert
			expect(mocks.refreshViewerStatus).toHaveBeenCalledTimes(6);
			expect(mocks.loadHealthData).toHaveBeenCalledOnce();

			// Act
			await elapse(1);

			// Assert
			expect(mocks.refreshViewerStatus).toHaveBeenCalledTimes(7);
			expect(mocks.loadHealthData).toHaveBeenCalledTimes(2);
		},
	);

	it.each(["tab", "project", "manual"] as const)(
		"bypasses the Health detail cooldown for an explicit %s refresh",
		async (trigger) => {
			// Objective: user actions must fetch fresh details even inside the automatic cooldown.
			// Arrange
			document.getElementById("tabBtn-health")?.click();
			await elapse(100);
			expect(mocks.loadHealthData).toHaveBeenCalledOnce();

			// Act
			if (trigger === "tab") document.getElementById("tabBtn-health")?.click();
			if (trigger === "manual") mocks.requestRefresh?.();
			if (trigger === "project") {
				const { requestProjectFilterChange } = await import("./components/project-filter");
				act(() => {
					requestProjectFilterChange("Codemem");
				});
			}
			await elapse(100);

			// Assert
			expect(mocks.loadHealthData).toHaveBeenCalledTimes(2);
			await elapse(5_000);
			expect(mocks.loadHealthData).toHaveBeenCalledTimes(2);
		},
	);
});

describe("app focus-aware polling", () => {
	beforeEach(() => setupRefreshAppTest());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	async function openLearning() {
		document.getElementById("tabBtn-learning")?.click();
		await elapse(100);
		expect(learning.refresh).toHaveBeenCalled();
		vi.clearAllMocks();
	}

	it("rechecks the open Learning editor on window focus without discarding drafts", async () => {
		await openLearning();
		changeFocus(false);
		changeFocus(true);
		await elapse(100);
		expect(learning.leave).not.toHaveBeenCalled();
		expect(learning.refresh).not.toHaveBeenCalled();
		expect(learning.revalidate).toHaveBeenCalledOnce();
		document.getElementById("tabBtn-projects")?.click();
		expect(learning.leave).toHaveBeenCalled();
	});

	it("clears Learning and reloads the queue when the viewer actor changes", async () => {
		await openLearning();
		const { state } = await import("./lib/state");
		state.viewerActorId = "actor-one";
		mocks.refreshViewerStatus.mockImplementationOnce(async () => {
			state.viewerActorId = "actor-two";
		});
		changeFocus(true);
		await elapse(200);
		expect(learning.leave).toHaveBeenCalledOnce();
		expect(learning.refresh).toHaveBeenCalledOnce();
	});

	it.each(["feed", "projects", "health", "sharing", "devices", "advanced"] as const)(
		"polls only lightweight data every 30 seconds while %s is unfocused, even with pairing open",
		async (tab) => {
			// Objective: unattended tabs retain liveness without tab or pairing reads.
			// Arrange
			const { state } = await import("./lib/state");
			state.activeTab = tab;
			state.advancedSection = "sync";
			state.syncPairingOpen = true;
			vi.clearAllMocks();

			// Act
			changeFocus(false);
			await elapse(30_079);

			// Assert
			expect(mocks.refreshViewerStatus).not.toHaveBeenCalled();

			// Act
			await elapse(1);

			// Assert
			expect(mocks.refreshViewerStatus).toHaveBeenCalledOnce();
			expect(mocks.loadConfigData).toHaveBeenCalledOnce();
			expect(mocks.refreshDiagnostics).toHaveBeenCalledOnce();
			for (const loader of [
				mocks.loadFeedData,
				mocks.loadProjectsData,
				mocks.loadHealthData,
				mocks.loadRecipientPolicySharingData,
				mocks.loadSyncData,
				mocks.loadCoordinatorAdminData,
				mocks.loadPairingData,
			])
				expect(loader).not.toHaveBeenCalled();

			// Act
			await elapse(30_000);

			// Assert
			expect(mocks.refreshViewerStatus).toHaveBeenCalledTimes(2);
		},
	);

	it.each(["resolve", "reject"] as const)(
		"aborts on blur, refreshes immediately on focus, and ignores a late %s",
		async (completion) => {
			// Objective: aborted work must not own the new focus session or trigger reconnect.
			// Arrange
			const staleRefresh = deferred<boolean>();
			mocks.loadProjectsData.mockReturnValueOnce(staleRefresh.promise);
			await elapse(5_000);
			const staleSignal = mocks.loadProjectsData.mock.calls[0]?.[0]?.signal as AbortSignal;

			// Act
			changeFocus(false);
			await elapse(0);
			changeFocus(true);
			await elapse(80);
			if (completion === "resolve") staleRefresh.resolve(false);
			else staleRefresh.reject(new Error("stale failure"));
			await elapse(0);

			// Assert
			expect(staleSignal.aborted).toBe(true);
			expect(mocks.loadProjectsData).toHaveBeenCalledTimes(2);
			expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("idle");
			expect(mocks.pingViewerReady).not.toHaveBeenCalled();
			expect(document.getElementById("viewerReconnectOverlay")?.hidden).toBe(true);

			// Act
			await elapse(5_000);

			// Assert
			expect(mocks.loadProjectsData).toHaveBeenCalledTimes(3);
		},
	);

	it("refreshes Health and pairing on focus return without waiting for the detail cooldown", async () => {
		// Arrange: focus return is an explicit refresh, unlike unfocused timer ticks.
		const { state } = await import("./lib/state");
		state.syncPairingOpen = true;
		document.getElementById("tabBtn-health")?.click();
		await elapse(100);
		vi.clearAllMocks();

		// Act
		changeFocus(false);
		await elapse(100);
		changeFocus(true);
		await elapse(80);

		// Assert
		expect(mocks.loadHealthData).toHaveBeenCalledOnce();
		expect(mocks.loadSyncData).toHaveBeenCalledOnce();
		expect(mocks.loadPairingData).toHaveBeenCalledOnce();
		await elapse(5_000);
		expect(mocks.loadHealthData).toHaveBeenCalledOnce();
		expect(mocks.loadPairingData).toHaveBeenCalledTimes(2);
	});
});

describe("app polling suspension and scheduling", () => {
	beforeEach(() => setupRefreshAppTest());
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it.each([true, false])("keeps hidden tabs paused when focus is %s", async (nextFocused) => {
		// Arrange
		vi.clearAllMocks();
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));

		// Act
		changeFocus(nextFocused);
		await elapse(60_000);

		// Assert
		expect(mocks.refreshViewerStatus).not.toHaveBeenCalled();
		expect(mocks.loadProjectsData).not.toHaveBeenCalled();
		expect(document.getElementById("refreshStatus")?.dataset.refreshState).toBe("paused");
	});

	it("returns from hidden to visible-unfocused with lightweight data, then loads details on focus", async () => {
		// Arrange
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		changeFocus(false);
		vi.clearAllMocks();

		// Act
		visibilityState = "visible";
		document.dispatchEvent(new Event("visibilitychange"));
		await elapse(80);

		// Assert
		expect(mocks.refreshViewerStatus).toHaveBeenCalledOnce();
		expect(mocks.loadProjectsData).not.toHaveBeenCalled();

		// Act
		changeFocus(true);
		await elapse(80);

		// Assert
		expect(mocks.loadProjectsData).toHaveBeenCalledOnce();
	});

	it("does not resume polling on focus or visibility events while Settings is open", async () => {
		// Arrange
		mocks.isSettingsOpen.mockReturnValue(true);
		mocks.stopPolling?.();
		vi.clearAllMocks();

		// Act
		changeFocus(false);
		changeFocus(true);
		document.dispatchEvent(new Event("visibilitychange"));
		await elapse(60_000);

		// Assert
		expect(mocks.refreshViewerStatus).not.toHaveBeenCalled();

		// Act
		mocks.isSettingsOpen.mockReturnValue(false);
		mocks.resumePolling?.();
		mocks.requestRefresh?.();
		await elapse(80);

		// Assert
		expect(mocks.loadProjectsData).toHaveBeenCalledOnce();
	});

	it.each([
		["projects", "automatic"],
		["projects", "explicit"],
		["health", "automatic"],
		["health", "explicit"],
	] as const)(
		"drops busy automatic ticks but preserves a pending %s %s refresh",
		async (tab, trigger) => {
			// Objective: slow reads must not cause timer catch-up or discard a user request.
			// Arrange
			const { state } = await import("./lib/state");
			state.activeTab = tab;
			const loader = tab === "health" ? mocks.loadHealthData : mocks.loadProjectsData;
			const slowRefresh = deferred<boolean>();
			loader.mockReturnValueOnce(slowRefresh.promise);
			await elapse(5_000);

			// Act
			if (trigger === "explicit") mocks.requestRefresh?.();
			await elapse(5_000);

			// Assert
			expect(state.refreshQueued).toBe(trigger === "explicit");
			expect(loader).toHaveBeenCalledOnce();

			// Act
			slowRefresh.resolve(true);
			await elapse(0);

			// Assert
			const callsAfterCompletion = trigger === "explicit" ? 2 : 1;
			expect(loader).toHaveBeenCalledTimes(callsAfterCompletion);
			expect(state.refreshQueued).toBe(false);
			await elapse(5_000);
			expect(loader).toHaveBeenCalledTimes(callsAfterCompletion + (tab === "health" ? 0 : 1));
		},
	);

	it("does not let an automatic tick replace an explicit refresh awaiting debounce", async () => {
		// Arrange: the next 5-second tick lands while the manual request is debouncing.
		const { state } = await import("./lib/state");
		state.activeTab = "health";
		await elapse(5_000);
		await elapse(4_850);

		// Act
		mocks.requestRefresh?.();
		await elapse(80);

		// Assert
		expect(mocks.loadHealthData).toHaveBeenCalledTimes(2);
	});

	it("keeps reconnect in control across focus events and resumes after readiness succeeds", async () => {
		// Arrange
		const ready = deferred<boolean>();
		mocks.refreshViewerStatus.mockRejectedValueOnce(new Error("viewer unavailable"));
		mocks.pingViewerReady
			.mockRejectedValueOnce(new Error("viewer unavailable"))
			.mockReturnValueOnce(ready.promise);
		await elapse(5_000);
		expect(document.getElementById("viewerReconnectOverlay")?.hidden).toBe(false);
		vi.clearAllMocks();

		// Act
		changeFocus(false);
		changeFocus(true);
		document.dispatchEvent(new Event("visibilitychange"));
		await elapse(5_000);

		// Assert
		expect(mocks.pingViewerReady).toHaveBeenCalledOnce();
		expect(mocks.refreshViewerStatus).not.toHaveBeenCalled();
		expect(mocks.loadProjectsData).not.toHaveBeenCalled();

		// Act
		ready.resolve(true);
		await elapse(0);

		// Assert
		expect(mocks.refreshViewerStatus).toHaveBeenCalledOnce();
		expect(mocks.loadProjectsData).toHaveBeenCalledOnce();
		expect(document.getElementById("viewerReconnectOverlay")?.hidden).toBe(true);
	});
});

describe("initial Health refresh", () => {
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it.each([true, false])(
		"loads initial details when window focus is %s",
		async (initialFocused) => {
			// Arrange
			const options = { tab: "health", focused: initialFocused, preserveInitialCalls: true };

			// Act
			await setupRefreshAppTest(options);

			// Assert
			expect(mocks.loadHealthData).toHaveBeenCalledOnce();
			await elapse(5_000);
			expect(mocks.loadHealthData).toHaveBeenCalledOnce();
		},
	);
});

describe("header project inventory refresh", () => {
	afterEach(() => {
		vi.clearAllTimers();
		vi.useRealTimers();
		vi.restoreAllMocks();
		document.body.innerHTML = "";
		window.location.hash = "";
	});

	it.each(["success", "failure"] as const)(
		"preserves the selected project after an inventory %s",
		async (outcome) => {
			// Objective: a successful inventory updates choices; a failed request leaves usable cached choices intact.
			// Arrange
			const inventory = deferred<string[]>();
			mocks.loadProjects.mockReturnValueOnce(inventory.promise);
			await setupRefreshAppTest();
			const { state } = await import("./lib/state");
			const { renderProjectFilter } = await import("./components/project-filter");
			state.knownProjects = ["cached-project"];
			state.currentProject = "cached-project";
			act(() => renderProjectFilter(state.knownProjects, state.currentProject));
			const previousTrigger = document.getElementById("projectFilter");

			// Act
			await act(async () => {
				if (outcome === "success") inventory.resolve(["cached-project", "new-project"]);
				else inventory.reject(new Error("inventory unavailable"));
				await vi.advanceTimersByTimeAsync(0);
			});

			// Assert
			expect(state.currentProject).toBe("cached-project");
			expect(document.getElementById("projectFilter")?.dataset.value).toBe("cached-project");
			if (outcome === "success") {
				expect(state.knownProjects).toEqual(["cached-project", "new-project"]);
			} else {
				expect(state.knownProjects).toEqual(["cached-project"]);
				expect(document.getElementById("projectFilter")).toBe(previousTrigger);
			}
		},
	);
});
