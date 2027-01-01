import {
	type AudienceDerivation,
	type AudienceEnrollment,
	type AudienceProblem,
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	type DerivedMembers,
	deriveSpaceMembers,
	type MissingReview,
} from "./coordinator-audience-derivation.js";
import { type ChangedAccount, type IdSource, idList } from "./coordinator-audience-evidence.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	AUDIENCE_LIMITS,
	type AudienceReadBackend,
	type AudienceReading,
	type AudienceReadTarget,
	changedAccounts,
	entryKey,
	entryRow,
	isStorableId,
	keysAndOwnersOf,
	ownersOf,
	readAudiences,
	type SpaceEvidence,
	sortedEntries,
	withinLimits,
} from "./coordinator-space-audience-read.js";
import {
	type ReturnEvidence,
	returnEvidence,
	returnReads,
	type SpaceReturns,
	withReturns,
} from "./coordinator-space-returns.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import type { ProspectiveProjection } from "./coordinator-team-roster-plan.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

export interface SpaceTarget {
	readonly groupId: string;
	readonly scopeId: string;
}

export interface AudienceEdit extends SpaceTarget {
	/** The revision the edit is based on. */
	readonly revision: number;
	/** The whole new audience. */
	readonly entries: readonly CoordinatorAudienceEntry[];
	/**
	 * The devices to add back that have lost the Space. An older client leaves the field out, and
	 * then gets the plan without anything about returns.
	 */
	readonly returning?: readonly string[];
}

export type AudienceRefusal = {
	readonly kind: "refused";
	readonly reason:
		| "audience_invalid"
		| "audience_unavailable"
		| "group_not_adopted"
		| "space_not_found"
		| "audience_revision_conflict"
		| "audience_too_large"
		| "audience_evidence_incomplete"
		/** The edit names a device to add back that it doesn't admit, or that hasn't lost the Space. */
		| "device_not_returnable";
	/** For incomplete evidence: what is wrong, and with which device, person or Team. */
	readonly problem?: AudienceProblem;
	/** For a device that can't return: its ID. */
	readonly subjectId?: string | null;
};

export interface SpaceAudience extends SpaceTarget {
	readonly kind: "audience";
	readonly coordinatorId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	readonly members: AudienceSnapshot["members"];
	/** The group's devices, with the key and ownership record that a new entry has to name. */
	readonly devices: readonly Pick<
		AudienceEnrollment,
		"deviceId" | "enabled" | "keyFingerprint" | "ownershipBindingId"
	>[];
	/**
	 * Devices with a membership that a Team of the Space hasn't reviewed. The next edit of the Space
	 * ends it. Null when the evidence is incomplete, and `reviewProblem` then says what is wrong.
	 */
	readonly needsReview: readonly MissingReview[] | null;
	readonly reviewProblem: {
		readonly problem: AudienceProblem;
		readonly subjectId: string | null;
	} | null;
}

export interface AudiencePlan
	extends SpaceTarget,
		SpaceReturns,
		Omit<DerivedMembers, "kind" | "needsReview"> {
	readonly kind: "plan";
	readonly coordinatorId: string;
	readonly revision: number;
	readonly entries: readonly CoordinatorAudienceEntry[];
	/** Devices with their own entry that get no access: removed, blocked, refused or turned off. */
	readonly withoutAccess: readonly string[];
	/**
	 * Devices that this edit denies the Space for good, because it takes out a Team that has a
	 * denial for them. Nothing lifts a Space denial, whatever the audience says later.
	 */
	readonly deniedForGood: readonly string[];
	/** Each Team that the new or the stored audience names, as it is now. The digest covers them. */
	readonly teams: readonly NamedTeam[];
	/** Of the gains, those whose person's account has changed. No event would add them. */
	readonly accountChanged: readonly ChangedAccount[];
	/**
	 * This would be the first edit in the group to add a device. An admin device older than 0.53
	 * could revoke the addition, and then an admin has to add the device back.
	 */
	readonly needsUpgradeConfirmation: boolean;
	/** How long the batch that read the evidence took. A commit reads the same again. */
	readonly batchMs: number;
	/** Names exactly this plan. */
	readonly digest: string;
}

/**
 * Decides which devices get the Space later without another edit of its audience, so the admin
 * reviews it with the edit.
 */
export interface NamedTeam {
	readonly teamId: string;
	/** Null for a Team without a roster, or with one that can't be read. */
	readonly roster:
		| (TeamRosterContents & {
				/** The people on the roster whose removal from the Team is on record. */
				readonly removedIdentityIds: readonly string[];
		  })
		| null;
}

