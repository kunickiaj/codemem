import type { MemoryStore } from "@codemem/core";
import { readSpacePlacement } from "@codemem/core/internal/space-placement";
import type { Context } from "hono";

export const SPACE_PLACEMENT_PATH = "/api/sync/space-placement";

/** List this device's Spaces with their devices and Projects, using the Viewer store's identity. */
export function spacePlacementGetHandler(getStore: () => MemoryStore) {
	return async (c: Context) => {
		c.header("Cache-Control", "no-store");
		try {
			const panel = await readSpacePlacement(getStore(), c.req.raw.signal);
			if (panel) return c.json(panel);
		} catch {
			// Answered below, like a read that got no answer in time.
		}
		return c.json({ error: "space_placement_unavailable" }, 503);
	};
}
