/**
 * Reads, previews and commits who a Space admits and who is on a Team's roster, in a group that
 * manages its Spaces on the coordinator. Every answer is checked against what was asked.
 */

import type {
	AccessLoss,
	AudienceMember,
	CoordinatorAudienceEntry,
	MissingReview,
} from "./coordinator-audience-derivation.js";
import type { ChangedAccount } from "./coordinator-audience-evidence.js";
import type { FiledProject, SpaceFiledProjects } from "./coordinator-filed-projects.js";
import {
	type AccessAdminTarget,
	CoordinatorAccessEditError,
	signedAdminRequest,
} from "./coordinator-signed-admin-request.js";
import type { ReturningDevice } from "./coordinator-space-returns.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";

export interface SpaceAccessTarget {
	readonly groupId: string;
	readonly scopeId: string;
}

export interface TeamAccessTarget {
	readonly groupId: string;
	readonly teamId: string;
}

export interface SpaceAudienceEditInput extends SpaceAccessTarget {
	/** The revision that the edit is based on. */
	readonly revision: number;
	/** The whole new audience. */
	readonly entries: readonly CoordinatorAudienceEntry[];
	/**
	 * The devices to add back although their access has ended. Set it, also to an empty list, to
	 * learn which ones can return. A coordinator that is too old for it saves nothing.
	 */
	readonly returningDeviceIds?: readonly string[];
}

export interface TeamRosterEditInput extends TeamAccessTarget {
	/** The revision that the edit is based on. 0 gives a roster to a Team that has none. */
	readonly revision: number;
	/** The whole new roster. */
	readonly contents: TeamRosterContents;
	/** Like `returningDeviceIds` of a Space edit, by Space. */
	readonly returningDevices?: readonly SpaceDeviceReturn[];
}

/** A device to add back to one Space that it lost. */
export interface SpaceDeviceReturn {
	readonly scopeId: string;
	readonly deviceId: string;
}

interface ReviewedInput {
	/** The digest of the preview that the admin confirmed. */
	readonly digest: string;
	/** The admin confirmed that every admin device is updated. Needed for the first added device. */
	readonly adminDevicesUpgraded: boolean;
}

export interface AccessDevice {
	readonly deviceId: string;
	readonly enabled: boolean;
	readonly keyFingerprint: string;
	readonly ownershipBindingId: string | null;
}

export interface SpaceAudienceView extends SpaceAccessTarget {
	readonly coordinatorId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	readonly members: readonly AudienceMember[];
	readonly devices: readonly AccessDevice[];
	/** Null when the stored audience can't be worked out. `needsReviewProblem` then says why. */
	readonly needsReview: readonly MissingReview[] | null;
	readonly needsReviewProblem: {
		readonly problem: string;
		readonly subjectId: string | null;
	} | null;
}

export interface TeamRosterAccessView extends TeamAccessTarget {
	readonly coordinatorId: string;
	/** 0 for a Team that has no roster yet. */
	readonly revision: number;
	readonly contents: TeamRosterContents | null;
	readonly removedIdentityIds: readonly string[];
	readonly scopeIds: readonly string[];
	readonly devices: readonly (AccessDevice & { readonly identityId: string | null })[];
}

export interface AccessWarning {
	readonly code: string;
	readonly message: string;
}

interface AccessChanges {
	readonly gains: readonly string[];
	readonly loses: readonly string[];
	readonly lostAccess: readonly AccessLoss[];
	readonly unchanged: readonly string[];
	readonly staysRemoved: readonly string[];
	readonly accountChanged: readonly ChangedAccount[];
}

/**
 * The pending email invitations to the Space that a save cancels. `addresses` has one for each; it
 * has fewer, or is left out, when the coordinator doesn't tell them all. `mayBeOthers`: a person it takes
 * out has no device with access, so some may have been meant for somebody else. The coordinator
 * doesn't save such a change while it can't check them.
 */
