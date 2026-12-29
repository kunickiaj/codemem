import {
	type AccessLoss,
	type AudienceEnrollment,
	type AudienceProblem,
	type AudienceTeam,
	deriveSpaceMembers,
	isOwnedDevice,
	type KeyCheck,
	keyCheck,
	type MissingReview,
	type NewReviews,
} from "./coordinator-audience-derivation.js";
import type { ChangedAccount, IdSource } from "./coordinator-audience-evidence.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import {
	AUDIENCE_LIMITS,
	type AudienceReadBackend,
	type AudienceReading,
	changedAccounts,
	isStorableId,
	keysAndOwnersOf,
	ownersOf,
	readAudiences,
	type SpaceEvidence,
	withinLimits,
} from "./coordinator-space-audience-read.js";
import type { SpaceMembershipChanges } from "./coordinator-space-membership-write.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

type Choice = TeamRosterContents["deviceChoices"][number];

export interface TeamTarget {
	readonly groupId: string;
	readonly teamId: string;
}

export interface TeamRosterEdit extends TeamTarget {
	/** The revision the edit is based on. 0 gives a roster to a Team that has none. */
	readonly revision: number;
	/** The whole new roster. */
	readonly contents: TeamRosterContents;
}

export interface TeamRosterRefusal {
	readonly kind: "refused";
	readonly reason:
		| "roster_invalid"
		| "audience_unavailable"
		| "group_not_adopted"
		| "team_not_found"
		| "roster_revision_conflict"
		| "member_removed"
		| "member_not_removed"
		| "audience_too_large"
		| "audience_evidence_incomplete";
	/** The Space that stops the edit, when one does. */
	readonly scopeId?: string;
	/** For incomplete evidence: what is wrong, and with which device, person or Team. */
	readonly problem?: AudienceProblem;
	readonly subjectId?: string | null;
	/** For an edit that is too large, when they are known. */
	readonly spaces?: number;
	readonly changes?: number;
}

export interface TeamRosterView extends TeamTarget {
	readonly kind: "roster";
	readonly coordinatorId: string;
	/** 0 for a Team that has no roster yet. */
	readonly revision: number;
	readonly contents: TeamRosterContents | null;
	/** People whose removal from the Team is on record. An edit can't add them or take them off. */
	readonly removedIdentityIds: readonly string[];
	/** The Spaces whose audience names the Team. */
	readonly scopeIds: readonly string[];
	/** The group's devices, with the key and ownership record that a new choice has to name. */
	readonly devices: readonly Pick<
		AudienceEnrollment,
		"deviceId" | "identityId" | "enabled" | "keyFingerprint" | "ownershipBindingId"
	>[];
}

export interface TeamRosterPlan extends TeamTarget {
	readonly kind: "plan";
	readonly coordinatorId: string;
	readonly revision: number;
	readonly contents: TeamRosterContents;
	/**
	 * People this edit adds. They can leave the Team only when their removal is recorded, and then
	 * no edit can add them again.
	 */
	readonly addedIdentityIds: readonly string[];
	/** What changes in each Space whose audience names the Team, by Space ID. */
	readonly spaces: readonly (SpaceMembershipChanges & {
		/** The audience admits these, but their membership was revoked and stays revoked. */
		readonly staysRemoved: readonly string[];
		readonly lostAccess: readonly AccessLoss[];
		/**
		 * Devices that this edit includes and that keep their membership for now, with each other
		 * Team of the Space that still has to review them. The next edit ends the membership if a
		 * Team still hasn't, unless that edit includes the device in another Team.
		 */
		readonly needsReview: readonly MissingReview[];
		/** See the plan of an audience edit. */
		readonly accountChanged: readonly ChangedAccount[];
	})[];
	/**
	 * Archived Spaces that name the Team. The edit leaves their memberships alone. They give no
	 * access, and a Space can't become active again while it has any.
	 */
	readonly archivedScopeIds: readonly string[];
	/** See the plan of an audience edit. */
	readonly needsUpgradeConfirmation: boolean;
	readonly batchMs: number;
	/** Names exactly this plan. */
	readonly digest: string;
}

