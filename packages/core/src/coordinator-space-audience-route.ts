import type { Context, Hono } from "hono";
import {
	accessWarnings,
	accountChangedJson,
	type Fields,
	hasOnly,
	isFields,
	isText,
	lostAccessJson,
	needsReviewJson,
	projectJson,
	projectsFrom,
	serveAccessRoute,
} from "./coordinator-access-edit-route.js";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import type { AudienceCommitRefusal } from "./coordinator-space-audience-commit.js";
import type {
	AudienceEdit,
	AudiencePlan,
	NamedTeam,
	SpaceAudience,
	SpaceTarget,
} from "./coordinator-space-audience-plan.js";
import type { EndingReason } from "./coordinator-space-endings.js";
import type { GiveBackRefusal } from "./coordinator-space-give-back.js";
import type { ReturningDevice } from "./coordinator-space-returns.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

export const SPACE_AUDIENCE_PATH = "/v1/admin/groups/:group_id/scopes/:scope_id/audience";

type Operations = NonNullable<CoordinatorStore["spaceAudiences"]>;

/** An audience save has to name the reviewed Projects. */
const UPDATE_REQUIRED = { kind: "refused", reason: "codemem_update_required" } as const;
type Refusal = AudienceCommitRefusal | GiveBackRefusal | typeof UPDATE_REQUIRED;

const REFUSAL_STATUS = {
	audience_invalid: 400,
	audience_unavailable: 503,
	group_not_adopted: 409,
	space_not_found: 404,
	audience_revision_conflict: 409,
	audience_too_large: 413,
	audience_evidence_incomplete: 409,
	audience_plan_changed: 409,
	audience_projects_changed: 409,
	codemem_update_required: 409,
	upgrade_confirmation_required: 409,
	signer_not_current: 403,
	coordinator_clock_wrong: 503,
	device_not_returnable: 409,
} as const satisfies Record<Refusal["reason"], number>;

/** Checks the form only. The store decides whether the values make sense. */
function entryFrom(value: unknown): CoordinatorAudienceEntry | null {
	if (!isFields(value)) return null;
	const fields = value;
	const { kind, identity_id: identityId, team_id: teamId } = fields;
	if (kind === "identity" && hasOnly(fields, ["kind", "identity_id"]) && isText(identityId))
		return { kind, identityId };
	if (kind === "team" && hasOnly(fields, ["kind", "team_id"]) && isText(teamId))
		return { kind, teamId };
	const names = ["kind", "device_id", "key_fingerprint", "ownership_binding_id"];
	if (kind !== "device" || !hasOnly(fields, names)) return null;
	const { device_id: deviceId, key_fingerprint: keyFingerprint } = fields;
	const { ownership_binding_id: ownershipBindingId } = fields;
	if (!isText(deviceId) || !isText(keyFingerprint)) return null;
	if (ownershipBindingId !== null && !isText(ownershipBindingId)) return null;
	return { kind, deviceId, keyFingerprint, ownershipBindingId };
}

function editFrom(fields: Fields, target: SpaceTarget): AudienceEdit | null {
	const { revision, entries: list, returning_devices: returning } = fields;
	if (typeof revision !== "number" || !Array.isArray(list)) return null;
	const entries = list.map(entryFrom).filter((entry) => entry !== null);
	if (entries.length !== list.length) return null;
	if (!("returning_devices" in fields)) return { ...target, revision, entries };
	if (!Array.isArray(returning) || !returning.every(isText)) return null;
	return { ...target, revision, entries, returning };
}

const EDIT_FIELDS = ["revision", "entries"];
const COMMIT_FIELDS = [...EDIT_FIELDS, "digest", "admin_devices_upgraded"];
const PROJECT_COMMIT_FIELDS = [...COMMIT_FIELDS, "reviewed_projects"];

/** Whether the request has these fields. A client that knows returns also sends the devices. */
const hasEditFields = ({ returning_devices: _returning, ...fields }: Fields, names: string[]) =>
	hasOnly(fields, names);

function entryJson(entry: CoordinatorAudienceEntry) {
	switch (entry.kind) {
		case "device":
			return {
				kind: entry.kind,
				device_id: entry.deviceId,
				key_fingerprint: entry.keyFingerprint,
				ownership_binding_id: entry.ownershipBindingId,
			};
		case "identity":
			return { kind: entry.kind, identity_id: entry.identityId };
		case "team":
			return { kind: entry.kind, team_id: entry.teamId };
	}
}