export type SpaceSaveEmailInvitations =
	| {
			readonly checked: true;
			readonly cancelled: number;
			readonly mayBeOthers: boolean;
			readonly addresses?: readonly string[];
	  }
	| { readonly checked: false; readonly mayBeOthers: boolean };

export interface SpaceAudienceChange extends SpaceAccessTarget, AccessChanges {
	/** Left out when the save takes nobody out, and by an older coordinator. */
	readonly invitations?: SpaceSaveEmailInvitations;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	readonly withoutAccess: readonly string[];
	readonly deniedForGood: readonly string[];
	/** Exactly the devices that the edit adds back. They are in `gains` too. */
	readonly returning: readonly ReturningDevice[];
	/** Of `staysRemoved`, those that an edit can add back. Empty when the edit didn't ask. */
	readonly canReturn: readonly ReturningDevice[];
	readonly digest: string;
}

export interface TeamRosterChange extends TeamAccessTarget {
	readonly revision: number;
	readonly contents: TeamRosterContents;
	readonly addedIdentityIds: readonly string[];
	readonly scopes: readonly (AccessChanges & {
		readonly scopeId: string;
		readonly needsReview: readonly MissingReview[];
		readonly returning: readonly ReturningDevice[];
		readonly canReturn: readonly ReturningDevice[];
	})[];
	readonly archivedScopeIds: readonly string[];
	readonly digest: string;
}

export interface PreviewNotes {
	/** Show each message before the admin commits. */
	readonly warnings: readonly AccessWarning[];
	readonly needsUpgradeConfirmation: boolean;
}

export interface CheckedTeam {
	readonly teamId: string;
	/** Null for a Team without a roster, or with one that the coordinator can't read. */
	readonly roster:
		| (TeamRosterContents & {
				/** The people on the roster whose removal is on record. */
				readonly removedIdentityIds: readonly string[];
		  })
		| null;
}

export type SpaceAudiencePreview = SpaceAudienceChange &
	PreviewNotes & {
		/**
		 * The Project records that name the Space, by Project name. Null from a coordinator that
		 * doesn't list them, which also can't save with them checked.
		 */
		readonly projects: readonly FiledProject[] | null;
		/**
		 * The Teams that the new or the stored entries name. The digest covers their rosters, so a
		 * save is refused when one changed. Null from an older coordinator, which doesn't check them.
		 */
		readonly teams: readonly CheckedTeam[] | null;
	};
export type TeamRosterPreview = TeamRosterChange &
	PreviewNotes & {
		/**
		 * The Project records that name each Space in `scopes`. Null from a coordinator that
		 * doesn't list them, which also can't save with them checked.
		 */
		readonly projects: readonly SpaceFiledProjects[] | null;
	};
/** `revision` is the new one, which the next edit is based on. */
export type SpaceAudienceCommit = SpaceAudienceChange & { readonly commitId: string };
export type TeamRosterCommit = TeamRosterChange & { readonly commitId: string };

export type Fields = Record<string, unknown>;

class InvalidAnswer extends Error {}

export function invalid(): never {
	throw new InvalidAnswer();
}

export function object(value: unknown): Fields {
	if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
	return value as Fields;
}
export const text = (value: unknown): string => (typeof value === "string" ? value : invalid());
export const textOrNull = (value: unknown) => (value === null ? null : text(value));
export const flag = (value: unknown): boolean => (typeof value === "boolean" ? value : invalid());
export const count = (value: unknown): number =>
	Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : invalid();
export const list = <T>(value: unknown, item: (entry: unknown) => T): T[] =>
	Array.isArray(value) ? value.map(item) : invalid();
export const texts = (value: unknown) => list(value, text);
export function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
	return allowed.includes(value as T) ? (value as T) : invalid();
}

