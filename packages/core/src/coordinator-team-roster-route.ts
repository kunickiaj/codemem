import type { Context, Hono } from "hono";
import {
	type AccessCall,
	accessWarnings,
	accountChangedJson,
	type Fields,
	hasEditFields,
	hasOnly,
	isFields,
	isText,
	lostAccessJson,
	needsReviewJson,
	projectJson,
	projectsFrom,
	returnsJson,
	serveAccessRoute,
} from "./coordinator-access-edit-route.js";
import type { SpaceFiledProjects } from "./coordinator-filed-projects.js";
import type { CoordinatorSignedRouteDeps } from "./coordinator-signed-route.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import type {
	TeamRosterCommitRefusal,
	TeamRosterEditOperations,
} from "./coordinator-team-roster-commit.js";
import type {
	SpaceReturn,
	TeamRosterEdit,
	TeamRosterPlan,
	TeamRosterView,
	TeamTarget,
} from "./coordinator-team-roster-plan.js";

const PATH = "/v1/admin/groups/:group_id/teams/:team_id/roster";

type Choice = TeamRosterContents["deviceChoices"][number];

/** A roster save has to name the reviewed Projects. */
const UPDATE_REQUIRED = { kind: "refused", reason: "codemem_update_required" } as const;
type Refusal = TeamRosterCommitRefusal | typeof UPDATE_REQUIRED;