/** The plan, and what a write needs to check that nothing it was worked out from has changed. */
export interface PinnedTeamRosterPlan {
	readonly plan: TeamRosterPlan;
	readonly enrollments: readonly AudienceEnrollment[];
	readonly refusedInGroup: readonly string[];
	readonly guards: readonly AuthLinkStatement[];
}

const refuse = (
	reason: TeamRosterRefusal["reason"],
	detail: Omit<TeamRosterRefusal, "kind" | "reason"> = {},
): TeamRosterRefusal => ({ kind: "refused", reason, ...detail });

const incomplete = (problem: AudienceProblem, subjectId: string | null, scopeId?: string) =>
	refuse("audience_evidence_incomplete", { problem, subjectId, ...(scopeId && { scopeId }) });

const validChoice = ({ deviceId, ownershipBindingId, keyFingerprint, decision }: Choice) =>
	isStorableId(deviceId) &&
	isStorableId(ownershipBindingId) &&
	/^[a-f0-9]{64}$/u.test(keyFingerprint) &&
	(decision === "included" || decision === "excluded");

function editRefusal({ revision, contents }: TeamRosterEdit): TeamRosterRefusal | null {
	const { deviceMode, memberIdentityIds: people, deviceChoices: choices } = contents;
	if (people.length > AUDIENCE_LIMITS.people || choices.length > AUDIENCE_LIMITS.choices)
		return refuse("audience_too_large");
	const valid =
		Number.isSafeInteger(revision) &&
		revision >= 0 &&
		revision < Number.MAX_SAFE_INTEGER &&
		(deviceMode === "person_all_devices" || deviceMode === "reviewed_allowlist") &&
		people.every(isStorableId) &&
		choices.every(validChoice) &&
		new Set(people).size === people.length &&
		new Set(choices.map(({ deviceId }) => deviceId)).size === choices.length;
	return valid ? null : refuse("roster_invalid");
}

const choiceFields = ({ deviceId, ownershipBindingId, keyFingerprint, decision }: Choice) => ({
	deviceId,
	ownershipBindingId,
	keyFingerprint,
	decision,
});

/** The same roster always gives the same text. */
const sortedContents = (contents: TeamRosterContents): TeamRosterContents => ({
	deviceMode: contents.deviceMode,
	memberIdentityIds: contents.memberIdentityIds.toSorted(compareCodepoints),
	deviceChoices: contents.deviceChoices
		.map(choiceFields)
		.sort((a, b) => compareCodepoints(a.deviceId, b.deviceId)),
});

/** The Spaces whose audience names the Team, in any group, so that none is passed over. */
const spacesNaming = (teamId: string): IdSource => ({
	sql: `SELECT scope_id FROM main.coordinator_space_audience_entries
	 WHERE kind = 'team' AND subject_id = ?`,
	values: [teamId],
});

/** The Team, and every other Team that one of those Spaces names. */
const teamsNeeded = (teamId: string): IdSource => {
	const spaces = spacesNaming(teamId);
	return {
		sql: `SELECT ? UNION SELECT subject_id FROM main.coordinator_space_audience_entries
		 WHERE kind = 'team' AND scope_id IN (${spaces.sql})`,
		values: [teamId, ...spaces.values],
	};
};

/** Tells a Team with no roster from one whose roster can't be used. */
const teamRead = ({ groupId, teamId }: TeamTarget): AuthRead => ({
	sql: `SELECT json_object('bound', EXISTS (
	  SELECT 1 FROM main.coordinator_team_group_bindings WHERE team_id = ? AND group_id = ?),
	  'revision', (SELECT revision FROM main.coordinator_teams WHERE team_id = ?)) AS row`,
	values: [teamId, groupId, teamId],
});

type Refusals = Pick<AudienceTeam, "removedIdentityIds" | "deniedDeviceIds">;

interface TeamReading extends AudienceReading {
	/** Null for a Team that has no roster yet. */
	readonly team: AudienceTeam | null;
	readonly refusals: Refusals;
}

