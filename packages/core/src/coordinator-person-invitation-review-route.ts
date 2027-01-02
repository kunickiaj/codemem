/**
 * The admin's review and approval of an invited person, for the invitations of
 * `coordinator-person-invitation.ts`. Each request needs the admin secret and the signature of a
 * device in the group. Registered only for a coordinator that turned them on.
 */
import type { Context, Hono } from "hono";
import {
	accessWarnings,
	type Fields,
	hasOnly,
	isText,
	projectJson,
	returnsJson,
	serveAccessRoute,
} from "./coordinator-access-edit-route.js";
import type { FirstTimeTeamRequest } from "./coordinator-first-time-invitation-plan.js";
import { PERSON_INVITATION_VERSION } from "./coordinator-person-invitation.js";
import type {
	InvitedPersonApproved,
	InvitedPersonRefusal,
	InvitedPersonRequest,
	InvitedPersonReview,
	InvitedSpaceReview,
	PersonInvitationReviewOperations,
} from "./coordinator-person-invitation-review.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import { rosterPreviewJson } from "./coordinator-team-roster-route.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

const PATH = "/v1/admin/groups/:group_id/person-invitations";
const MAX_BODY_BYTES = 8192;
/** What names the destination, in a request for either kind. */
const NAMED_FIELDS = {
	team: ["version", "team_id", "team_name"],
	// A Space request may name the devices to bring back too.
	space: ["version", "space_id", "space_name"],
};
const APPROVAL_FIELDS = ["digest", "replaces", "admin_devices_upgraded"];

export interface PersonInvitationReviewRouteDeps extends CoordinatorSignedRouteDeps {
	/** The browser sign-in settings, or null while it can't serve invitations. */
	readonly signIn: FirstTimeTeamRequest["config"] | null;
	/** Without it, a request can't name a Space, so no request reaches a Space invitation. */
	readonly spaces: boolean;
}

/** Anything else that is refused is a state that the admin can change or review again. */
const STATUS: Record<string, 400 | 403 | 503> = {
	invalid_input: 400,
	unsupported_version: 400,
	signer_not_current: 403,
	audience_invalid: 400,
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

/** What the answer for either destination holds. */
const personJson = (
	request: InvitedPersonRequest,
	shown: InvitedPersonReview | InvitedSpaceReview,
): Fields => ({
	invitation_id: request.invitationId,
	person: shown.person,
	identity_id: shown.identityId,
	device: { name: shown.device.deviceName, short_key: shown.device.shortKey },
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
	// Covers the Projects too, which the digest of a roster or audience preview doesn't.
	digest: shown.digest,
});

const teamReviewJson = (request: InvitedPersonRequest, shown: InvitedPersonReview): Fields => ({
	...rosterPreviewJson(shown.plan, shown.reviewedProjects),
	...personJson(request, shown),
	team_name: shown.teamName,
});

const spaceReviewJson = (request: InvitedPersonRequest, shown: InvitedSpaceReview): Fields => {
	const { plan } = shown;
	return {
		...personJson(request, shown),
		group_id: plan.groupId,
		space_id: plan.scopeId,
		space_name: shown.spaceName,
		email: shown.email,
		account_name: shown.accountName,
		scopes: [
			{
				scope_id: plan.scopeId,
				gains: plan.gains,
				loses: plan.loses,
				unchanged: plan.unchanged,
				stays_removed: plan.staysRemoved,
				without_access: plan.withoutAccess,
				...returnsJson(plan),
			},
		],
		projects: [{ scope_id: plan.scopeId, projects: shown.reviewedProjects.map(projectJson) }],
		devices: shown.devices.map(({ deviceId, name, access }) => ({
			device_id: deviceId,
			name,
			access,
		})),
		team_removals: shown.teamRemovals.map(({ teamId, removedAt }) => ({
			team_id: teamId,
			removed_at: removedAt,
		})),
		warnings: accessWarnings([plan]),
		needs_upgrade_confirmation: plan.needsUpgradeConfirmation,
		batch_ms: plan.batchMs,
	};
};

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
	if (shown.kind === "refused") return shown;
	const json =
		shown.kind === "space_review"
			? spaceReviewJson(request, shown)
			: teamReviewJson(request, shown);
	return { kind: "answer", json };
}