const REFUSAL_STATUS = {
	roster_invalid: 400,
	audience_unavailable: 503,
	group_not_adopted: 409,
	team_not_found: 404,
	roster_revision_conflict: 409,
	member_removed: 409,
	member_not_removed: 409,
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
function choiceFrom(value: unknown): Choice | null {
	const names = ["device_id", "ownership_binding_id", "key_fingerprint", "decision"];
	if (!isFields(value) || !hasOnly(value, names)) return null;
	const { device_id: deviceId, ownership_binding_id: ownershipBindingId, decision } = value;
	const { key_fingerprint: keyFingerprint } = value;
	if (!isText(deviceId) || !isText(ownershipBindingId) || !isText(keyFingerprint)) return null;
	if (decision !== "included" && decision !== "excluded") return null;
	return { deviceId, ownershipBindingId, keyFingerprint, decision };
}

function returnFrom(value: unknown): SpaceReturn | null {
	if (!isFields(value) || !hasOnly(value, ["scope_id", "device_id"])) return null;
	const { scope_id: scopeId, device_id: deviceId } = value;
	return isText(scopeId) && isText(deviceId) ? { scopeId, deviceId } : null;
}

function returnsFrom(value: unknown): SpaceReturn[] | null {
	if (!Array.isArray(value)) return null;
	const pairs = value.map(returnFrom).filter((pair) => pair !== null);
	return pairs.length === value.length ? pairs : null;
}

function editFrom(fields: Fields, target: TeamTarget): TeamRosterEdit | null {
	const { revision, device_mode: deviceMode, member_identity_ids: people } = fields;
	const { device_choices: list } = fields;
	if (typeof revision !== "number" || !Array.isArray(people) || !Array.isArray(list)) return null;
	if (deviceMode !== "person_all_devices" && deviceMode !== "reviewed_allowlist") return null;
	const deviceChoices = list.map(choiceFrom).filter((choice) => choice !== null);
	if (!people.every(isText) || deviceChoices.length !== list.length) return null;
	const contents: TeamRosterContents = { deviceMode, memberIdentityIds: people, deviceChoices };
	if (!("returning_devices" in fields)) return { ...target, revision, contents };
	const returning = returnsFrom(fields.returning_devices);
	return returning && { ...target, revision, contents, returning };
}

function spaceProjectsFrom(value: unknown): SpaceFiledProjects | null {
	if (!isFields(value) || !hasOnly(value, ["scope_id", "projects"])) return null;
	const projects = projectsFrom(value.projects);
	return isText(value.scope_id) && projects ? { scopeId: value.scope_id, projects } : null;
}

function reviewedProjectsFrom(value: unknown): SpaceFiledProjects[] | null {
	if (!Array.isArray(value)) return null;
	const spaces = value.map(spaceProjectsFrom).filter((space) => space !== null);
	return spaces.length === value.length ? spaces : null;
}

const spaceProjectsJson = ({ scopeId, projects }: SpaceFiledProjects) => ({
	scope_id: scopeId,
	projects: projects.map(projectJson),
});

const PEOPLE_STAY = {
	code: "people_leave_only_by_removal",
	message:
		"A person added to a Team can leave it only when their removal from the Team is recorded. After that, a roster edit can't add the person again.",
};

const EDIT_FIELDS = ["revision", "device_mode", "member_identity_ids", "device_choices"];
const COMMIT_FIELDS = [...EDIT_FIELDS, "digest", "admin_devices_upgraded"];
const PROJECT_COMMIT_FIELDS = [...COMMIT_FIELDS, "reviewed_projects"];

const contentsJson = (contents: TeamRosterContents) => ({
	device_mode: contents.deviceMode,
	member_identity_ids: contents.memberIdentityIds,
	device_choices: contents.deviceChoices.map((choice) => ({
		device_id: choice.deviceId,
		ownership_binding_id: choice.ownershipBindingId,
		key_fingerprint: choice.keyFingerprint,
		decision: choice.decision,
	})),
});

const headerJson = (roster: TeamTarget & { readonly revision: number }) => ({
	group_id: roster.groupId,
	team_id: roster.teamId,
	revision: roster.revision,
});

const NO_ROSTER = { device_mode: null, member_identity_ids: [], device_choices: [] };

const rosterJson = (roster: TeamRosterView) => ({
	...headerJson(roster),
	...(roster.contents ? contentsJson(roster.contents) : NO_ROSTER),
	coordinator_id: roster.coordinatorId,
	removed_identity_ids: roster.removedIdentityIds,
	scope_ids: roster.scopeIds,
	devices: roster.devices.map((device) => ({
		device_id: device.deviceId,
		identity_id: device.identityId,
		enabled: device.enabled === 1,
		key_fingerprint: device.keyFingerprint,
		ownership_binding_id: device.ownershipBindingId,
	})),
});

const planJson = (plan: Omit<TeamRosterPlan, "kind">) => ({
	...headerJson(plan),
	...contentsJson(plan.contents),
	added_identity_ids: plan.addedIdentityIds,
	scopes: plan.spaces.map((space) => ({
		scope_id: space.scopeId,
		gains: space.gains,
		loses: space.loses,
		lost_access: lostAccessJson(space.lostAccess),
		unchanged: space.unchanged,
		stays_removed: space.staysRemoved,
		needs_review: needsReviewJson(space.needsReview),
		account_changed: accountChangedJson(space.accountChanged),
		...returnsJson(space),
	})),
	archived_scope_ids: plan.archivedScopeIds,
	digest: plan.digest,
});

/** Everything that a preview shows of a roster change. Its digest leaves out the Projects. */
export const rosterPreviewJson = (
	plan: Omit<TeamRosterPlan, "kind">,
	projects: readonly SpaceFiledProjects[],
) => ({
	...planJson(plan),
	// Outside the digest: a save checks these lists by themselves.
	projects: projects.map(spaceProjectsJson),
	warnings: [
		...accessWarnings(plan.spaces),
		...(plan.addedIdentityIds.length > 0 ? [PEOPLE_STAY] : []),
	],
	needs_upgrade_confirmation: plan.needsUpgradeConfirmation,
	batch_ms: plan.batchMs,
});

type Answer = Refusal | { kind: "answer"; json: Fields };
interface Call extends Pick<AccessCall, "caller" | "body"> {
	readonly operations: TeamRosterEditOperations;
	readonly target: TeamTarget;
}

const INVALID = { kind: "refused", reason: "roster_invalid" } as const;
const UNAVAILABLE = { kind: "refused", reason: "audience_unavailable" } as const;

async function read({ operations, target }: Call): Promise<Answer> {
	const roster = await operations.read(target);
	return roster.kind === "refused" ? roster : { kind: "answer", json: rosterJson(roster) };
}

async function preview({ operations, target, body }: Call): Promise<Answer> {
	const edit = hasEditFields(body, EDIT_FIELDS) ? editFrom(body, target) : null;
	if (!edit) return INVALID;
	const result = await operations.preview(edit);
	if (result.kind === "refused") return result;
	const projects = await operations.filedProjects(
		target.groupId,
		result.spaces.map(({ scopeId }) => scopeId),
	);
	return { kind: "answer", json: rosterPreviewJson(result, projects) };
}

/** The edit and what the admin reviewed of it, or null when a field has another form. */
function commitFrom(fields: Fields, target: TeamTarget) {
	const edit = editFrom(fields, target);
	const { digest, admin_devices_upgraded: adminDevicesUpgraded } = fields;
	if (!edit || !isText(digest) || typeof adminDevicesUpgraded !== "boolean") return null;
	return { ...edit, digest, adminDevicesUpgraded };
}

/** The earlier save, which names no Projects. It writes nothing. */
async function commit({ body, target }: Call): Promise<Answer> {
	const wellFormed = hasOnly(body, COMMIT_FIELDS) && commitFrom(body, target);
	return wellFormed ? UPDATE_REQUIRED : INVALID;
}

/** Writes only while each Space's Project records are the reviewed ones. */
async function commitWithProjects({ operations, target, body, caller }: Call): Promise<Answer> {
	const request = hasEditFields(body, PROJECT_COMMIT_FIELDS) ? commitFrom(body, target) : null;
	const reviewedProjects = reviewedProjectsFrom(body.reviewed_projects);
	if (!request || !reviewedProjects) return INVALID;
	const signedBy = { deviceId: caller.device_id, publicKey: caller.public_key };
	const result = await operations.commit({ ...request, reviewedProjects, signedBy });
	if (result.kind === "refused") return result;
	return { kind: "answer", json: { ...planJson(result), commit_id: result.commitId } };
}

function refusalJson(refusal: Refusal) {
	const { reason, scopeId, problem, subjectId, spaces, changes } = {
		scopeId: undefined,
		problem: undefined,
		subjectId: undefined,
		spaces: undefined,
		changes: undefined,
		...refusal,
	};
	// JSON leaves out what is undefined.
	return { error: reason, scope_id: scopeId, problem, subject_id: subjectId, spaces, changes };
}

function respond(c: Context, answer: Answer): Response {
	if (answer.kind === "answer")
		return c.json({ ...answer.json, request_nonce: c.req.header("X-Opencode-Nonce") });
	return c.json(refusalJson(answer), REFUSAL_STATUS[answer.reason]);
}

const serve = (
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	answer: (call: Call) => Promise<Answer>,
) =>
	serveAccessRoute(c, deps, {
		invalid: () => respond(c, INVALID),
		unavailable: () => respond(c, UNAVAILABLE),
		answer: async ({ store, groupId, caller, body }) => {
			const operations = store.teamRosters;
			if (!operations) return respond(c, UNAVAILABLE);
			const target = { groupId, teamId: String(c.req.param("team_id") ?? "") };
			return respond(c, await answer({ operations, target, caller, body }));
		},
	});

/** Reads, previews and commits the roster of a Team in an adopted group. */
export function registerCoordinatorTeamRosterRoutes(
	app: Hono,
	deps: CoordinatorSignedRouteDeps,
): void {
	app.get(PATH, (c) => serve(c, deps, read));
	app.post(`${PATH}/preview`, (c) => serve(c, deps, preview));
	app.post(PATH, (c) => serve(c, deps, commit));
	// Its own path, so a coordinator without the check answers 404 instead of writing without it.
	app.post(`${PATH}/reviewed-projects`, (c) => serve(c, deps, commitWithProjects));
}