async function readTeam(
	backend: AudienceReadBackend,
	{ groupId, teamId }: TeamTarget,
	options: StorageLayoutOptions,
): Promise<TeamReading | TeamRosterRefusal> {
	if (![groupId, teamId].every(isStorableId)) return refuse("roster_invalid");
	const target = {
		groupId,
		spaces: spacesNaming(teamId),
		teams: teamsNeeded(teamId),
		extras: [teamRead({ groupId, teamId })],
	};
	const reading = await readAudiences(backend, target, options);
	if (typeof reading === "string") return refuse(reading);
	const [stored] = (reading.extras[0] ?? []) as { bound: number; revision: number | null }[];
	if (stored?.bound !== 1) return refuse("team_not_found");
	const refusals = reading.evidence.refusalsOf(teamId);
	const team = reading.evidence.teams.find((candidate) => candidate.teamId === teamId) ?? null;
	if (!refusals || (stored.revision !== null && !team)) return refuse("audience_unavailable");
	return { ...reading, team, refusals };
}

/** The Team's roster, and the devices that an edit can name. */
export async function readTeamRoster(
	backend: AudienceReadBackend,
	target: TeamTarget,
	options: StorageLayoutOptions = {},
): Promise<TeamRosterView | TeamRosterRefusal> {
	const reading = await readTeam(backend, target, options);
	if ("kind" in reading) return reading;
	const { team, refusals, coordinatorId, evidence, headers } = reading;
	return {
		kind: "roster",
		groupId: target.groupId,
		teamId: target.teamId,
		coordinatorId,
		revision: team?.revision ?? 0,
		contents: team && sortedContents(team),
		removedIdentityIds: [...new Set(refusals.removedIdentityIds)].sort(compareCodepoints),
		scopeIds: headers.map(({ scopeId }) => scopeId).sort(compareCodepoints),
		devices: evidence.enrollments.map((row) => ({
			deviceId: row.deviceId,
			identityId: row.identityId,
			enabled: row.enabled,
			keyFingerprint: row.keyFingerprint,
			ownershipBindingId: row.ownershipBindingId,
		})),
	};
}

/**
 * The new roster, with everyone on the stored one whose removal is on record. They get nothing
 * from the Team. Their place on the roster is the only record that the Team knew them, and it
 * keeps refusing their devices that nobody reviewed. For the same reason, an edit can't leave out
 * anyone else (`droppedMemberRefusal`).
 */
function withRemovedMembers(
	contents: TeamRosterContents,
	{ team, refusals }: TeamReading,
): TeamRosterContents {
	const removed = new Set(refusals.removedIdentityIds);
	const kept = (team?.memberIdentityIds ?? []).filter((identityId) => removed.has(identityId));
	return sortedContents({
		...contents,
		memberIdentityIds: [...new Set([...contents.memberIdentityIds, ...kept])],
	});
}

/**
 * Leaving someone out would let in their unreviewed devices that have another entry, and nothing
 * would show later that the Team knew the person. This doesn't depend on the device mode, because
 * an edit can change that.
 */
function droppedMemberRefusal(
	{ team }: TeamReading,
	contents: TeamRosterContents,
): TeamRosterRefusal | null {
	const listed = new Set(contents.memberIdentityIds);
	const dropped = team?.memberIdentityIds.filter((identityId) => !listed.has(identityId)) ?? [];
	const [subjectId] = dropped.sort(compareCodepoints);
	return subjectId === undefined ? null : refuse("member_not_removed", { subjectId });
}

function addedMemberRefusal(
	{ team, refusals, evidence }: TeamReading,
	contents: TeamRosterContents,
): TeamRosterRefusal | null {
	const kept = new Set(team?.memberIdentityIds);
	const removed = new Set(refusals.removedIdentityIds);
	const known = new Set(evidence.ledgerIdentityIds);
	for (const identityId of contents.memberIdentityIds) {
		if (kept.has(identityId)) continue;
		// A removal from a Team is permanent.
		if (removed.has(identityId)) return refuse("member_removed", { subjectId: identityId });
		if (!known.has(identityId)) return incomplete("identity_unknown", identityId);
	}
	return null;
}

