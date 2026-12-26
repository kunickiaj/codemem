import type { Context } from "hono";
import { GROUP_VIEW_LIMITS } from "./coordinator-group-view.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

const encoder = new TextEncoder();

/** Answers a signed request with the requester's whole access in one group, or refuses it. */
export async function groupViewResponse(
	c: Context,
	store: CoordinatorStore,
	{ requester, requestNonce }: { requester: CoordinatorEnrollment; requestNonce: string },
): Promise<Response> {
	const { group_id: groupId, device_id: deviceId, public_key: publicKey } = requester;
	const result = await store.readGroupView({ groupId, deviceId, publicKey });
	if (result.kind === "refused")
		return c.json({ error: result.error }, result.error === "group_view_too_large" ? 422 : 503);
	const body = encoder.encode(
		JSON.stringify({
			version: 1,
			request_nonce: requestNonce,
			group_id: groupId,
			device_id: deviceId,
			key_id: result.keyId,
			devices: result.devices,
			items: result.spaces,
		}),
	);
	if (body.byteLength > GROUP_VIEW_LIMITS.bytes)
		return c.json({ error: "group_view_too_large" }, 422);
	return c.body(body, 200, { "Content-Type": "application/json" });
}