export function audienceEntry(value: unknown): CoordinatorAudienceEntry {
	const entry = object(value);
	const kind = oneOf(entry.kind, ["device", "identity", "team"]);
	if (kind === "identity") return { kind, identityId: text(entry.identity_id) };
	if (kind === "team") return { kind, teamId: text(entry.team_id) };
	return {
		kind,
		deviceId: text(entry.device_id),
		keyFingerprint: text(entry.key_fingerprint),
		ownershipBindingId: textOrNull(entry.ownership_binding_id),
	};
}

function entryBody(entry: CoordinatorAudienceEntry): Fields {
	if (entry.kind === "identity") return { kind: entry.kind, identity_id: entry.identityId };
	if (entry.kind === "team") return { kind: entry.kind, team_id: entry.teamId };
	return {
		kind: entry.kind,
		device_id: entry.deviceId,
		key_fingerprint: entry.keyFingerprint,
		ownership_binding_id: entry.ownershipBindingId,
	};
}

export function rosterContents(fields: Fields): TeamRosterContents {
	return {
		deviceMode: oneOf(fields.device_mode, ["person_all_devices", "reviewed_allowlist"]),
		memberIdentityIds: texts(fields.member_identity_ids),
		deviceChoices: list(fields.device_choices, (value) => {
			const choice = object(value);
			return {
				deviceId: text(choice.device_id),
				ownershipBindingId: text(choice.ownership_binding_id),
				keyFingerprint: text(choice.key_fingerprint),
				decision: oneOf(choice.decision, ["included", "excluded"]),
			};
		}),
	};
}

const contentsBody = (contents: TeamRosterContents): Fields => ({
	device_mode: contents.deviceMode,
	member_identity_ids: contents.memberIdentityIds,
	device_choices: contents.deviceChoices.map((choice) => ({
		device_id: choice.deviceId,
		ownership_binding_id: choice.ownershipBindingId,
		key_fingerprint: choice.keyFingerprint,
		decision: choice.decision,
	})),
});

function device(value: unknown): AccessDevice {
	const fields = object(value);
	return {
		deviceId: text(fields.device_id),
		enabled: flag(fields.enabled),
		keyFingerprint: text(fields.key_fingerprint),
		ownershipBindingId: textOrNull(fields.ownership_binding_id),
	};
}

const missingReview = (value: unknown): MissingReview => {
	const review = object(value);
	return { deviceId: text(review.device_id), teamId: text(review.team_id) };
};

const accessLoss = (value: unknown): AccessLoss => {
	const loss = object(value);
	return {
		deviceId: text(loss.device_id),
		entryKind: oneOf(loss.entry_kind, ["device", "identity", "team"]),
		entryId: text(loss.entry_id),
		reason: oneOf(loss.problem, ["device_refused", "device_excluded", "device_not_reviewed"]),
		permanent: flag(loss.permanent),
	};
};

const changedAccount = (value: unknown): ChangedAccount => {
	const account = object(value);
	return { deviceId: text(account.device_id), identityId: text(account.identity_id) };
};

const returningDevice = (value: unknown): ReturningDevice => {
	const device = object(value);
	const removal = device.removal === null ? null : object(device.removal);
	return {
		deviceId: text(device.device_id),
		identityId: textOrNull(device.identity_id),
		ownerIdentityId: textOrNull(device.owner_identity_id),
		keyFingerprint: text(device.key_fingerprint),
		ownershipBindingId: textOrNull(device.ownership_binding_id),
		endedAt: text(device.ended_at),
		recordedAs: textOrNull(device.recorded_as),
		reasons: list(device.reasons, (item) => {
			const stored = object(item);
			return {
				entryKind: textOrNull(stored.entry_kind),
				entryId: textOrNull(stored.entry_id),
				reason: text(stored.problem),
			};
		}),
		earlierKeyFingerprint: textOrNull(device.earlier_key_fingerprint),
		removal: removal && {
			removedAt: text(removal.removed_at),
			liftedAt: textOrNull(removal.lifted_at),
		},
		teamRemovals: list(device.team_removals, (item) => {
			const removed = object(item);
			return {
				teamId: text(removed.team_id),
				identityId: text(removed.identity_id),
				removedAt: text(removed.removed_at),
			};
		}),
	};
};