/** A new or changed choice has to name the device as it is now. An unchanged one is kept. */
async function changedChoiceRefusal(
	{ team, refusals, evidence, coordinatorId }: TeamReading,
	contents: TeamRosterContents,
	hasKey: KeyCheck,
): Promise<TeamRosterRefusal | null> {
	const text = (choice: Choice) => JSON.stringify(choiceFields(choice));
	const kept = new Set(team?.deviceChoices.map(text));
	const enrolled = new Map(evidence.enrollments.map((row) => [row.deviceId, row]));
	const removed = new Set(refusals.removedIdentityIds);
	for (const choice of contents.deviceChoices) {
		if (kept.has(text(choice))) continue;
		const { deviceId, keyFingerprint, ownershipBindingId } = choice;
		const row = enrolled.get(deviceId);
		if (!row) return incomplete("device_not_enrolled", deviceId);
		if (!isOwnedDevice(row, coordinatorId)) return incomplete("ownership_unverified", deviceId);
		if (row.keyFingerprint !== keyFingerprint || row.ownershipBindingId !== ownershipBindingId)
			return incomplete("device_changed", deviceId);
		if (!(await hasKey(row))) return incomplete("device_key_unverified", deviceId);
		// A review can't bring back a device of someone who was removed.
		if (choice.decision === "included" && row.identityId !== null && removed.has(row.identityId))
			return refuse("member_removed", { subjectId: row.identityId });
	}
	return null;
}

/** The active Spaces that name the Team, or the first one that can't be read. */
function affectedSpaces({ headers, space }: TeamReading): SpaceEvidence[] | TeamRosterRefusal {
	const active = headers
		.filter((header) => header.active === 1)
		.sort((a, b) => compareCodepoints(a.scopeId, b.scopeId));
	if (active.length > AUDIENCE_LIMITS.spaces)
		return refuse("audience_too_large", { spaces: active.length });
	const affected: SpaceEvidence[] = [];
	for (const header of active) {
		const found = space(header);
		if (!found) return refuse("audience_unavailable", { scopeId: header.scopeId });
		affected.push(found);
	}
	return affected;
}

/** The devices that the new roster includes and the stored one doesn't. */
function newReviews({ team }: TeamReading, { teamId, deviceChoices }: AudienceTeam): NewReviews {
	const included = (choices: readonly Choice[] = []) =>
		choices.filter(({ decision }) => decision === "included").map(({ deviceId }) => deviceId);
	const before = new Set(included(team?.deviceChoices));
	const deviceIds = included(deviceChoices).filter((deviceId) => !before.has(deviceId));
	return { teamId, deviceIds: new Set(deviceIds) };
}

async function changesIn(
	reading: TeamReading,
	spaces: readonly SpaceEvidence[],
	{ proposed, reviews }: { proposed: AudienceTeam; reviews: NewReviews },
	hasKey: KeyCheck,
): Promise<TeamRosterPlan["spaces"][number][] | TeamRosterRefusal> {
	const changes: TeamRosterPlan["spaces"][number][] = [];
	for (const { scopeId, snapshot, entries } of spaces) {
		const others = snapshot.teams.filter(({ teamId }) => teamId !== proposed.teamId);
		const lists = await deriveSpaceMembers(
			{ ...snapshot, teams: [...others, proposed] },
			entries,
			hasKey,
			reviews,
		);
		if (lists.kind === "unavailable") return incomplete(lists.problem, lists.subjectId, scopeId);
		const { kind: _complete, ...changed } = lists;
		changes.push({ scopeId, ...changed, accountChanged: changedAccounts(reading, lists.gains) });
	}
	return changes;
}

