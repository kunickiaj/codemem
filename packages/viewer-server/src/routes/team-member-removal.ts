import {
	type AdminWork,
	buildBaseUrl,
	commitTeamMemberRemoval,
	isCoordinatorAdminDevice,
	isStrictRecipientPolicyId,
	listRemovableRosterMembers,
	type OwnEntryDecision,
	previewTeamMemberRemoval,
	readCoordinatorSyncConfig,
	revokePendingTeamInvitations,
	type TeamMemberRemovalContext,
	type TeamMemberRemovalRefusal,
	type TeamMemberRemovalRejection,
	teamCoordinatorLinkConflicts,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { doAdminWork } from "./admin-work.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";

/*
 * Viewer routes for removing a person from one Team: the people to choose from, a preview that lists the
 * devices losing the Team's Projects and the Team's pending invitations, and a
 * commit bound to that preview's digest. Only an admin device can remove,
 * because the removal is recorded on the coordinator for every admin device.
 */

const BASE = "/api/sync/recipient-policy/v1/teams/:teamId/member-removals";

const STATUS: Record<TeamMemberRemovalRejection, 400 | 404 | 409 | 429 | 503> = {
	invalid_input: 400,
	team_not_found: 404,
	member_not_found: 404,
	member_unknown_here: 404,
	team_not_linked: 409,
	team_link_conflict: 409,
	team_coordinator_not_configured: 409,
	member_already_removed: 409,
	cannot_remove_yourself: 409,
	removal_preview_stale: 409,
	invitations_unavailable: 503,
	coordinator_unavailable: 503,
	rate_limited: 429,
};

export interface TeamMemberRemovalRouteOptions {
	readCoordinatorConfig?: typeof readCoordinatorSyncConfig;
	/** Coordinator calls, replaced in tests. */
	actions?: TeamMemberRemovalContext["actions"];
}

type Body = Record<string, unknown>;

/** The identifier format the policy layer and the coordinator accept. */
function isId(value: unknown): value is string {
	return isStrictRecipientPolicyId(value);
}

function previewBody(body: unknown): { identityId: string } | null {
	const data = body as Body | null;
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	if (Object.keys(data).length !== 1 || !isId(data.identityId)) return null;
	return { identityId: data.identityId };
}

const MAX_OWN_ENTRY_DECISIONS = 2000;
/** Room for the state of that many entries. */
const MAX_KEEP_REVIEW_LENGTH = 2_000_000;

/** One for each device in each Space of the preview's `ownEntries`. Core checks that they match. */
function ownEntryDecisions(value: unknown): OwnEntryDecision[] | null {
	if (!Array.isArray(value) || value.length > MAX_OWN_ENTRY_DECISIONS) return null;
	const decisions = value.map((item: Body | null) => {
		const { scopeId, deviceId, decision } = item ?? {};
		if (typeof scopeId !== "string" || typeof deviceId !== "string") return null;
		if (decision !== "take_out" && decision !== "keep") return null;
		return { scopeId, deviceId, decision } satisfies OwnEntryDecision;
	});
	return decisions.includes(null) ? null : (decisions as OwnEntryDecision[]);
}

/** The preview's own text. Without a usable one, the removal goes on and what is kept is still listed. */
const isKeepReview = (value: unknown): value is string =>
	typeof value === "string" && value.length <= MAX_KEEP_REVIEW_LENGTH;

function commitBody(body: unknown): {
	identityId: string;
	expectedDigest: string;
	revokeInvitationIds: string[];
	ownEntryDecisions: OwnEntryDecision[];
	keepReview?: string;
} | null {
	const data = body as Body | null;
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const { ownEntryDecisions: decided = [], keepReview, ...rest } = data;
	const decisions = ownEntryDecisions(decided);
	if (!decisions) return null;
	const keys = Object.keys(rest).toSorted();
	if (keys.join(",") !== "expectedDigest,identityId,revokeInvitationIds") return null;
	const { identityId, expectedDigest, revokeInvitationIds } = data;
	if (!isId(identityId) || typeof expectedDigest !== "string" || expectedDigest.length > 256)
		return null;
	if (!Array.isArray(revokeInvitationIds) || revokeInvitationIds.length > 200) return null;
	if (!revokeInvitationIds.every(isId)) return null;
	const reviewed = {
		identityId,
		expectedDigest,
		revokeInvitationIds,
		ownEntryDecisions: decisions,
	};
	return isKeepReview(keepReview) ? { ...reviewed, keepReview } : reviewed;
}

function revokeBody(body: unknown): string[] | null {
	const data = body as Body | null;
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	if (Object.keys(data).length !== 1 || !Array.isArray(data.inviteIds)) return null;
	const ids = data.inviteIds;
	return ids.length > 0 && ids.length <= 200 && ids.every(isId) ? (ids as string[]) : null;
}

/** The removal context, or null when this device cannot change other people's access. */
function removalContext(
	getStore: StoreFactory,
	options: TeamMemberRemovalRouteOptions,
	work: AdminWork,
): TeamMemberRemovalContext | null {
	const config = (options.readCoordinatorConfig ?? readCoordinatorSyncConfig)();
	if (!isCoordinatorAdminDevice(config)) return null;
	const store = getStore();
	return {
		coordinator: {
			remoteUrl: buildBaseUrl(config.syncCoordinatorUrl),
			adminSecret: config.syncCoordinatorAdminSecret,
			groupIds: config.syncCoordinatorGroups,
			timeoutS: Math.max(1, config.syncCoordinatorTimeoutS),
			work,
		},
		localIdentityId: store.actorId ?? null,
		localDeviceId: store.deviceId ?? null,
		// The daemon's signing key, which a configured CODEMEM_KEYS_DIR moves.
		signer: { dbPath: store.dbPath, keysDir: process.env.CODEMEM_KEYS_DIR?.trim() || undefined },
		actions: options.actions,
	};
}

export function teamMemberRemovalRoutes(
	getStore: StoreFactory,
	options: TeamMemberRemovalRouteOptions = {},
) {
	const app = new Hono();

	type Run = (teamId: string, body: unknown, ctx: TeamMemberRemovalContext) => Promise<unknown>;
	const handle = (c: Context, run: Run) => doAdminWork(c, (work) => respond(c, run, work));
	const respond = async (c: Context, run: Run, work: AdminWork) => {
		const ctx = removalContext(getStore, options, work);
		if (!ctx) return c.json({ error: "coordinator_admin_required" }, 403);
		const teamId = c.req.param("teamId");
		if (!isId(teamId)) return c.json({ error: "invalid_input" }, 400);
		const result = (await run(teamId, await parseViewerJsonBody(c), ctx)) as
			| { state: "rejected"; error: TeamMemberRemovalRejection }
			| { state: string };
		if (result.state === "rejected" && "error" in result) {
			const { error, accessChecked } = result as TeamMemberRemovalRefusal;
			return c.json(accessChecked ? { error, accessChecked } : { error }, STATUS[error]);
		}
		return c.json(result);
	};

	// Teams whose coordinator group is a conflict: their removals do not apply, and the Viewer warns.
	app.get("/api/sync/recipient-policy/v1/team-coordinator-link-conflicts", (c) =>
		c.json({ teamIds: teamCoordinatorLinkConflicts(getStore().db) }),
	);

	// The people whom the coordinator has in the Team, also without a record on this device.
	app.post(`${BASE}/people`, (c) =>
		handle(c, (teamId, _body, ctx) => listRemovableRosterMembers(getStore().db, { teamId }, ctx)),
	);

	app.post(`${BASE}/preview`, (c) =>
		handle(c, async (teamId, body, ctx) => {
			const input = previewBody(body);
			if (!input) return { state: "rejected", error: "invalid_input" };
			return previewTeamMemberRemoval(getStore().db, { teamId, ...input }, ctx);
		}),
	);

	app.post(`${BASE}/commit`, (c) =>
		handle(c, async (teamId, body, ctx) => {
			const input = commitBody(body);
			if (!input) return { state: "rejected", error: "invalid_input" };
			return commitTeamMemberRemoval(getStore().db, { teamId, ...input }, ctx);
		}),
	);

	// Retries invitation revokes that failed during a removal. Only pending ones are revoked.
	app.post("/api/sync/recipient-policy/v1/teams/:teamId/invitations/revoke", (c) =>
		handle(c, async (teamId, body, ctx) => {
			const inviteIds = revokeBody(body);
			if (!inviteIds) return { state: "rejected", error: "invalid_input" };
			return revokePendingTeamInvitations(getStore().db, { teamId, inviteIds }, ctx);
		}),
	);

	return app;
}
