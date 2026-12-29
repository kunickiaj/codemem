import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { matchesEnrollmentKeyEvidence } from "./coordinator-team-roster-choice-evidence.js";
import { compareCodepoints, isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

type Choice = TeamRosterContents["deviceChoices"][number];

export type CoordinatorAudienceEntry =
	| {
			readonly kind: "device";
			readonly deviceId: string;
			readonly keyFingerprint: string;
			/** Null when the device had no ownership record when the entry was written. */
			readonly ownershipBindingId: string | null;
	  }
	| { readonly kind: "identity"; readonly identityId: string }
	| { readonly kind: "team"; readonly teamId: string };

type DeviceEntry = Extract<CoordinatorAudienceEntry, { kind: "device" }>;

export interface AudienceBoundary {
	readonly scopeId: string;
	readonly groupId: string;
	readonly coordinatorId: string;
}

export interface AudienceEnrollment {
	readonly deviceId: string;
	readonly identityId: string | null;
	readonly enabled: number;
	readonly keyId: string | null;
	readonly publicKey: string;
	readonly keyFingerprint: string;
	readonly ownerIdentityId: string | null;
	readonly ownerCoordinatorId: string | null;
	readonly ownerKeyId: string | null;
	readonly ownershipBindingId: string | null;
	/** The key is blocked, or belongs to a device removed from this group. */
	readonly keyRefused: number;
	/** The group once removed this device or one with its key, also when a rejoin has lifted that. */
	readonly removedBefore: number;
}

export interface AudienceTeam extends TeamRosterContents {
	readonly revision: number;
	readonly teamId: string;
	readonly removedIdentityIds: readonly string[];
	readonly deniedDeviceIds: readonly string[];
}

export interface AudienceMember {
	readonly deviceId: string;
	readonly status: "active" | "revoked";
	/** False when the Space's epoch or source moved on, so the membership gives no access. */
	readonly current: boolean;
	/** Whether it names exactly the Space's own source. A current one can leave that out. */
	readonly sameSource: boolean;
}

/**
 * Internal evidence, never request input. Everything comes from one read of
 * this boundary. Leave out a Team whose roster, removals or denials could not
 * be read, so that an entry naming it fails.
 */
export interface AudienceSnapshot extends AudienceBoundary {
	readonly enrollments: readonly AudienceEnrollment[];
	readonly ledgerIdentityIds: readonly string[];
	/** Devices refused by ID, enrolled or not: removed, blocked, or denied for this Space. */
	readonly refusedDeviceIds: readonly string[];
	readonly teams: readonly AudienceTeam[];
	readonly members: readonly AudienceMember[];
	/** Whom an active member belongs to that isn't enrolled here. Explains a loss, admits nobody. */
	readonly unenrolledOwners: readonly { readonly deviceId: string; readonly identityId: string }[];
}

export type AudienceProblem =
	| "evidence_incomplete"
	| "entry_invalid"
	| "device_not_enrolled"
	| "device_changed"
	| "device_key_unverified"
	| "ownership_unverified"
	| "identity_unknown"
	| "team_unavailable"
	| "team_choice_changed"
	| "member_not_enrolled"
	| "membership_out_of_date";

/** Why a refused device has no access, the decisive reason first. */
const REFUSAL_REASONS = ["device_refused", "device_excluded", "device_not_reviewed"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/**
 * Why a device loses its access although the audience still names it. For `device_refused`, each
 * entry that names the device. Otherwise each Team that excludes it, or hasn't reviewed it.
 */
export interface AccessLoss {
	readonly deviceId: string;
	readonly entryKind: CoordinatorAudienceEntry["kind"];
	readonly entryId: string;
	readonly reason: RefusalReason;
	/** False when an admin can undo this and then give the Space back, until its next edit. */
	readonly permanent: boolean;
}

/** A Team that takes reviewed devices only, and a device of its people that it hasn't reviewed. */
export interface MissingReview {
	readonly deviceId: string;
	readonly teamId: string;
}

/** The devices that a Team edit includes for the first time. */
export interface NewReviews {
	readonly teamId: string;
	readonly deviceIds: ReadonlySet<string>;
}

export interface DerivedMembers {
	readonly kind: "complete";
	readonly gains: readonly string[];
	readonly loses: readonly string[];
	/** By device ID. A device in `loses` that isn't here has no entry left. */
	readonly lostAccess: readonly AccessLoss[];
	/** Devices in `unchanged` that only `keptByNewReview` keeps, with each Team still to review them. */
	readonly needsReview: readonly MissingReview[];
	readonly unchanged: readonly string[];
	/** The audience admits these, but their membership was revoked and stays revoked. */
	readonly staysRemoved: readonly string[];
}

export type AudienceDerivation =
	| DerivedMembers
	| {
			readonly kind: "unavailable";
			readonly problem: AudienceProblem;
			readonly subjectId: string | null;
	  };

class AudienceUnavailable extends Error {
	constructor(
		readonly problem: AudienceProblem,
		readonly subjectId: string | null = null,
	) {
		super(problem);
	}
}

/** Evidence about another device can be out of date. That stops an edit, but not this device. */
export const onlyAbout = (deviceId: string, snapshot: AudienceSnapshot): AudienceSnapshot => {
	const ofDevice = (row: { readonly deviceId: string }) => row.deviceId === deviceId;
	return {
		...snapshot,
		enrollments: snapshot.enrollments.filter(ofDevice),
		members: snapshot.members.filter(ofDevice),
		teams: snapshot.teams.map((team) => ({
			...team,
			deviceChoices: team.deviceChoices.filter(ofDevice),
		})),
	};
};

export function isAudienceId(value: unknown): value is string {
	return isStrictRecipientPolicyId(value) && value.isWellFormed();
}

/** Whether the device's stored fingerprint and key ID belong to its public key. */
export type KeyCheck = (row: AudienceEnrollment) => Promise<boolean>;

/** Checks each enrollment once. Pass the same check on when deriving several Spaces. */
export function keyCheck(): KeyCheck {
	const checked = new Map<AudienceEnrollment, Promise<boolean>>();
	return (row) => {
		const known = checked.get(row) ?? matchesEnrollmentKeyEvidence(row, row.keyFingerprint);
		checked.set(row, known);
		return known;
	};
}

interface Evidence {
	readonly snapshot: AudienceSnapshot;
	readonly hasKey: KeyCheck;
	readonly inventory: ReadonlyMap<string, AudienceEnrollment>;
	readonly refused: ReadonlySet<string>;
	readonly active: ReadonlySet<string>;
	readonly revoked: ReadonlySet<string>;
}

function uniqueIds(ids: readonly string[]): Set<string> {
	const unique = new Set(ids);
	if (unique.size !== ids.length || !ids.every(isAudienceId))
		throw new AudienceUnavailable("evidence_incomplete");
	return unique;
}

function isFlag(value: number): boolean {
	return value === 0 || value === 1;
}

function checkEvidence(snapshot: AudienceSnapshot, hasKey: KeyCheck): Evidence {
	const { enrollments, members, teams, scopeId, groupId, coordinatorId } = snapshot;
	uniqueIds(enrollments.map((row) => row.deviceId));
	uniqueIds(members.map((member) => member.deviceId));
	uniqueIds(teams.map((team) => team.teamId));
	if (
		![scopeId, groupId, coordinatorId].every(isAudienceId) ||
		!enrollments.every((row) => [row.enabled, row.keyRefused, row.removedBefore].every(isFlag)) ||
		!members.every(({ status }) => status === "active" || status === "revoked") ||
		!snapshot.refusedDeviceIds.every(isAudienceId)
	)
		throw new AudienceUnavailable("evidence_incomplete");
	const withStatus = (status: AudienceMember["status"]) =>
		new Set(members.filter((member) => member.status === status).map((row) => row.deviceId));
	const refusedByKey = enrollments.filter((row) => row.keyRefused === 1);
	return {
		snapshot,
		hasKey,
		inventory: new Map(enrollments.map((row) => [row.deviceId, row])),
		refused: new Set([...snapshot.refusedDeviceIds, ...refusedByKey.map((row) => row.deviceId)]),
		active: withStatus("active"),
		revoked: withStatus("revoked"),
	};
}

/**
 * A refusal needs no other evidence. A device that is turned off keeps a
 * membership the audience still allows, but never gets a new one.
 */
function canReceive(evidence: Evidence, row: AudienceEnrollment): boolean {
	if (evidence.refused.has(row.deviceId)) return false;
	return row.enabled === 1 || evidence.active.has(row.deviceId);
}

async function requireKey({ hasKey }: Evidence, row: AudienceEnrollment): Promise<void> {
	if (!(await hasKey(row))) throw new AudienceUnavailable("device_key_unverified", row.deviceId);
}

async function admitDevice(evidence: Evidence, entry: DeviceEntry): Promise<string[]> {
	const { deviceId, keyFingerprint, ownershipBindingId } = entry;
	if (
		!isAudienceId(deviceId) ||
		!/^[a-f0-9]{64}$/u.test(keyFingerprint) ||
		(ownershipBindingId !== null && !isAudienceId(ownershipBindingId))
	)
		throw new AudienceUnavailable("entry_invalid");
	if (evidence.refused.has(deviceId)) return [];
	const row = evidence.inventory.get(deviceId);
	if (!row) throw new AudienceUnavailable("device_not_enrolled", deviceId);
	if (!canReceive(evidence, row)) return [];
	// A first ownership record does not change which device the entry names. A different one can.
	if (
		row.keyFingerprint !== keyFingerprint ||
		(ownershipBindingId !== null && row.ownershipBindingId !== ownershipBindingId)
	)
		throw new AudienceUnavailable("device_changed", deviceId);
	await requireKey(evidence, row);
	return [deviceId];
}

/** Whether the enrollment and this coordinator's ownership record agree on the owner and key. */
export function isOwnedDevice(row: AudienceEnrollment, coordinatorId: string): boolean {
	return (
		row.identityId === row.ownerIdentityId &&
		row.ownerCoordinatorId === coordinatorId &&
		row.keyId === row.ownerKeyId
	);
}

function requireOwnership(row: AudienceEnrollment, coordinatorId: string): void {
	if (!isOwnedDevice(row, coordinatorId))
		throw new AudienceUnavailable("ownership_unverified", row.deviceId);
}

/** Whether either record names one of these people, so that a disagreement is noticed. */
const mayBelongTo = (row: AudienceEnrollment, identityIds: ReadonlySet<string>) =>
	[row.identityId, row.ownerIdentityId].some((id) => identityIds.has(id ?? ""));

async function admitIdentities(
	evidence: Evidence,
	identityIds: ReadonlySet<string>,
	check: (row: AudienceEnrollment) => void = () => {},
): Promise<string[]> {
	const admitted: string[] = [];
	for (const row of evidence.inventory.values()) {
		if (!mayBelongTo(row, identityIds) || !canReceive(evidence, row)) continue;
		requireOwnership(row, evidence.snapshot.coordinatorId);
		await requireKey(evidence, row);
		check(row);
		admitted.push(row.deviceId);
	}
	return admitted;
}

const teamIn = ({ teams }: AudienceSnapshot, teamId: string) =>
	teams.find((candidate) => candidate.teamId === teamId);

function checkTeam(evidence: Evidence, teamId: string): AudienceTeam {
	const team = teamIn(evidence.snapshot, teamId);
	const ids = [team?.memberIdentityIds, team?.removedIdentityIds, team?.deniedDeviceIds];
	const choices = team?.deviceChoices ?? [];
	if (
		!team ||
		!Number.isSafeInteger(team.revision) ||
		team.revision < 1 ||
		(team.deviceMode !== "person_all_devices" && team.deviceMode !== "reviewed_allowlist") ||
		!ids.every((list) => Array.isArray(list) && list.every(isAudienceId)) ||
		new Set(choices.map((choice) => choice.deviceId)).size !== choices.length ||
		!choices.every(({ deviceId }) => isAudienceId(deviceId)) ||
		!choices.every(({ decision }) => decision === "included" || decision === "excluded")
	)
		throw new AudienceUnavailable("team_unavailable", isAudienceId(teamId) ? teamId : null);
	return team;
}

/** A choice about an older key or owner says nothing certain about this one. */
const isAbout = (choice: Choice, row: AudienceEnrollment) =>
	choice.ownershipBindingId === row.ownershipBindingId &&
	choice.keyFingerprint === row.keyFingerprint;

const choicesWith = ({ deviceChoices }: AudienceTeam, decision: Choice["decision"]) =>
	new Map(
		deviceChoices
			.filter((choice) => choice.decision === decision)
			.map((choice) => [choice.deviceId, choice]),
	);

interface TeamRefusals {
	readonly teamId: string;
	readonly refused: ReadonlyMap<string, RefusalReason>;
	/** Devices the Team may refuse, with what stops it from being certain. */
	readonly unsure: ReadonlyMap<string, AudienceProblem>;
}

/** What a Team that takes reviewed devices only does with the devices of the people on its roster. */
function unreviewedDevices(
	{ inventory, snapshot }: Evidence,
	team: AudienceTeam,
): Pick<TeamRefusals, "unsure"> & { readonly notReviewed: readonly string[] } {
	const notReviewed: string[] = [];
	const unsure = new Map<string, AudienceProblem>();
	const people = new Set(team.memberIdentityIds);
	const included = choicesWith(team, "included");
	for (const row of inventory.values()) {
		const choice = included.get(row.deviceId);
		if (choice) {
			if (!isAbout(choice, row)) unsure.set(row.deviceId, "team_choice_changed");
		} else if (mayBelongTo(row, people)) {
			if (isOwnedDevice(row, snapshot.coordinatorId)) notReviewed.push(row.deviceId);
			else unsure.set(row.deviceId, "ownership_unverified");
		}
	}
	return { notReviewed, unsure };
}

/**
 * The devices a Team keeps out of every Space that names it, whichever entry would admit them:
 * - a device with a denial for the Team, or that its roster excludes, whatever its key or owner is
 * - when the Team takes reviewed devices only, a device that nobody has reviewed and whose person
 *   the roster lists. A removed person stays listed. A removal alone doesn't make its person
 *   someone the Team knew
 */
function refusalsOf(evidence: Evidence, team: AudienceTeam): TeamRefusals {
	const { notReviewed, unsure } =
		team.deviceMode === "reviewed_allowlist"
			? unreviewedDevices(evidence, team)
			: { notReviewed: [], unsure: new Map() };
	const refused = new Map<string, RefusalReason>();
	// The decisive reason for a device is set last.
	for (const deviceId of notReviewed) refused.set(deviceId, "device_not_reviewed");
	for (const deviceId of choicesWith(team, "excluded").keys())
		refused.set(deviceId, "device_excluded");
	for (const deviceId of team.deniedDeviceIds) refused.set(deviceId, "device_refused");
	return { teamId: team.teamId, refused, unsure };
}

/** The people who can get something from the Team. */
function currentMembers(team: AudienceTeam): Set<string> {
	const removed = new Set(team.removedIdentityIds);
	return new Set(team.memberIdentityIds.filter((id) => !removed.has(id)));
}

async function admitTeam(evidence: Evidence, team: AudienceTeam): Promise<string[]> {
	const people = currentMembers(team);
	const included = choicesWith(team, "included");
	const missing = [...included.keys()].find(
		(deviceId) => !evidence.inventory.has(deviceId) && !evidence.refused.has(deviceId),
	);
	// An included device that is no longer enrolled, with no removal on record, may be rejoining.
	if (people.size > 0 && missing) throw new AudienceUnavailable("device_not_enrolled", missing);
	// Every other device of these people is refused by now, unless the Team takes them all.
	return admitIdentities(evidence, people, (row) => {
		const choice = included.get(row.deviceId);
		if (choice && !isAbout(choice, row))
			throw new AudienceUnavailable("team_choice_changed", row.deviceId);
	});
}

function admitEntry(evidence: Evidence, entry: CoordinatorAudienceEntry): Promise<string[]> {
	switch (entry.kind) {
		case "device":
			return admitDevice(evidence, entry);
		case "identity":
			if (!evidence.snapshot.ledgerIdentityIds.includes(entry.identityId))
				throw new AudienceUnavailable(
					"identity_unknown",
					isAudienceId(entry.identityId) ? entry.identityId : null,
				);
			return admitIdentities(evidence, new Set([entry.identityId]));
		case "team":
			return admitTeam(evidence, checkTeam(evidence, entry.teamId));
		default:
			throw new AudienceUnavailable("entry_invalid");
	}
}

const entryId = (entry: CoordinatorAudienceEntry) => {
	if (entry.kind === "device") return entry.deviceId;
	return entry.kind === "team" ? entry.teamId : entry.identityId;
};

/** Says which entries name a device or its person, whether or not they admit it. */
function namingEntries(
	{ inventory, snapshot }: Evidence,
	audience: readonly CoordinatorAudienceEntry[],
) {
	const teams = new Map(snapshot.teams.map((team) => [team.teamId, team]));
	const peopleOf = (entry: CoordinatorAudienceEntry) => {
		if (entry.kind === "identity") return new Set([entry.identityId]);
		const team = entry.kind === "team" ? teams.get(entry.teamId) : undefined;
		return team ? currentMembers(team) : new Set<string>();
	};
	const people = new Map(audience.map((entry) => [entry, peopleOf(entry)]));
	const owners = new Map(snapshot.unenrolledOwners.map((row) => [row.deviceId, row.identityId]));
	return (deviceId: string) => {
		const row = inventory.get(deviceId);
		return audience.filter((entry) => {
			if (entry.kind === "device") return entry.deviceId === deviceId;
			const named = people.get(entry) ?? new Set<string>();
			return row ? mayBelongTo(row, named) : named.has(owners.get(deviceId) ?? "");
		});
	};
}

/** The reason that decides, and the Teams it comes from. */
function decisiveRefusal(refused: ReadonlySet<string>, teams: readonly TeamRefusals[], id: string) {
	const teamsWith = (reason: RefusalReason) =>
		teams.filter((team) => team.refused.get(id) === reason).map(({ teamId }) => teamId);
	if (refused.has(id)) return { reason: "device_refused" as const, teamIds: [] };
	const reason = REFUSAL_REASONS.find((candidate) => teamsWith(candidate).length > 0);
	return reason ? { reason, teamIds: teamsWith(reason) } : null;
}

/**
 * The devices that keep a membership although another Team of the Space still has to review them.
 * An admin can review for one Team at a time, so without this the first review would end the
 * access. It covers a device that this edit includes for the first time, that has a membership,
 * and whose person is on the edited Team's roster, so that Team admits it. Everything else that
 * refuses the device still does: a removal, a block, a denial, an exclusion, or the recorded
 * removal of its person from any Team of the Space.
 */
function keptByNewReview(
	{ snapshot, inventory, refused, active }: Evidence,
	refusals: readonly TeamRefusals[],
	{ teamId, deviceIds }: NewReviews,
): Map<string, string[]> {
	const kept = new Map<string, string[]>();
	const teams = refusals.map((team) => ({ ...team, team: teamIn(snapshot, team.teamId) }));
	const edited = teams.find((team) => team.teamId === teamId)?.team;
	if (edited?.deviceMode !== "reviewed_allowlist") return kept;
	const people = currentMembers(edited);
	for (const deviceId of deviceIds) {
		const row = inventory.get(deviceId);
		if (!row || refused.has(deviceId) || !active.has(deviceId)) continue;
		if (!people.has(row.identityId ?? "")) continue;
		const refusing = teams.filter((team) => team.refused.has(deviceId));
		// A Team answers this only for a device whose ownership record it could check.
		const onlyUnreviewed = refusing.every(
			(team) => team.refused.get(deviceId) === "device_not_reviewed",
		);
		const personRemoved = teams.some(({ team }) =>
			mayBelongTo(row, new Set(team?.removedIdentityIds)),
		);
		if (!onlyUnreviewed || personRemoved) continue;
		const teamIds = refusing.map((team) => team.teamId);
		kept.set(deviceId, teamIds);
	}
	return kept;
}

/** Whether something other than a Team's review keeps the device from ever getting the Space back. */
function endsForGood(
	{ inventory, snapshot }: Evidence,
	teams: readonly TeamRefusals[],
	id: string,
) {
	const row = inventory.get(id);
	if (!row || row.removedBefore === 1) return true;
	if (!snapshot.members.every((member) => member.deviceId !== id || member.sameSource)) return true;
	return teams.some(({ teamId }) =>
		mayBelongTo(row, new Set(teamIn(snapshot, teamId)?.removedIdentityIds)),
	);
}

/** Why each of these devices has no access, for those that the audience still names. */
function explainLosses(
	{ evidence, teams }: { evidence: Evidence; teams: readonly TeamRefusals[] },
	audience: readonly CoordinatorAudienceEntry[],
	lost: readonly string[],
): AccessLoss[] {
	if (lost.length === 0) return [];
	const naming = namingEntries(evidence, audience);
	return lost.flatMap((deviceId) => {
		const named = naming(deviceId);
		const refusal = decisiveRefusal(evidence.refused, teams, deviceId);
		if (named.length === 0 || !refusal) return [];
		const { reason, teamIds } = refusal;
		const entries: Pick<AccessLoss, "entryKind" | "entryId">[] =
			reason === "device_refused"
				? named.map((entry) => ({ entryKind: entry.kind, entryId: entryId(entry) }))
				: teamIds.map((teamId) => ({ entryKind: "team", entryId: teamId }));
		const permanent = reason === "device_refused" || endsForGood(evidence, teams, deviceId);
		const order = (entry: (typeof entries)[number]) => `${entry.entryKind} ${entry.entryId}`;
		return entries
			.sort((a, b) => compareCodepoints(order(a), order(b)))
			.map((entry) => ({ deviceId, ...entry, reason, permanent }));
	});
}

function compareMembers(
	evidence: Evidence,
	admitted: ReadonlySet<string>,
): Omit<DerivedMembers, "lostAccess" | "needsReview"> {
	const { active, revoked, inventory, refused, snapshot } = evidence;
	for (const { deviceId, status, current } of snapshot.members) {
		if (status === "revoked") continue;
		if (!inventory.has(deviceId) && !refused.has(deviceId))
			throw new AudienceUnavailable("member_not_enrolled", deviceId);
		if (!current && admitted.has(deviceId))
			throw new AudienceUnavailable("membership_out_of_date", deviceId);
	}
	const sorted = (ids: Iterable<string>, keep: (id: string) => boolean) =>
		[...ids].filter(keep).sort(compareCodepoints);
	return {
		kind: "complete",
		gains: sorted(admitted, (id) => !active.has(id) && !revoked.has(id)),
		loses: sorted(active, (id) => !admitted.has(id)),
		unchanged: sorted(active, (id) => admitted.has(id)),
		staysRemoved: sorted(admitted, (id) => revoked.has(id)),
	};
}

/**
 * Compares a Space's members with the devices its audience admits, at the time
 * of the snapshot. Missing or conflicting evidence returns a problem and never
 * an empty list. The result authorizes nothing. A write has to check all of
 * this evidence again in its own transaction.
 */
export async function deriveSpaceMembers(
	snapshot: AudienceSnapshot,
	audience: readonly CoordinatorAudienceEntry[],
	hasKey: KeyCheck = keyCheck(),
	newReviews: NewReviews | null = null,
): Promise<AudienceDerivation> {
	try {
		const checked = checkEvidence(snapshot, hasKey);
		const teams = audience.flatMap((entry) =>
			entry.kind === "team" ? [refusalsOf(checked, checkTeam(checked, entry.teamId))] : [],
		);
		const kept = newReviews
			? keptByNewReview(checked, teams, newReviews)
			: new Map<string, string[]>();
		const refusedByTeam = teams.flatMap((team) => [...team.refused.keys()]);
		const refused = new Set([
			...checked.refused,
			...refusedByTeam.filter((deviceId) => !kept.has(deviceId)),
		]);
		const evidence = { ...checked, refused };
		const admitted = new Set<string>();
		for (const entry of audience)
			for (const deviceId of await admitEntry(evidence, entry)) admitted.add(deviceId);
		for (const [deviceId, problem] of teams.flatMap(({ unsure }) => [...unsure]))
			if (admitted.has(deviceId)) throw new AudienceUnavailable(problem, deviceId);
		const members = compareMembers(evidence, admitted);
		const lostAccess = explainLosses({ evidence: checked, teams }, audience, members.loses);
		const needsReview = members.unchanged.flatMap((deviceId) =>
			(kept.get(deviceId) ?? [])
				.toSorted(compareCodepoints)
				.map((teamId) => ({ deviceId, teamId })),
		);
		return { ...members, lostAccess, needsReview };
	} catch (error) {
		if (!(error instanceof AudienceUnavailable)) throw error;
		return { kind: "unavailable", problem: error.problem, subjectId: error.subjectId };
	}
}