/** Fails unless the answer adds back exactly the devices that the edit names. */
export function returnLists(fields: Fields, names: readonly string[] | undefined) {
	if (!names) return { returning: [], canReturn: [] };
	const returning = list(fields.returning, returningDevice);
	const ids = returning.map(({ deviceId }) => deviceId);
	if (ids.length !== names.length || !names.every((name) => ids.includes(name))) invalid();
	return { returning, canReturn: list(fields.can_return, returningDevice) };
}

const accessChanges = (fields: Fields): AccessChanges => ({
	gains: texts(fields.gains),
	loses: texts(fields.loses),
	lostAccess: list(fields.lost_access, accessLoss),
	unchanged: texts(fields.unchanged),
	staysRemoved: texts(fields.stays_removed),
	accountChanged: list(fields.account_changed, changedAccount),
});

export const filedProject = (value: unknown): FiledProject => {
	const project = object(value);
	return { projectName: text(project.project_name), revision: count(project.revision) };
};

const checkedTeam = (value: unknown): CheckedTeam => {
	const team = object(value);
	const teamId = text(team.team_id);
	if (team.roster === null) return { teamId, roster: null };
	const roster = object(team.roster);
	const removedIdentityIds = texts(roster.removed_identity_ids);
	return { teamId, roster: { ...rosterContents(roster), removedIdentityIds } };
};

/** One list for each Space of the change, and no other. */
export function rosterProjects(value: unknown, { scopes }: TeamRosterChange): SpaceFiledProjects[] {
	const spaces = list(value, (item) => {
		const space = object(item);
		return { scopeId: text(space.scope_id), projects: list(space.projects, filedProject) };
	});
	const listed = new Set(spaces.map(({ scopeId }) => scopeId));
	const complete = spaces.length === scopes.length && listed.size === scopes.length;
	if (!complete || !scopes.every(({ scopeId }) => listed.has(scopeId))) invalid();
	return spaces;
}

export const accessWarnings = (value: unknown): AccessWarning[] =>
	list(value, (item) => {
		const warning = object(item);
		return { code: text(warning.code), message: text(warning.message) };
	});

export const previewNotes = (fields: Fields): PreviewNotes => ({
	warnings: accessWarnings(fields.warnings),
	needsUpgradeConfirmation: flag(fields.needs_upgrade_confirmation),
});

/** Fails when the answer is about another group, Space or Team than the request. */
export function same(sent: unknown, asked: string): string {
	return sent === asked ? asked : invalid();
}

function audienceView(fields: Fields, target: SpaceAccessTarget): SpaceAudienceView {
	const problem = fields.needs_review_problem;
	return {
		groupId: same(fields.group_id, target.groupId),
		scopeId: same(fields.scope_id, target.scopeId),
		coordinatorId: text(fields.coordinator_id),
		revision: count(fields.revision),
		entries: list(fields.entries, audienceEntry),
		members: list(fields.members, (value) => {
			const member = object(value);
			return {
				deviceId: text(member.device_id),
				status: oneOf(member.status, ["active", "revoked"]),
				current: flag(member.current),
			};
		}),
		devices: list(fields.devices, device),
		needsReview: fields.needs_review === null ? null : list(fields.needs_review, missingReview),
		needsReviewProblem:
			problem === null
				? null
				: {
						problem: text(object(problem).problem),
						subjectId: textOrNull(object(problem).subject_id),
					},
	};
}

function emailInvitations(value: unknown): SpaceSaveEmailInvitations {
	const fields = object(value);
	const mayBeOthers = flag(fields.may_be_others);
	if (!flag(fields.checked)) return { checked: false, mayBeOthers };
	const cancelled = count(fields.cancelled);
	// An older coordinator sends no addresses.
	if (fields.addresses === undefined) return { checked: true, cancelled, mayBeOthers };
	const addresses = texts(fields.addresses);
	if (addresses.length > cancelled || addresses.includes("")) invalid();
	return { checked: true, cancelled, mayBeOthers, addresses };
}