const headerJson = (audience: Pick<SpaceAudience, "revision" | "entries"> & SpaceTarget) => ({
	group_id: audience.groupId,
	scope_id: audience.scopeId,
	revision: audience.revision,
	entries: audience.entries.map(entryJson),
});

const audienceJson = (audience: SpaceAudience) => ({
	...headerJson(audience),
	coordinator_id: audience.coordinatorId,
	members: audience.members.map(({ deviceId, status, current }) => ({
		device_id: deviceId,
		status,
		current,
	})),
	devices: audience.devices.map((device) => ({
		device_id: device.deviceId,
		enabled: device.enabled === 1,
		key_fingerprint: device.keyFingerprint,
		ownership_binding_id: device.ownershipBindingId,
	})),
	needs_review: audience.needsReview && needsReviewJson(audience.needsReview),
	needs_review_problem: audience.reviewProblem && {
		problem: audience.reviewProblem.problem,
		subject_id: audience.reviewProblem.subjectId,
	},
});

/** What a Team decided when it ended a device's access. */
export const endingReasonsJson = (reasons: readonly EndingReason[]) =>
	reasons.map(({ teamId, reason }) => ({ team_id: teamId, problem: reason }));

const returningJson = (device: ReturningDevice) => ({
	device_id: device.deviceId,
	identity_id: device.identityId,
	owner_identity_id: device.ownerIdentityId,
	key_fingerprint: device.keyFingerprint,
	ownership_binding_id: device.ownershipBindingId,
	ended_at: device.endedAt,
	recorded_as: device.recordedAs,
	reasons: device.reasons.map(({ entryKind, entryId, reason }) => ({
		entry_kind: entryKind,
		entry_id: entryId,
		problem: reason,
	})),
	earlier_key_fingerprint: device.earlierKeyFingerprint,
	removal: device.removal && {
		removed_at: device.removal.removedAt,
		lifted_at: device.removal.liftedAt,
	},
	team_removals: device.teamRemovals.map(({ teamId, identityId, removedAt }) => ({
		team_id: teamId,
		identity_id: identityId,
		removed_at: removedAt,
	})),
});

/** Only for a client that knows returns. */
const returnsJson = ({ returning, canReturn }: Pick<AudiencePlan, "returning" | "canReturn">) =>
	returning && {
		returning: returning.map(returningJson),
		can_return: canReturn?.map(returningJson) ?? [],
	};

const planJson = (plan: Omit<AudiencePlan, "kind">) => ({
	...headerJson(plan),
	gains: plan.gains,
	loses: plan.loses,
	lost_access: lostAccessJson(plan.lostAccess),
	unchanged: plan.unchanged,
	stays_removed: plan.staysRemoved,
	without_access: plan.withoutAccess,
	denied_for_good: plan.deniedForGood,
	becomes_permanent: plan.becomesPermanent.map(({ deviceId, reasons }) => ({
		device_id: deviceId,
		reasons: endingReasonsJson(reasons),
	})),
	account_changed: accountChangedJson(plan.accountChanged),
	...returnsJson(plan),
	digest: plan.digest,
});

const teamJson = ({ teamId, roster }: NamedTeam) => ({
	team_id: teamId,
	roster: roster && {
		device_mode: roster.deviceMode,
		member_identity_ids: roster.memberIdentityIds,
		removed_identity_ids: roster.removedIdentityIds,
		device_choices: roster.deviceChoices.map((choice) => ({
			device_id: choice.deviceId,
			ownership_binding_id: choice.ownershipBindingId,
			key_fingerprint: choice.keyFingerprint,
			decision: choice.decision,
		})),
	},
});

export type SpaceAnswer = Refusal | { kind: "answer"; json: Fields };
export interface SpaceCall {
	readonly operations: Operations;
	readonly target: SpaceTarget;
	readonly caller: CoordinatorEnrollment;
	readonly body: Fields;
}

export const INVALID = { kind: "refused", reason: "audience_invalid" } as const;
const UNAVAILABLE = { kind: "refused", reason: "audience_unavailable" } as const;

