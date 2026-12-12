/* The notice a Viewer shows when it listens on a network address. Such a Viewer
 * refuses changes to sharing and settings, so the page says so once, above every
 * tab, and no action has to explain its own refusal. */

import type { RuntimeInfo } from "./api/types";

/** Shows the notice when the Viewer reports that it refuses changes, and hides it otherwise. */
export function applyNetworkViewerNotice(
	runtime: Pick<RuntimeInfo, "network_admin_disabled"> | null | undefined,
	notice: HTMLElement | null = document.getElementById("networkViewerNotice"),
): void {
	if (notice) notice.hidden = runtime?.network_admin_disabled !== true;
}
