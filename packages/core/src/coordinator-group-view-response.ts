import type { Context } from "hono";
import { GROUP_VIEW_LIMITS } from "./coordinator-group-view.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";

/** A view costs far more than one member list, so a device gets fewer of them per minute. */
export const GROUP_VIEWS_PER_DEVICE = 12;
/** The largest views take tens of megabytes to build, and a Worker has 128 MB in total. */
export const GROUP_VIEWS_AT_ONCE = 2;
/** A Worker can drop a request without running its cleanup, so a place frees itself. */
export const GROUP_VIEW_PLACE_MS = 30_000;

const encoder = new TextEncoder();
/** When each view that is being built gives up its place. Shared, as the memory is. */
const places = new Map<symbol, number>();

function takePlace(now: number): symbol | null {
	for (const [place, until] of places) if (until <= now) places.delete(place);
	if (places.size >= GROUP_VIEWS_AT_ONCE) return null;
	const place = Symbol("group view");
	places.set(place, now + GROUP_VIEW_PLACE_MS);
	return place;
}

function rateLimited(c: Context, retryAfterS: number): Response {
	c.header("Retry-After", String(retryAfterS));
	return c.json({ error: "rate_limited", retry_after_s: retryAfterS }, 429);
}

interface GroupViewRequest {
	/** The enrollment that the request's signature was verified against. */
	requester: CoordinatorEnrollment;
	requestNonce: string;
	limiter: InMemoryRequestRateLimiter;
}

/** Answers a signed request with the requester's whole access in one group, or refuses it. */
export async function groupViewResponse(
	c: Context,
	store: CoordinatorStore,
	request: GroupViewRequest,
): Promise<Response> {
	const { group_id: groupId, device_id: deviceId } = request.requester;
	const device = JSON.stringify([groupId, deviceId]);
	const allowed = request.limiter.check(`GET:group-view:${device}`, GROUP_VIEWS_PER_DEVICE);
	if (!allowed.allowed) return rateLimited(c, allowed.retryAfterS);
	const place = takePlace(Date.now());
	if (!place) return rateLimited(c, 1);
	try {
		return await buildResponse(c, store, request);
	} finally {
		places.delete(place);
	}
}

async function buildResponse(
	c: Context,
	store: CoordinatorStore,
	{ requester, requestNonce }: GroupViewRequest,
): Promise<Response> {
	const result = await store.readGroupView(requester);
	if (result.kind === "refused")
		return c.json({ error: result.error }, result.error === "group_view_too_large" ? 422 : 503);
	const body = encoder.encode(
		JSON.stringify({
			version: 1,
			request_nonce: requestNonce,
			group_id: requester.group_id,
			device_id: requester.device_id,
			key_id: result.keyId,
			devices: result.devices,
			items: result.spaces,
		}),
	);
	if (body.byteLength > GROUP_VIEW_LIMITS.answerBytes)
		return c.json({ error: "group_view_too_large" }, 422);
	return c.body(body, 200, { "Content-Type": "application/json" });
}