function audienceChange(fields: Fields, target: SpaceAudienceEditInput): SpaceAudienceChange {
	return {
		...accessChanges(fields),
		groupId: same(fields.group_id, target.groupId),
		scopeId: same(fields.scope_id, target.scopeId),
		revision: count(fields.revision),
		entries: list(fields.entries, audienceEntry),
		withoutAccess: texts(fields.without_access),
		deniedForGood: texts(fields.denied_for_good),
		...returnLists(fields, target.returningDeviceIds),
		digest: text(fields.digest),
		...(fields.invitations !== undefined && {
			invitations: emailInvitations(fields.invitations),
		}),
	};
}

function rosterView(fields: Fields, target: TeamAccessTarget): TeamRosterAccessView {
	return {
		groupId: same(fields.group_id, target.groupId),
		teamId: same(fields.team_id, target.teamId),
		coordinatorId: text(fields.coordinator_id),
		revision: count(fields.revision),
		contents: fields.device_mode === null ? null : rosterContents(fields),
		removedIdentityIds: texts(fields.removed_identity_ids),
		scopeIds: texts(fields.scope_ids),
		devices: list(fields.devices, (value) => ({
			...device(value),
			identityId: textOrNull(object(value).identity_id),
		})),
	};
}

type RosterTarget = TeamAccessTarget & Pick<TeamRosterEditInput, "returningDevices">;

/** The devices that the edit names for one Space, or nothing when it doesn't ask for returns. */
const namesIn = ({ returningDevices }: RosterTarget, scopeId: string) =>
	returningDevices?.filter((name) => name.scopeId === scopeId).map(({ deviceId }) => deviceId);

export function rosterChange(fields: Fields, target: RosterTarget): TeamRosterChange {
	const listed = list(fields.scopes, (value) => text(object(value).scope_id));
	if (target.returningDevices?.some(({ scopeId }) => !listed.includes(scopeId))) invalid();
	return {
		groupId: same(fields.group_id, target.groupId),
		teamId: same(fields.team_id, target.teamId),
		revision: count(fields.revision),
		contents: rosterContents(fields),
		addedIdentityIds: texts(fields.added_identity_ids),
		scopes: list(fields.scopes, (value) => {
			const space = object(value);
			const scopeId = text(space.scope_id);
			return {
				...accessChanges(space),
				...returnLists(space, namesIn(target, scopeId)),
				scopeId,
				needsReview: list(space.needs_review, missingReview),
			};
		}),
		archivedScopeIds: texts(fields.archived_scope_ids),
		digest: text(fields.digest),
	};
}

const SPACE_ERRORS = [
	"audience_invalid",
	"audience_unavailable",
	"space_not_found",
	"audience_revision_conflict",
	"audience_too_large",
	"audience_evidence_incomplete",
	"audience_plan_changed",
	"upgrade_confirmation_required",
	"codemem_update_required",
	"device_not_returnable",
	"coordinator_clock_wrong",
	"audience_invitations_unchecked",
];
const TEAM_ERRORS = [
	"roster_invalid",
	"audience_unavailable",
	"team_not_found",
	"roster_revision_conflict",
	"member_removed",
	"member_not_removed",
	"audience_too_large",
	"audience_evidence_incomplete",
	"audience_plan_changed",
	"upgrade_confirmation_required",
	"codemem_update_required",
	"device_not_returnable",
	"coordinator_clock_wrong",
];

interface Call<T> {
	readonly method: "GET" | "POST";
	readonly path: string;
	readonly body?: Fields;
	readonly write?: boolean;
	readonly errorCodes: readonly string[];
	/** The texts that a refusal may carry as `guidance`. */
	readonly refusalTexts?: ReadonlySet<string>;
	/** Reads the answer, and fails on one that doesn't fit the request. */
	read(fields: Fields): T;
}