async function approve({ operations, request, body }: Call): Promise<Answer> {
	const { digest, replaces, admin_devices_upgraded: adminDevicesUpgraded } = body;
	if (!isText(digest) || !isTextOrNull(replaces) || typeof adminDevicesUpgraded !== "boolean")
		return INVALID;
	const approved = await operations.approve({ ...request, digest, replaces, adminDevicesUpgraded });
	return approved.kind === "refused" ? approved : { kind: "answer", json: approvedJson(approved) };
}

type Destination = Pick<
	InvitedPersonRequest,
	"destinationKind" | "destinationId" | "teamName" | "spaceName" | "returning"
>;

const isDeviceList = (value: unknown): value is string[] | undefined =>
	value === undefined || (Array.isArray(value) && value.every(isText));

function spaceFrom(body: Fields): Destination | null {
	const { space_id: destinationId, space_name: spaceName, returning } = body;
	if (!isStrictRecipientPolicyId(destinationId) || !isTextOrNull(spaceName)) return null;
	if (!isDeviceList(returning)) return null;
	const named = { destinationKind: "space" as const, destinationId, teamName: null, spaceName };
	return returning ? { ...named, returning } : named;
}

function teamFrom(body: Fields): Destination | null {
	const { team_id: destinationId, team_name: teamName } = body;
	if (!isStrictRecipientPolicyId(destinationId) || !isTextOrNull(teamName)) return null;
	return { destinationKind: "team", destinationId, teamName };
}

/** The Team or Space that the body names, or why the body can't be used. */
function destinationFrom(body: Fields, more: readonly string[], spaces: boolean) {
	if (body.version !== PERSON_INVITATION_VERSION) return refuse("unsupported_version");
	const kind = spaces && Object.hasOwn(body, "space_id") ? "space" : "team";
	const { returning: _returning, ...others } = body;
	const fields = kind === "space" ? others : body;
	if (!hasOnly(fields, [...NAMED_FIELDS[kind], ...more])) return INVALID;
	const named = kind === "space" ? spaceFrom(body) : teamFrom(body);
	return named ? { kind: "named" as const, named } : INVALID;
}

const serveOne = (
	c: Context,
	deps: PersonInvitationReviewRouteDeps,
	more: readonly string[],
	answer: (call: Call) => Promise<Answer>,
) =>
	serveAccessRoute(c, deps, {
		maxBodyBytes: MAX_BODY_BYTES,
		invalid: () => respond(c, INVALID),
		unavailable: () => respond(c, UNAVAILABLE),
		answer: async ({ store, groupId, caller, body }) => {
			const destination = destinationFrom(body, more, deps.spaces);
			if (destination.kind === "refused") return respond(c, destination);
			const invitationId = c.req.param("invitation_id");
			if (!isStrictRecipientPolicyId(invitationId)) return respond(c, INVALID);
			if (!deps.signIn) return respond(c, refuse("person_invitation_sign_in_unavailable"));
			const operations = store.personInvitationReviews;
			if (!operations) return respond(c, UNAVAILABLE);
			const request: InvitedPersonRequest = {
				groupId,
				invitationId,
				...destination.named,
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
			// A device takes this list as the offer of email invitations, which need sign-in.
			if (!deps.signIn) return respond(c, refuse("person_invitation_sign_in_unavailable"));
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
	app.post(`${PATH}/:invitation_id/review`, (c) => serveOne(c, deps, [], review));
	app.post(`${PATH}/:invitation_id/approve`, (c) => serveOne(c, deps, APPROVAL_FIELDS, approve));
}
