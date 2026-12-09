import {
	commitTeamDeviceDecision,
	isCoordinatorAdminDevice,
	isStrictRecipientPolicyId,
	listTeamReviewDevices,
	readCoordinatorSyncConfig,
	serializeRecipientPolicyTeamMutation,
	type TeamDeviceReviewRejection,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";

/*
 * Viewer routes for reviewing which of a set-up Team's member devices receive
 * its Projects: a listing, and one include or exclude decision at a time. Only
 * an admin device reviews, as it is the device that changes other devices'
 * access. Decisions for one Team are serialized with its other policy writes.
 */

const BASE = "/api/sync/recipient-policy/v1/teams/:teamId/devices";

const STATUS: Record<TeamDeviceReviewRejection | "invalid_input", 400 | 404 | 409> = {
	invalid_input: 400,
	team_not_found: 404,
	device_not_found: 404,
	team_not_reviewable: 409,
	device_assignment_changed: 409,
	device_left_out_by_recovery: 409,
	device_excluded_by_setup: 409,
};

export interface TeamDeviceReviewRouteOptions {
	readCoordinatorConfig?: typeof readCoordinatorSyncConfig;
}

function decisionBody(
	body: unknown,
): { decision: "included" | "excluded"; assignmentVersion: number } | null {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const data = body as Record<string, unknown>;
	if (Object.keys(data).toSorted().join(",") !== "assignmentVersion,decision") return null;
	const { decision, assignmentVersion } = data;
	if (decision !== "included" && decision !== "excluded") return null;
	if (!Number.isSafeInteger(assignmentVersion) || (assignmentVersion as number) < 0) return null;
	return { decision, assignmentVersion: assignmentVersion as number };
}

export function teamDeviceReviewRoutes(
	getStore: StoreFactory,
	options: TeamDeviceReviewRouteOptions = {},
) {
	const app = new Hono();
	const isAdmin = () => {
		try {
			return isCoordinatorAdminDevice(
				(options.readCoordinatorConfig ?? readCoordinatorSyncConfig)(),
			);
		} catch {
			return false;
		}
	};
	const rejected = (c: Context, error: TeamDeviceReviewRejection | "invalid_input") =>
		c.json({ error }, STATUS[error]);

	app.get(BASE, (c) => {
		if (!isAdmin()) return c.json({ error: "coordinator_admin_required" }, 403);
		const teamId = c.req.param("teamId");
		if (!isStrictRecipientPolicyId(teamId)) return rejected(c, "invalid_input");
		const listing = listTeamReviewDevices(getStore().db, teamId);
		if (listing.state === "rejected") return rejected(c, listing.error);
		return c.json(listing);
	});

	app.post(`${BASE}/:deviceId/decision`, async (c) => {
		if (!isAdmin()) return c.json({ error: "coordinator_admin_required" }, 403);
		const teamId = c.req.param("teamId");
		const deviceId = c.req.param("deviceId");
		const input = decisionBody(await parseViewerJsonBody(c));
		if (!isStrictRecipientPolicyId(teamId) || !isStrictRecipientPolicyId(deviceId) || !input)
			return rejected(c, "invalid_input");
		const store = getStore();
		const result = await serializeRecipientPolicyTeamMutation(store.db, teamId, async () =>
			// The admin check runs again inside the Team's queue, after any wait.
			isAdmin() ? commitTeamDeviceDecision(store.db, { teamId, deviceId, ...input }) : null,
		);
		if (!result) return c.json({ error: "coordinator_admin_required" }, 403);
		if (result.state === "rejected") return rejected(c, result.error);
		return c.json(result);
	});

	return app;
}