async function read({ operations, target }: SpaceCall): Promise<SpaceAnswer> {
	const audience = await operations.read(target);
	if (audience.kind === "refused") return audience;
	return { kind: "answer", json: audienceJson(audience) };
}

async function preview({ operations, target, body }: SpaceCall): Promise<SpaceAnswer> {
	const edit = hasEditFields(body, EDIT_FIELDS) ? editFrom(body, target) : null;
	if (!edit) return INVALID;
	const result = await operations.preview(edit);
	if (result.kind === "refused") return result;
	const { batchMs: batch_ms, needsUpgradeConfirmation: needs_upgrade_confirmation } = result;
	const projects = await operations.filedProjects(target);
	return {
		kind: "answer",
		json: {
			...planJson(result),
			// The digest covers these. A client can tell by the field that a save checks them.
			teams: result.teams.map(teamJson),
			// Outside the digest: a save checks this list by itself.
			projects: projects.map(projectJson),
			warnings: accessWarnings([result]),
			needs_upgrade_confirmation,
			batch_ms,
		},
	};
}

/** The edit and what the admin reviewed of it, or null when a field has another form. */
function commitFrom(fields: Fields, target: SpaceTarget) {
	const edit = editFrom(fields, target);
	const { digest, admin_devices_upgraded: adminDevicesUpgraded } = fields;
	if (!edit || !isText(digest) || typeof adminDevicesUpgraded !== "boolean") return null;
	return { ...edit, digest, adminDevicesUpgraded };
}

/** The earlier save, which names no Projects. It writes nothing. */
async function commit({ body, target }: SpaceCall): Promise<SpaceAnswer> {
	const wellFormed = hasOnly(body, COMMIT_FIELDS) && commitFrom(body, target);
	return wellFormed ? UPDATE_REQUIRED : INVALID;
}

/** Writes only while the Space's Project records are the reviewed ones. */
async function commitWithProjects({
	operations,
	target,
	body,
	caller,
}: SpaceCall): Promise<SpaceAnswer> {
	const request = hasEditFields(body, PROJECT_COMMIT_FIELDS) ? commitFrom(body, target) : null;
	const reviewedProjects = projectsFrom(body.reviewed_projects);
	if (!request || !reviewedProjects) return INVALID;
	const signedBy = { deviceId: caller.device_id, publicKey: caller.public_key };
	const result = await operations.commit({ ...request, reviewedProjects, signedBy });
	if (result.kind === "refused") return result;
	return { kind: "answer", json: { ...planJson(result), commit_id: result.commitId } };
}

function respond(c: Context, answer: SpaceAnswer): Response {
	if (answer.kind === "answer")
		return c.json({ ...answer.json, request_nonce: c.req.header("X-Opencode-Nonce") });
	const { reason } = answer;
	const detail =
		"problem" in answer || "subjectId" in answer
			? { problem: answer.problem, subject_id: answer.subjectId ?? null }
			: {};
	return c.json({ error: reason, ...detail }, REFUSAL_STATUS[reason]);
}

export const serveSpaceRoute = (
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	answer: (call: SpaceCall) => Promise<SpaceAnswer>,
) =>
	serveAccessRoute(c, deps, {
		invalid: () => respond(c, INVALID),
		unavailable: () => respond(c, UNAVAILABLE),
		answer: async ({ store, groupId, caller, body }) => {
			const operations = store.spaceAudiences;
			if (!operations) return respond(c, UNAVAILABLE);
			const target = { groupId, scopeId: String(c.req.param("scope_id") ?? "") };
			return respond(c, await answer({ operations, target, caller, body }));
		},
	});

/** Reads, previews and commits the audience of a Space in an adopted group. */
export function registerCoordinatorSpaceAudienceRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.get(SPACE_AUDIENCE_PATH, (c) => serveSpaceRoute(c, deps, read));
	app.post(`${SPACE_AUDIENCE_PATH}/preview`, (c) => serveSpaceRoute(c, deps, preview));
	app.post(SPACE_AUDIENCE_PATH, (c) => serveSpaceRoute(c, deps, commit));
	// Its own path, so a coordinator without the check answers 404 instead of writing without it.
	app.post(`${SPACE_AUDIENCE_PATH}/reviewed-projects`, (c) =>
		serveSpaceRoute(c, deps, commitWithProjects),
	);
}
