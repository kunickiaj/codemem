/**
 * The admin's review and approval of an invited person, for the invitations of
 * `coordinator-person-invitation.ts`. Each request needs the admin secret and the signature of a
 * device in the group. Registered only for a coordinator that turned them on.
 */
import type { Context, Hono } from "hono";
import { type Fields, hasOnly, isText, serveAccessRoute } from "./coordinator-access-edit-route.js";
import type { FirstTimeTeamRequest } from "./coordinator-first-time-invitation-plan.js";
import { PERSON_INVITATION_VERSION } from "./coordinator-person-invitation.js";
import type {
	InvitedPersonApproved,
	InvitedPersonRefusal,
	InvitedPersonRequest,
	InvitedPersonReview,
	PersonInvitationReviewOperations,
} from "./coordinator-person-invitation-review.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import { rosterPreviewJson } from "./coordinator-team-roster-route.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

const PATH = "/v1/admin/groups/:group_id/person-invitations";
const MAX_BODY_BYTES = 8192;
const REVIEW_FIELDS = ["version", "team_id", "team_name"];
const APPROVE_FIELDS = [...REVIEW_FIELDS, "digest", "replaces", "admin_devices_upgraded"];

export interface PersonInvitationReviewRouteDeps extends CoordinatorSignedRouteDeps {
	/** The browser sign-in settings, or null while it can't serve invitations. */
	readonly signIn: FirstTimeTeamRequest["config"] | null;
}

/** Anything else that is refused is a state that the admin can change or review again. */
const STATUS: Record<string, 400 | 403 | 503> = {
	invalid_input: 400,
	unsupported_version: 400,
	signer_not_current: 403,
	audience_unavailable: 503,
	coordinator_clock_wrong: 503,
	review_storage_unavailable: 503,
	person_invitations_unavailable: 503,
	person_invitation_sign_in_unavailable: 503,
};

type Answer = InvitedPersonRefusal | { readonly kind: "answer"; readonly json: Fields };
const refuse = (reason: string): InvitedPersonRefusal => ({ kind: "refused", reason });
const INVALID = refuse("invalid_input");
const UNAVAILABLE = refuse("person_invitations_unavailable");

function respond(c: Context, answer: Answer): Response {
	if (answer.kind === "refused")
		return c.json({ error: answer.reason, message: answer.message }, STATUS[answer.reason] ?? 409);
	const request_nonce = c.req.header("X-Opencode-Nonce");
	return c.json({ version: PERSON_INVITATION_VERSION, ...answer.json, request_nonce });
}

const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

const reviewJson = (request: InvitedPersonRequest, shown: InvitedPersonReview): Fields => ({
	...rosterPreviewJson(shown.plan, shown.reviewedProjects),
	invitation_id: request.invitationId,
	person: shown.person,
	identity_id: shown.identityId,
	device: { name: shown.device.deviceName, short_key: shown.device.shortKey },
	team_name: shown.teamName,
	approval: shown.approval && {
		approval_id: shown.approval.approvalId,
		approved_by_device_id: shown.approval.approvedByDeviceId,
		approved_at: shown.approval.approvedAt,
		needs_approval_again: shown.approval.needsApprovalAgain,
	},
	current_scopes: shown.currentSpaces.map(({ scopeId, archived }) => ({
		scope_id: scopeId,
		archived,
	})),
	// Covers the Projects too, which the digest of a roster preview doesn't.
	digest: shown.digest,
});

const approvedJson = (approved: InvitedPersonApproved): Fields =>
	approved.kind === "added"
		? { result: "added", identity_id: approved.identityId, commit_id: approved.commitId }
		: {
				result: "waiting_for_sign_in",
				approval_id: approved.approvalId,
				expires_at: approved.expiresAt,
			};

interface Call {
	readonly operations: PersonInvitationReviewOperations;
	readonly request: InvitedPersonRequest;
	readonly body: Fields;
}

async function review({ operations, request }: Call): Promise<Answer> {
	const shown = await operations.review(request);
	return shown.kind === "refused" ? shown : { kind: "answer", json: reviewJson(request, shown) };
}

async function approve({ operations, request, body }: Call): Promise<Answer> {
	const { digest, replaces, admin_devices_upgraded: adminDevicesUpgraded } = body;
	if (!isText(digest) || !isTextOrNull(replaces) || typeof adminDevicesUpgraded !== "boolean")
		return INVALID;
	const approved = await operations.approve({ ...request, digest, replaces, adminDevicesUpgraded });
	return approved.kind === "refused" ? approved : { kind: "answer", json: approvedJson(approved) };
}

/** The Team, as the body names it, or why the body can't be used. */
function teamFrom(body: Fields, fields: readonly string[]) {
	if (body.version !== PERSON_INVITATION_VERSION) return refuse("unsupported_version");
	const { team_id: teamId, team_name: teamName } = body;
	const valid = hasOnly(body, fields) && isStrictRecipientPolicyId(teamId);
	return valid && isTextOrNull(teamName) ? { kind: "team" as const, teamId, teamName } : INVALID;
}

const serveOne = (
	c: Context,
	deps: PersonInvitationReviewRouteDeps,
	fields: readonly string[],
	answer: (call: Call) => Promise<Answer>,
) =>
	serveAccessRoute(c, deps, {
		maxBodyBytes: MAX_BODY_BYTES,
		invalid: () => respond(c, INVALID),
		unavailable: () => respond(c, UNAVAILABLE),
		answer: async ({ store, groupId, caller, body }) => {
			const team = teamFrom(body, fields);
			if (team.kind === "refused") return respond(c, team);
			const invitationId = c.req.param("invitation_id");
			if (!isStrictRecipientPolicyId(invitationId)) return respond(c, INVALID);
			if (!deps.signIn) return respond(c, refuse("person_invitation_sign_in_unavailable"));
			const operations = store.personInvitationReviews;
			if (!operations) return respond(c, UNAVAILABLE);
			const request: InvitedPersonRequest = {
				groupId,
				invitationId,
				destinationKind: "team",
				destinationId: team.teamId,
				teamName: team.teamName,
				signedBy: { deviceId: caller.device_id, publicKey: caller.public_key },
				config: deps.signIn,
			};
			return respond(c, await answer({ operations, request, body }));
		},
	});

const serveWaiting = (c: Context, deps: PersonInvitationReviewRouteDeps) =>
	serveAccessRoute(c, deps, {
		invalid: () => respond(c, INVALID),
		unavailable: () => respond(c, UNAVAILABLE),
		answer: async ({ store, groupId }) => {
			const waiting = await store.personInvitationReviews?.waiting(groupId);
			if (!waiting) return respond(c, UNAVAILABLE);
			const items = waiting.map((approval) => ({
				invitation_id: approval.invitationId,
				approval_id: approval.approvalId,
				approved_by_device_id: approval.approvedByDeviceId,
				approved_at: approval.approvedAt,
				expires_at: approval.expiresAt,
			}));
			return respond(c, { kind: "answer", json: { items } });
		},
	});

export function registerCoordinatorPersonInvitationReviewRoutes(
	app: Hono,
	deps: PersonInvitationReviewRouteDeps,
): void {
	app.get(`${PATH}/approvals`, (c) => serveWaiting(c, deps));
	app.post(`${PATH}/:invitation_id/review`, (c) => serveOne(c, deps, REVIEW_FIELDS, review));
	app.post(`${PATH}/:invitation_id/approve`, (c) => serveOne(c, deps, APPROVE_FIELDS, approve));
}
