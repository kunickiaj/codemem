/**
 * A group whose Spaces the coordinator manages (an adopted group). The Viewer's server refuses
 * the changes such a group can't apply; this shows its reason and names what the page turns off.
 */
import { showGlobalNotice } from "./notice";

export const ADOPTED_TEAM_SETUP =
	"Team setup and Team recovery don't apply to a group whose Spaces the coordinator manages.";
export const ADOPTED_GRANT =
	"The coordinator manages this group's Spaces, so a device can't be added to a Space here.";

export interface AdoptedGroups {
	/** The groups asked about that are adopted, as far as this device can tell. */
	groups: string[];
	/** Whether every group asked about is one of them. */
	all: boolean;
}

/** A failed read turns nothing off. The server refuses the change all the same. */
export async function loadAdoptedGroups(options: { groupId?: string; signal?: AbortSignal } = {}) {
	const none: AdoptedGroups = { groups: [], all: false };
	try {
		const query = options.groupId ? `?group_id=${encodeURIComponent(options.groupId)}` : "";
		const response = await fetch(`/api/sync/adopted-groups${query}`, { signal: options.signal });
		if (!response.ok) return none;
		const body = (await response.json()) as Partial<AdoptedGroups> | null;
		if (!Array.isArray(body?.groups)) return none;
		return { groups: body.groups.map(String), all: body.all === true };
	} catch {
		return none;
	}
}

async function showRefusal(response: Response): Promise<void> {
	const body = (await response.json()) as { error?: unknown; detail?: unknown } | null;
	if (body?.error === "group_adopted" && typeof body.detail === "string")
		showGlobalNotice(body.detail, "warning");
}

/**
 * Shows the server's reason for every refused change, in one place. The screens only know their
 * own error codes, and would otherwise say that saving failed, or that they couldn't confirm it.
 */
export function installAdoptedGroupNotice(target: { fetch: typeof fetch } = window): void {
	const send = target.fetch.bind(target);
	target.fetch = async (input, init) => {
		const response = await send(input, init);
		if (response.status === 409)
			void showRefusal(response.clone()).catch(() => {
				// Not an answer of this kind. The caller reads it as usual.
			});
		return response;
	};
}
