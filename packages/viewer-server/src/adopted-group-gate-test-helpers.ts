const GROUP_STATE_PATH = /\/v1\/admin\/groups\/[^/]+\/scopes$/u;

/**
 * For tests with a made-up coordinator: answers the Viewer's question about a group's state with
 * "not adopted", and passes every other request on.
 */
export function answeringGroupState(rest: typeof fetch): typeof fetch {
	return async (input, init) =>
		GROUP_STATE_PATH.test(String(input)) && (init?.method ?? "GET") === "GET"
			? Response.json({ items: [], group_access: "open" })
			: rest(input, init);
}