/** The plan, and what a write needs to check that nothing it was worked out from has changed. */
export interface PinnedAudiencePlan {
	readonly plan: AudiencePlan;
	readonly enrollments: readonly AudienceEnrollment[];
	readonly unenrolledOwners: AudienceSnapshot["unenrolledOwners"];
	/** The audience that the edit replaces. */
	readonly storedEntries: readonly CoordinatorAudienceEntry[];
	/** Removed from the group or blocked, without the devices only this Space denies. */
	readonly refusedInGroup: readonly string[];
	readonly guards: readonly AuthLinkStatement[];
	/** Numbers the memberships that become active again. */
	numbered(now: number): ReturnType<ReturnEvidence["numbered"]>;
}

const refuse = (
	reason: AudienceRefusal["reason"],
	detail: Pick<AudienceRefusal, "problem" | "subjectId"> = {},
): AudienceRefusal => ({ kind: "refused", reason, ...detail });

function validEntry(entry: CoordinatorAudienceEntry): boolean {
	const { kind, subjectId, keyFingerprint, ownershipBindingId } = entryRow(entry);
	if (!isStorableId(subjectId)) return false;
	if (kind !== "device") return true;
	return (
		/^[a-f0-9]{64}$/u.test(keyFingerprint ?? "") &&
		(ownershipBindingId === null || isStorableId(ownershipBindingId))
	);
}

const areReturnNames = (names: readonly string[]) =>
	names.every(isStorableId) && new Set(names).size === names.length;

function editRefusal({ revision, entries, returning = [] }: AudienceEdit): AudienceRefusal | null {
	const teams = entries.filter(({ kind }) => kind === "team").length;
	if (entries.length > AUDIENCE_LIMITS.entries || teams > AUDIENCE_LIMITS.teams)
		return refuse("audience_too_large");
	const valid = Number.isSafeInteger(revision) && revision >= 1 && entries.every(validEntry);
	const unique = valid && new Set(entries.map(entryKey)).size === entries.length;
	return unique && areReturnNames(returning) ? null : refuse("audience_invalid");
}

type OneSpace = AudienceReading & { readonly found: SpaceEvidence };

async function readSpace(
	backend: AudienceReadBackend,
	{ groupId, scopeId }: SpaceTarget,
	{ teams, extras, viewOnly }: Pick<AudienceReadTarget, "teams" | "extras" | "viewOnly">,
	options: StorageLayoutOptions,
	project: ProspectiveProjection = (reading) => reading,
): Promise<OneSpace | AudienceRefusal> {
	if (![groupId, scopeId].every(isStorableId)) return refuse("audience_invalid");
	const target = { groupId, spaces: idList([scopeId]), teams, extras, viewOnly };
	const stored = await readAudiences(backend, target, options);
	if (typeof stored === "string") return refuse(stored);
	const reading = project(stored);
	const [header] = reading.headers;
	if (header?.groupId !== groupId) return refuse("space_not_found");
	const found = reading.space(header);
	return found ? { ...reading, found } : refuse("audience_unavailable");
}

/** What the next edit would end because nobody has reviewed the device. */
async function missingReviews({
	snapshot,
	entries,
}: SpaceEvidence): Promise<Pick<SpaceAudience, "needsReview" | "reviewProblem">> {
	const lists = await deriveSpaceMembers(snapshot, entries);
	if (lists.kind === "unavailable") {
		const { problem, subjectId } = lists;
		return { needsReview: null, reviewProblem: { problem, subjectId } };
	}
	const needsReview = lists.lostAccess
		.filter(({ reason }) => reason === "device_not_reviewed")
		.map(({ deviceId, entryId: teamId }) => ({ deviceId, teamId }));
	return { needsReview, reviewProblem: null };
}

/** The Space's audience and members, and the devices an edit can name. */
export async function readSpaceAudience(
	backend: AudienceReadBackend,
	target: SpaceTarget,
	options: StorageLayoutOptions = {},
): Promise<SpaceAudience | AudienceRefusal> {
	const { groupId, scopeId } = target;
	const reads = { teams: storedTeams(scopeId), viewOnly: true };
	const withTeams = await readSpace(backend, target, reads, options);
	// Teams can make the evidence too large. The audience itself can still be read then.
	const tooLarge = "kind" in withTeams && withTeams.reason === "audience_too_large";
	const space = tooLarge
		? await readSpace(backend, target, { ...reads, teams: null }, options)
		: withTeams;
	if ("kind" in space) return space;
	const { snapshot, revision, entries } = space.found;
	return {
		kind: "audience",
		groupId,
		scopeId,
		coordinatorId: snapshot.coordinatorId,
		revision,
		entries,
		members: snapshot.members,
		devices: snapshot.enrollments.map((row) => ({
			deviceId: row.deviceId,
			enabled: row.enabled,
			keyFingerprint: row.keyFingerprint,
			ownershipBindingId: row.ownershipBindingId,
		})),
		...(await missingReviews(space.found)),
	};
}