export async function ask<T>(target: AccessAdminTarget, call: Call<T>): Promise<T> {
	const { method, path, body, write = false, errorCodes, refusalTexts } = call;
	const options = { write, errorCodes, refusalTexts };
	const { status, payload } = await signedAdminRequest(target, method, path, body, options);
	try {
		return call.read(payload);
	} catch (error) {
		if (!(error instanceof InvalidAnswer)) throw error;
		throw new CoordinatorAccessEditError(status, "coordinator_response_invalid", {
			mayHaveApplied: write,
		});
	}
}

export const groupPath = (groupId: string) => `/v1/admin/groups/${encodeURIComponent(groupId)}`;
const audiencePath = ({ groupId, scopeId }: SpaceAccessTarget) =>
	`${groupPath(groupId)}/scopes/${encodeURIComponent(scopeId)}/audience`;
const rosterPath = ({ groupId, teamId }: TeamAccessTarget) =>
	`${groupPath(groupId)}/teams/${encodeURIComponent(teamId)}/roster`;

const audienceEditBody = (edit: SpaceAudienceEditInput): Fields => ({
	revision: edit.revision,
	entries: edit.entries.map(entryBody),
	...(edit.returningDeviceIds && { returning_devices: edit.returningDeviceIds }),
});
const rosterEditBody = (edit: TeamRosterEditInput): Fields => ({
	revision: edit.revision,
	...contentsBody(edit.contents),
	...(edit.returningDevices && {
		returning_devices: edit.returningDevices.map(({ scopeId, deviceId }) => ({
			scope_id: scopeId,
			device_id: deviceId,
		})),
	}),
});
const projectBody = ({ projectName, revision }: FiledProject) => ({
	project_name: projectName,
	revision,
});
const reviewedBody = ({ digest, adminDevicesUpgraded }: ReviewedInput): Fields => ({
	digest,
	admin_devices_upgraded: adminDevicesUpgraded,
});

/** A commit's answer has to be the reviewed plan, at the revision after the one that was edited. */
function committed<T extends { revision: number; digest: string }>(
	change: T,
	input: { revision: number; digest: string },
	fields: Fields,
): T & { commitId: string } {
	if (change.digest !== input.digest || change.revision !== input.revision + 1) invalid();
	return { ...change, commitId: text(fields.commit_id) };
}

export function coordinatorReadSpaceAudienceAction(
	target: AccessAdminTarget,
	space: SpaceAccessTarget,
): Promise<SpaceAudienceView> {
	return ask(target, {
		method: "GET",
		path: audiencePath(space),
		errorCodes: SPACE_ERRORS,
		read: (fields) => audienceView(fields, space),
	});
}

/**
 * A coordinator that doesn't know returns calls a preview that asks for them malformed. Leaving
 * them out instead would save the list without giving access.
 */
async function orOutdated<T>(preview: Promise<T>, malformed: string): Promise<T> {
	try {
		return await preview;
	} catch (error) {
		if (!(error instanceof CoordinatorAccessEditError) || error.code !== malformed) throw error;
		throw new CoordinatorAccessEditError(error.status, "coordinator_outdated", {
			mayHaveApplied: false,
		});
	}
}

export function coordinatorPreviewSpaceAudienceAction(
	target: AccessAdminTarget,
	input: SpaceAudienceEditInput,
): Promise<SpaceAudiencePreview> {
	const preview = ask(target, {
		method: "POST",
		path: `${audiencePath(input)}/preview`,
		body: audienceEditBody(input),
		errorCodes: SPACE_ERRORS,
		read: (fields) => ({
			...audienceChange(fields, input),
			...previewNotes(fields),
			projects: fields.projects === undefined ? null : list(fields.projects, filedProject),
			teams: fields.teams === undefined ? null : list(fields.teams, checkedTeam),
		}),
	});
	return input.returningDeviceIds ? orOutdated(preview, "audience_invalid") : preview;
}

