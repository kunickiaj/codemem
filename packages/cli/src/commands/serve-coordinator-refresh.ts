import {
	createCoordinatorRefreshLifecycle,
	type MemoryStore,
	refreshCoordinatorForDaemon,
} from "@codemem/core";

export const VIEWER_REMOVAL_QUEUE_WAIT_TIMEOUT_MS = 5_000;

/** Share one queue between foreground daemon work and each Viewer removal. */
export function createServeCoordinatorRefresh(
	{
		store,
		signal,
		spaceMigrationSelection,
	}: {
		store: Pick<MemoryStore, "db" | "dbPath">;
		signal: AbortSignal;
		spaceMigrationSelection?: Parameters<typeof refreshCoordinatorForDaemon>[3];
	},
	refresh = refreshCoordinatorForDaemon,
) {
	const lifecycle = createCoordinatorRefreshLifecycle();
	const refreshAfterRemoval = async () => {
		signal.throwIfAborted();
		const result = await refresh(
			store.db,
			store.dbPath,
			process.env.CODEMEM_KEYS_DIR?.trim() || undefined,
			...(spaceMigrationSelection ? [spaceMigrationSelection] : []),
		);
		if (!result.refreshed) throw new Error("coordinator_refresh_unavailable");
	};
	return {
		daemon: { runCoordinatorRefresh: lifecycle.runRefresh },
		viewer: {
			createDeviceRemovalRefreshHooks: () =>
				lifecycle.forRemoval(refreshAfterRemoval, {
					queueWaitTimeoutMs: VIEWER_REMOVAL_QUEUE_WAIT_TIMEOUT_MS,
				}),
			runManualCoordinatorRefresh: <T>(work: () => Promise<T>) =>
				lifecycle.runRefresh(() => {
					signal.throwIfAborted();
					return work();
				}),
		},
	};
}
