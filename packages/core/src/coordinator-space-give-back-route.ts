import type { Hono } from "hono";
import { hasOnly, isText, projectJson } from "./coordinator-access-edit-route.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import {
	endingReasonsJson,
	INVALID,
	SPACE_AUDIENCE_PATH,
	type SpaceAnswer,
	type SpaceCall,
	serveSpaceRoute,
} from "./coordinator-space-audience-route.js";
import type { GiveBackPlan } from "./coordinator-space-give-back.js";

const PATH = `${SPACE_AUDIENCE_PATH}/give-back`;
const COMMIT_FIELDS = ["revision", "device_ids", "digest", "admin_devices_upgraded"];

const WARNING = {
	code: "access_given_back",
	message:
		"The device gets the Space's memories again, including those written while it was out. Memories that it wrote into the Space before it noticed the loss are shared with the others.",
};

const planJson = (plan: GiveBackPlan) => ({
	group_id: plan.groupId,
	scope_id: plan.scopeId,
	revision: plan.revision,
	devices: plan.devices.map((device) => ({
		device_id: device.deviceId,
		identity_id: device.identityId,
		key_fingerprint: device.keyFingerprint,
		ownership_binding_id: device.ownershipBindingId,
		reasons: endingReasonsJson(device.reasons),
	})),
	not_returnable: plan.notReturnable.map(({ deviceId, problem, teamIds }) => ({
		device_id: deviceId,
		problem,
		team_ids: teamIds,
	})),
	projects: plan.projects.map(projectJson),
	digest: plan.digest,
});

async function preview({ operations, target, body }: SpaceCall): Promise<SpaceAnswer> {
	if (!hasOnly(body, [])) return INVALID;
	const plan = await operations.previewGiveBack(target);
	if (plan.kind === "refused") return plan;
	return {
		kind: "answer",
		json: { ...planJson(plan), warnings: plan.devices.length > 0 ? [WARNING] : [] },
	};
}

async function commit({ operations, target, body, caller }: SpaceCall): Promise<SpaceAnswer> {
	const { revision, digest, device_ids: deviceIds } = body;
	const { admin_devices_upgraded: adminDevicesUpgraded } = body;
	if (!hasOnly(body, COMMIT_FIELDS) || typeof revision !== "number") return INVALID;
	if (!Array.isArray(deviceIds) || !deviceIds.every(isText)) return INVALID;
	if (!isText(digest) || typeof adminDevicesUpgraded !== "boolean") return INVALID;
	const signedBy = { deviceId: caller.device_id, publicKey: caller.public_key };
	const review = { digest, adminDevicesUpgraded, signedBy };
	const result = await operations.commitGiveBack({ ...target, revision, deviceIds, ...review });
	if (result.kind === "refused") return result;
	return {
		kind: "answer",
		json: {
			group_id: result.groupId,
			scope_id: result.scopeId,
			device_ids: result.deviceIds,
			digest: result.digest,
			commit_id: result.commitId,
		},
	};
}

/** Previews and commits giving a Space back to devices that lost it because of a Team. */
export function registerCoordinatorSpaceGiveBackRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.post(`${PATH}/preview`, (c) => serveSpaceRoute(c, deps, preview));
	app.post(PATH, (c) => serveSpaceRoute(c, deps, commit));
}
