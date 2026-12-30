/*
 * What Viewer says about this device's check of an admin action that gives access back, such as
 * turning a device on.
 */

import { showGlobalNotice } from "./notice";

/** The words of a refusal by that check, or null for any other error. */
export function accessRefusal(error: unknown): string | null {
	const message = error instanceof Error ? error.message : "";
	return message.startsWith("Nothing was saved.") ? message : null;
}

/** Says so when this device had nothing to check the action against. */
export async function noteUncheckedAccess(action: Promise<unknown>): Promise<void> {
	const result = (await action) as { local_check?: unknown } | null;
	if (result?.local_check === "no_records")
		showGlobalNotice(
			"This device has no sharing records, so it couldn't check whether a device was excluded before.",
			"warning",
		);
}