/**
 * A new or changed device entry has to name the key and the ownership record the device has now,
 * or no record when it has none. The derivation accepts an older entry without a record, and
 * doesn't look at the key of a device that a Team keeps out.
 */
function changedPin(space: SpaceEvidence, entries: readonly CoordinatorAudienceEntry[]) {
	const stored = new Set(space.entries.map((entry) => JSON.stringify(entry)));
	const enrolled = new Map(space.snapshot.enrollments.map((row) => [row.deviceId, row]));
	return entries.find((entry) => {
		if (entry.kind !== "device" || stored.has(JSON.stringify(entry))) return false;
		const row = enrolled.get(entry.deviceId);
		return (
			row !== undefined &&
			(row.ownershipBindingId !== entry.ownershipBindingId ||
				row.keyFingerprint !== entry.keyFingerprint)
		);
	});
}

const teamFacts = ({ teamId, roster }: NamedTeam) => [
	teamId,
	roster && [
		roster.deviceMode,
		roster.memberIdentityIds,
		roster.removedIdentityIds,
		roster.deviceChoices.map((choice) => [
			choice.deviceId,
			choice.ownershipBindingId,
			choice.keyFingerprint,
			choice.decision,
		]),
	],
];

async function planDigest(
	plan: Omit<AudiencePlan, "digest" | "batchMs">,
	space: Parameters<typeof ownersOf>[0],
	/** What is on record about the devices that come back, unless the client doesn't know returns. */
	returnRecords: unknown,
): Promise<string> {
	const { groupId, scopeId, coordinatorId, revision, entries } = plan;
	const { gains, loses, unchanged, staysRemoved, withoutAccess, deniedForGood } = plan;
	const lostAccess = plan.lostAccess.map((loss) => Object.values(loss));
	const accountChanged = plan.accountChanged.map((row) => [row.deviceId, row.identityId]);
	const text = JSON.stringify([
		"space-audience-plan-v4",
		[groupId, scopeId, coordinatorId, revision],
		entries.map((entry) => Object.values(entryRow(entry))),
		[gains, loses, unchanged, staysRemoved, withoutAccess, deniedForGood, lostAccess],
		accountChanged,
		ownersOf(space, loses),
		keysAndOwnersOf(space, gains),
		plan.teams.map(teamFacts),
		...(plan.returning ? [["returning", plan.returning, returnRecords]] : []),
	]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const teamsIn = (entries: readonly CoordinatorAudienceEntry[]) =>
	entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : []));

/** The Teams of the new audience, and those of the stored one, which the edit may take out. */
const teamsNeeded = (scopeId: string, entries: readonly CoordinatorAudienceEntry[]): IdSource => ({
	sql: `SELECT value FROM json_each(?) UNION SELECT subject_id
	 FROM main.coordinator_space_audience_entries WHERE kind = 'team' AND scope_id = ?`,
	values: [JSON.stringify(teamsIn(entries)), scopeId],
});

const storedTeams = (scopeId: string) => teamsNeeded(scopeId, []);

function namedTeams(
	{ snapshot, entries: stored }: SpaceEvidence,
	entries: readonly CoordinatorAudienceEntry[],
): NamedTeam[] {
	const rosters = new Map(snapshot.teams.map((team) => [team.teamId, team]));
	const teamIds = new Set([...teamsIn(stored), ...teamsIn(entries)]);
	return [...teamIds].sort(compareCodepoints).map((teamId) => {
		const team = rosters.get(teamId);
		if (!team) return { teamId, roster: null };
		const { deviceMode, memberIdentityIds, deviceChoices } = team;
		const people = new Set(memberIdentityIds);
		const removedIdentityIds = team.removedIdentityIds.filter((id) => people.has(id));
		return {
			teamId,
			roster: { deviceMode, memberIdentityIds, removedIdentityIds, deviceChoices },
		};
	});
}

/**
 * The denials to store for the Teams that the edit takes out. A Team's own denial only counts while
 * the Space names the Team. The Team's roster isn't needed, so a broken one can be taken out. The
 * list fits in a value, because the read it comes from does.
 */
function denialsToStore(
	{ found, evidence }: OneSpace,
	entries: readonly CoordinatorAudienceEntry[],
): readonly string[] | AudienceRefusal {
	const kept = new Set(teamsIn(entries));
	const stored = new Set(found.deniedDeviceIds);
	const denied = new Set<string>();
	for (const teamId of teamsIn(found.entries)) {
		if (kept.has(teamId)) continue;
		const refusals = evidence.refusalsOf(teamId);
		if (!refusals)
			return refuse("audience_evidence_incomplete", {
				problem: "team_unavailable",
				subjectId: teamId,
			});
		for (const deviceId of refusals.deniedDeviceIds)
			if (!stored.has(deviceId)) denied.add(deviceId);
	}
	return [...denied].sort(compareCodepoints);
}

