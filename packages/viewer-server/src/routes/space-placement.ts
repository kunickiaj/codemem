import type { MemoryStore } from "@codemem/core";
import { readSpacePlacementPanel } from "@codemem/core/internal/space-placement";
import type { Context } from "hono";

export const SPACE_PLACEMENT_PATH = "/api/sync/space-placement";

/** List this device's Spaces with their devices and Projects, using the Viewer store's identity. */
export function spacePlacementGetHandler(getStore: () => MemoryStore) {
	return (c: Context) => {
		c.header("Cache-Control", "no-store");
		try {
			const store = getStore();
			const { spaces, localLabel, localProjects, reviewProjects } = readSpacePlacementPanel(
				store.db,
				{ ...store.scopeResolutionDeviceContext(), deviceId: store.deviceId },
			);
			return c.json({ spaces, localLabel, localProjects, reviewProjects });
		} catch {
			return c.json({ error: "space_placement_unavailable" }, 503);
		}
	};
}
