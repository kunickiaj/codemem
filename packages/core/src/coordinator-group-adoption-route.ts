import type { Context, Hono } from "hono";
import type { RefusalExport } from "./adoption-refusal-export.js";
import { isRefusalExport } from "./adoption-refusal-export-format.js";
import {
	type AccessCall,
	type Fields,
	hasOnly,
	isFields,
	serveAccessRoute,
} from "./coordinator-access-edit-route.js";
import type { AdoptionRefusal } from "./coordinator-group-adoption-read.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";

const PATH = "/v1/admin/groups/:group_id/adoption";

/** The exports of all admin devices travel in one request. */
export const ADOPTION_REQUEST_LIMITS = { bytes: 4 * 1024 * 1024, exports: 50 } as const;

interface GroupAdoptionRouteDeps extends CoordinatorSignedRouteDeps {
	/** The coordinator's own ID, or null when its configuration doesn't name one. */
	readonly coordinatorId: string | null;
}

type Refusal = AdoptionRefusal | { readonly kind: "refused"; readonly reason: "adoption_invalid" };

const STATUS = {
	adoption_invalid: 400,
	adoption_unavailable: 503,
	adoption_too_large: 413,
	group_already_adopted: 409,
	group_partly_managed: 409,
	group_archived: 409,
	group_frozen_for_other_coordinator: 409,
	space_unusable: 409,
} as const satisfies Record<Refusal["reason"], number>;

function refuse(c: Context, refusal: Refusal): Response {
	const { reason } = refusal;
	const detail = "scopeId" in refusal ? { scope_id: refusal.scopeId } : {};
	return c.json({ error: reason, ...detail }, STATUS[reason]);
}

/** The exports, or null unless each one is from this group and from another device. */
function exportsFrom({ body, groupId }: AccessCall): readonly RefusalExport[] | null {
	const { exports: list } = body;
	if (!hasOnly(body, ["exports"]) || !Array.isArray(list)) return null;
	if (list.length > ADOPTION_REQUEST_LIMITS.exports || !list.every(isRefusalExport)) return null;
	const devices = new Set(list.map(({ deviceId }) => deviceId));
	if (devices.size !== list.length) return null;
	return list.every((exported) => exported.groupId === groupId) ? list : null;
}

/** The same data with the field names that every route uses. Its keys are all field names. */
function snakeCase(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(snakeCase);
	if (!isFields(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([name, item]) => [
			name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`),
			snakeCase(item),
		]),
	);
}

async function preview(
	c: Context,
	coordinatorId: string | null,
	call: AccessCall,
): Promise<Response> {
	const exports = exportsFrom(call);
	if (!exports) return refuse(c, { kind: "refused", reason: "adoption_invalid" });
	const { store, groupId } = call;
	const result = await store.groupAdoption?.preview({ groupId, coordinatorId, exports });
	if (!result) return refuse(c, { kind: "refused", reason: "adoption_unavailable" });
	if (result.kind === "refused") return refuse(c, result);
	return c.json({
		...(snakeCase(result.plan) as Fields),
		group_state: result.groupState,
		request_nonce: c.req.header("X-Opencode-Nonce"),
	});
}

/** Previews what the coordinator would change when it starts to manage a group's Spaces. */
export function registerCoordinatorGroupAdoptionRoutes(
	app: Hono,
	deps: GroupAdoptionRouteDeps,
): void {
	app.post(`${PATH}/preview`, (c) =>
		serveAccessRoute(c, deps, {
			maxBodyBytes: ADOPTION_REQUEST_LIMITS.bytes,
			invalid: () => refuse(c, { kind: "refused", reason: "adoption_invalid" }),
			unavailable: () => refuse(c, { kind: "refused", reason: "adoption_unavailable" }),
			answer: (call) => preview(c, deps.coordinatorId, call),
		}),
	);
}