/** Who the new audience admits, once the denials are stored. */
async function membersAfter(
	{ found }: OneSpace,
	entries: readonly CoordinatorAudienceEntry[],
	deniedForGood: readonly string[],
): Promise<DerivedMembers | AudienceRefusal> {
	const refusedDeviceIds = [...found.snapshot.refusedDeviceIds, ...deniedForGood];
	const lists: AudienceDerivation = await deriveSpaceMembers(
		{ ...found.snapshot, refusedDeviceIds },
		entries,
	);
	if (lists.kind === "unavailable")
		return refuse("audience_evidence_incomplete", {
			problem: lists.problem,
			subjectId: lists.subjectId,
		});
	const changed = changedPin(found, entries);
	if (changed?.kind === "device")
		return refuse("audience_evidence_incomplete", {
			problem: "device_changed",
			subjectId: changed.deviceId,
		});
	return lists;
}

function withoutAccess(entries: readonly CoordinatorAudienceEntry[], listed: readonly string[]) {
	const others = new Set(listed);
	return entries.flatMap((entry) =>
		entry.kind === "device" && !others.has(entry.deviceId) ? [entry.deviceId] : [],
	);
}

/**
 * Works out what an edit would change. It writes nothing and authorizes nothing: a write has to
 * run the guards in its own batch.
 */
export async function planSpaceAudience(
	backend: AudienceReadBackend,
	input: AudienceEdit,
	options: StorageLayoutOptions = {},
): Promise<PinnedAudiencePlan | AudienceRefusal> {
	return planFrom({ backend, options }, input);
}

/**
 * The same plan with a person whom an invitation would create. Only the planner for that invitation
 * calls this, with a projection that it derives from the stored claim. It can't be committed.
 */
export async function planInvitedSpaceAudience(
	backend: AudienceReadBackend,
	input: AudienceEdit,
	{ options, project }: { options: StorageLayoutOptions; project: ProspectiveProjection },
): Promise<PinnedAudiencePlan | AudienceRefusal> {
	return planFrom({ backend, options, project }, input);
}

async function planFrom(
	{
		backend,
		options,
		project,
	}: {
		backend: AudienceReadBackend;
		options: StorageLayoutOptions;
		project?: ProspectiveProjection;
	},
	input: AudienceEdit,
): Promise<PinnedAudiencePlan | AudienceRefusal> {
	const invalid = editRefusal(input);
	if (invalid) return invalid;
	const { groupId, scopeId, revision, returning: names } = input;
	const entries = sortedEntries(input.entries);
	const target = { groupId, scopeId };
	const extras = names && returnReads(groupId, idList([scopeId]));
	const reads = { teams: teamsNeeded(scopeId, entries), extras };
	const space = await readSpace(backend, target, reads, options, project);
	if ("kind" in space) return space;
	if (space.found.revision !== revision) return refuse("audience_revision_conflict");

	const deniedForGood = denialsToStore(space, entries);
	if ("kind" in deniedForGood) return deniedForGood;
	const derived = await membersAfter(space, entries, deniedForGood);
	if (derived.kind === "refused") return derived;
	const returns = returnEvidence(space.found, space, space.extras);
	const lists = withReturns(derived, names, returns);
	if ("notReturnable" in lists)
		return refuse("device_not_returnable", { subjectId: lists.notReturnable });
	if (!withinLimits(space, [{ scopeId, ...lists }])) return refuse("audience_too_large");

	const { gains, loses, lostAccess, unchanged, staysRemoved, returning, canReturn } = lists;
	const plan = {
		kind: "plan" as const,
		groupId,
		scopeId,
		coordinatorId: space.coordinatorId,
		revision,
		entries,
		gains,
		loses,
		lostAccess,
		unchanged,
		staysRemoved,
		withoutAccess: withoutAccess(entries, [...gains, ...unchanged, ...staysRemoved]),
		deniedForGood,
		teams: namedTeams(space.found, entries),
		accountChanged: changedAccounts(space, gains),
		needsUpgradeConfirmation: gains.length > 0 && !space.hasAdded,
		returning,
		canReturn,
	};
	const digest = await planDigest(plan, space, returns.recordsOf(names ?? []));
	return {
		plan: { ...plan, batchMs: space.batchMs, digest },
		enrollments: space.evidence.enrollments,
		unenrolledOwners: space.evidence.unenrolledOwners,
		storedEntries: space.found.entries,
		refusedInGroup: space.evidence.refusedDeviceIds,
		guards: space.guards,
		numbered: (now) => returns.numbered(names ?? [], now),
	};
}