async function planDigest(
	plan: Omit<TeamRosterPlan, "digest" | "batchMs" | "needsUpgradeConfirmation">,
	reading: TeamReading,
): Promise<string> {
	const { groupId, teamId, coordinatorId, revision, contents, spaces, archivedScopeIds } = plan;
	const text = JSON.stringify([
		"team-roster-plan-v3",
		[groupId, teamId, coordinatorId, revision],
		[contents.deviceMode, contents.memberIdentityIds],
		contents.deviceChoices.map((choice) => Object.values(choice)),
		spaces.map(({ scopeId, gains, loses, unchanged, staysRemoved, ...space }) => [
			...[scopeId, gains, loses, unchanged, staysRemoved],
			space.lostAccess.map((loss) => Object.values(loss)),
			space.needsReview.map(({ deviceId, teamId: waiting }) => [deviceId, waiting]),
			space.accountChanged.map(({ deviceId, identityId }) => [deviceId, identityId]),
			ownersOf(reading, loses),
			keysAndOwnersOf(reading, gains),
		]),
		archivedScopeIds,
	]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What stops the new roster itself, before looking at any Space. */
async function rosterRefusal(
	reading: TeamReading,
	{ revision, contents }: TeamRosterEdit,
	hasKey: KeyCheck,
): Promise<TeamRosterRefusal | null> {
	if ((reading.team?.revision ?? 0) !== revision) return refuse("roster_revision_conflict");
	return (
		droppedMemberRefusal(reading, contents) ??
		addedMemberRefusal(reading, contents) ??
		(await changedChoiceRefusal(reading, contents, hasKey))
	);
}

/**
 * Works out what a new roster would change in every Space that names the Team. It writes nothing
 * and authorizes nothing: a write has to run the guards in its own batch.
 */
export async function planTeamRoster(
	backend: AudienceReadBackend,
	input: TeamRosterEdit,
	options: StorageLayoutOptions = {},
): Promise<PinnedTeamRosterPlan | TeamRosterRefusal> {
	const invalid = editRefusal(input);
	if (invalid) return invalid;
	const { groupId, teamId, revision } = input;
	const reading = await readTeam(backend, { groupId, teamId }, options);
	if ("kind" in reading) return reading;
	const contents = withRemovedMembers(input.contents, reading);
	if (contents.memberIdentityIds.length > AUDIENCE_LIMITS.people)
		return refuse("audience_too_large");
	const hasKey = keyCheck();
	const refusal = await rosterRefusal(reading, { ...input, contents }, hasKey);
	if (refusal) return refusal;

	const affected = affectedSpaces(reading);
	if ("kind" in affected) return affected;
	const named = affected.flatMap(({ entries }) =>
		entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : [])),
	);
	if (new Set(named).size > AUDIENCE_LIMITS.teams)
		return refuse("audience_too_large", { spaces: affected.length });
	const proposed = { ...contents, ...reading.refusals, teamId, revision: revision + 1 };
	const reviews = newReviews(reading, proposed);
	const spaces = await changesIn(reading, affected, { proposed, reviews }, hasKey);
	if ("kind" in spaces) return spaces;
	if (!withinLimits(reading, spaces))
		return refuse("audience_too_large", {
			spaces: spaces.length,
			changes: spaces.reduce((sum, { gains, loses }) => sum + gains.length + loses.length, 0),
		});

	const plan = {
		kind: "plan" as const,
		groupId,
		teamId,
		coordinatorId: reading.coordinatorId,
		revision,
		contents,
		addedIdentityIds: contents.memberIdentityIds.filter(
			(identityId) => !reading.team?.memberIdentityIds.includes(identityId),
		),
		spaces,
		archivedScopeIds: reading.headers
			.filter(({ active }) => active !== 1)
			.map(({ scopeId }) => scopeId)
			.sort(compareCodepoints),
	};
	return {
		plan: {
			...plan,
			needsUpgradeConfirmation: !reading.hasAdded && spaces.some(({ gains }) => gains.length > 0),
			batchMs: reading.batchMs,
			digest: await planDigest(plan, reading),
		},
		enrollments: reading.evidence.enrollments,
		refusedInGroup: reading.evidence.refusedDeviceIds,
		guards: reading.guards,
	};
}
