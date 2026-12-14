import type { MemoryStore } from "@codemem/core";
import { readSpacePlacementPanel } from "@codemem/core/internal/space-placement";
import type { Context } from "hono";

const UNAVAILABLE = { error: "space_placement_unavailable" };

/** Unregistered. Mount only behind the Viewer request guards in disposable apps. */
export function spacePlacementGetHandler(getStore: () => MemoryStore) {
	return (c: Context) => {
		c.header("Cache-Control", "no-store");
		try {
			const store = getStore();
			const { spaces, reviewProjects } = readSpacePlacementPanel(store.db, {
				...store.scopeResolutionDeviceContext(),
				deviceId: store.deviceId,
			});
			// Without positive evidence, the local cache cannot prove an empty inventory.
			// Never distinguish absent, hidden, or unproven Spaces.
			if (spaces.length === 0) return c.json(UNAVAILABLE, 503);
			return c.json({ spaces, reviewProjects });
		} catch {
			return c.json(UNAVAILABLE, 503);
		}
	};
}