export function coordinatorCommitSpaceAudienceAction(
	target: AccessAdminTarget,
	input: SpaceAudienceEditInput & ReviewedInput,
): Promise<SpaceAudienceCommit> {
	return ask(target, {
		method: "POST",
		path: audiencePath(input),
		body: { ...audienceEditBody(input), ...reviewedBody(input) },
		write: true,
		errorCodes: SPACE_ERRORS,
		read: (fields) => committed(audienceChange(fields, input), input, fields),
	});
}

/**
 * Saves only while the Project records naming the Space are the reviewed ones. A coordinator
 * without this check answers 404 and writes nothing.
 */
export function coordinatorCommitSpaceAudienceWithProjectsAction(
	target: AccessAdminTarget,
	input: SpaceAudienceEditInput &
		ReviewedInput & {
			/** The preview's `projects`. Empty when no record names the Space. */
			readonly reviewedProjects: readonly FiledProject[];
		},
): Promise<SpaceAudienceCommit> {
	const reviewed_projects = input.reviewedProjects.map(projectBody);
	return ask(target, {
		method: "POST",
		path: `${audiencePath(input)}/reviewed-projects`,
		body: { ...audienceEditBody(input), ...reviewedBody(input), reviewed_projects },
		write: true,
		errorCodes: [...SPACE_ERRORS, "audience_projects_changed"],
		read: (fields) => committed(audienceChange(fields, input), input, fields),
	});
}

export function coordinatorReadTeamRosterAction(
	target: AccessAdminTarget,
	team: TeamAccessTarget,
): Promise<TeamRosterAccessView> {
	return ask(target, {
		method: "GET",
		path: rosterPath(team),
		errorCodes: TEAM_ERRORS,
		read: (fields) => rosterView(fields, team),
	});
}

export function coordinatorPreviewTeamRosterAction(
	target: AccessAdminTarget,
	input: TeamRosterEditInput,
): Promise<TeamRosterPreview> {
	const preview = ask(target, {
		method: "POST",
		path: `${rosterPath(input)}/preview`,
		body: rosterEditBody(input),
		errorCodes: TEAM_ERRORS,
		read: (fields) => {
			const change = rosterChange(fields, input);
			const projects =
				fields.projects === undefined ? null : rosterProjects(fields.projects, change);
			return { ...change, ...previewNotes(fields), projects };
		},
	});
	return input.returningDevices ? orOutdated(preview, "roster_invalid") : preview;
}

export function coordinatorCommitTeamRosterAction(
	target: AccessAdminTarget,
	input: TeamRosterEditInput & ReviewedInput,
): Promise<TeamRosterCommit> {
	return ask(target, {
		method: "POST",
		path: rosterPath(input),
		body: { ...rosterEditBody(input), ...reviewedBody(input) },
		write: true,
		errorCodes: TEAM_ERRORS,
		read: (fields) => committed(rosterChange(fields, input), input, fields),
	});
}

/**
 * Saves only while the Project records naming each Space are the reviewed ones. A coordinator
 * without this check answers 404 and writes nothing.
 */
export function coordinatorCommitTeamRosterWithProjectsAction(
	target: AccessAdminTarget,
	input: TeamRosterEditInput &
		ReviewedInput & {
			/** The preview's `projects`. */
			readonly reviewedProjects: readonly SpaceFiledProjects[];
		},
): Promise<TeamRosterCommit> {
	const reviewed_projects = input.reviewedProjects.map(({ scopeId, projects }) => ({
		scope_id: scopeId,
		projects: projects.map(projectBody),
	}));
	return ask(target, {
		method: "POST",
		path: `${rosterPath(input)}/reviewed-projects`,
		body: { ...rosterEditBody(input), ...reviewedBody(input), reviewed_projects },
		write: true,
		errorCodes: [...TEAM_ERRORS, "audience_projects_changed"],
		read: (fields) => committed(rosterChange(fields, input), input, fields),
	});
}
