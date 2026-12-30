import {
	type AdminWork,
	askWithin,
	type CoordinatorAudienceEntry,
	type CoordinatorEnrollment,
	coordinatorReadTeamGroupBindingsAction,
	isStrictRecipientPolicyId,
	type MemoryStore,
	type ReturningDevice,
	type SpaceAccessReview,
	spaceLossReasons,
} from "@codemem/core";

/*
 * The Teams and people that a Space can be shared with, and what the dialog says about them. A
 * Team has to be connected to the group. A person needs a device with an ownership record there,
 * because the coordinator admits no other device for a person or a Team.
 */

export interface NamedSubject {
	readonly name: string;
	/** The start of its ID, which no other one in the list starts with. */
	readonly shortId: string;
}

/** Names with the start of each ID, long enough that no other ID in the list starts the same way. */
export function labelsFor(
	names: ReadonlyMap<string, string | null | undefined>,
	ids: readonly string[],
	unnamed: string,
): (id: string) => NamedSubject {
	const all = [...new Set([...names.keys(), ...ids])];
	const shortId = (id: string) => {
		let length = 8;
		const shared = () => all.some((other) => other !== id && other.startsWith(id.slice(0, length)));
		while (length < id.length && shared()) length += 1;
		return id.slice(0, length);
	};
	return (id) => ({ name: names.get(id)?.trim() || unnamed, shortId: shortId(id) });
}

type Entries = readonly CoordinatorAudienceEntry[];

export const entryTeams = (entries: Entries) =>
	entries.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : []));
export const entryPeople = (entries: Entries) =>
	entries.flatMap((entry) => (entry.kind === "identity" ? [entry.identityId] : []));

const namesIn = (store: MemoryStore, sql: string) =>
	new Map(store.db.prepare(sql).raw().all() as [string, string | null][]);

/** This device's names for Teams and people. The coordinator has none. */
export function subjectLabels(store: MemoryStore, ids: readonly string[] = []) {
	return {
		team: labelsFor(
			namesIn(store, "SELECT team_id, display_name FROM policy_teams"),
			ids,
			"Unnamed Team",
		),
		person: labelsFor(
			namesIn(store, "SELECT actor_id, display_name FROM actors"),
			ids,
			"Unnamed person",
		),
	};
}

interface CoordinatorTarget {
	readonly remoteUrl: string;
	readonly adminSecret: string;
	readonly work?: AdminWork;
}

/** This device's active Teams that the coordinator has connected to the group. */
async function connectedTeams(
	store: MemoryStore,
	target: CoordinatorTarget,
	groupId: string,
): Promise<string[]> {
	const teamIds = store.db
		.prepare("SELECT team_id FROM policy_teams WHERE status = 'active'")
		.pluck()
		.all() as string[];
	const known = teamIds.filter((id) => isStrictRecipientPolicyId(id));
	if (known.length === 0) return [];
	const { remoteUrl, adminSecret, work } = target;
	const bindings = await askWithin(work, () =>
		coordinatorReadTeamGroupBindingsAction({ remoteUrl, adminSecret, teamIds: known }),
	);
	return bindings.flatMap((row) =>
		row.state === "bound" && row.group_id === groupId ? [row.team_id] : [],
	);
}

/** What the dialog offers. One that is listed already is offered whatever else is known of it. */
export async function readSubjects(
	store: MemoryStore,
	target: CoordinatorTarget,
	{
		groupId,
		entries,
		enrolled,
	}: { groupId: string; entries: Entries; enrolled: readonly CoordinatorEnrollment[] },
) {
	const teams = entryTeams(entries);
	const people = entryPeople(entries);
	const owners = enrolled.flatMap(({ ownership_identity_id: id }) => (id ? [id] : []));
	const teamIds = [...new Set([...teams, ...(await connectedTeams(store, target, groupId))])];
	const identityIds = [...new Set([...people, ...owners])];
	const label = subjectLabels(store, [...teamIds, ...identityIds]);
	const byName = (a: NamedSubject, b: NamedSubject) =>
		a.name.localeCompare(b.name) || a.shortId.localeCompare(b.shortId);
	return {
		teams: teamIds
			.map((teamId) => ({ teamId, ...label.team(teamId), selected: teams.includes(teamId) }))
			.sort(byName),
		people: identityIds
			.map((identityId) => ({
				identityId,
				...label.person(identityId),
				selected: people.includes(identityId),
			}))
			.sort(byName),
	};
}

/** What a preview says about new Teams and people, for the page to show. */
export function describeSharing(
	store: MemoryStore,
	{
		replacedDeviceIds,
		keptCoveredDeviceIds,
		keptOwnEntries,
		addedTeams,
		needsReview,
	}: SpaceAccessReview,
	device: (deviceId: string) => NamedSubject,
) {
	const ids = addedTeams.flatMap(({ teamId, identityIds }) => [teamId, ...identityIds]);
	const label = subjectLabels(store, [...ids, ...needsReview.map(({ teamId }) => teamId)]);
	const withId = (deviceId: string) => ({ deviceId, ...device(deviceId) });
	const kept = (hasRecord: boolean) =>
		keptOwnEntries
			.filter((row) => row.hasOwnershipRecord === hasRecord)
			.filter(({ deviceId }) => !keptCoveredDeviceIds.includes(deviceId))
			.map(({ deviceId }) => device(deviceId));
	return {
		/** No longer listed on their own, because a new Team or person covers them. */
		coveredNow: replacedDeviceIds.map(withId),
		/** Covered as well, and chosen to keep their direct access. */
		keptDirect: keptCoveredDeviceIds.map(withId),
		stillOnTheirOwn: kept(true),
		/** No Team or person can cover these until their owner signs in on them. */
		withoutOwnershipRecord: kept(false),
		addedTeams: addedTeams.map(({ teamId, deviceMode, identityIds }) => ({
			...label.team(teamId),
			people: identityIds.map(label.person),
			takesReviewedOnly: deviceMode === "reviewed_allowlist",
		})),
		/** Nothing is saved while a Team still has to review one of these. */
		needsReview: needsReview.map(({ deviceId, teamId }) => ({
			...withId(deviceId),
			team: { teamId, ...label.team(teamId) },
		})),
	};
}

/** Everything on record about devices that lost a Space and that the change adds back. */
export function describeReturning(
	store: MemoryStore,
	returning: readonly ReturningDevice[],
	device: (deviceId: string) => NamedSubject,
) {
	const teamIds = returning.flatMap((lost) => [
		...lost.teamRemovals.map(({ teamId }) => teamId),
		...lost.reasons.flatMap(({ entryId }) => entryId ?? []),
	]);
	const people = returning.flatMap((lost) => [
		...lost.teamRemovals.map(({ identityId }) => identityId),
		...[lost.ownerIdentityId, lost.identityId].flatMap((id) => id ?? []),
	]);
	const label = subjectLabels(store, [...teamIds, ...people]);
	return returning.map((lost) => {
		const person = lost.ownerIdentityId ?? lost.identityId;
		return {
			...device(lost.deviceId),
			person: person === null ? null : label.person(person),
			endedAt: lost.endedAt,
			reasons: spaceLossReasons(lost).map(({ text, teamId }) => ({
				text,
				team: teamId === null ? null : label.team(teamId),
			})),
			/** Its latest removal from the group. */
			removal: lost.removal,
			/** The person stays out of these Teams. */
			teamRemovals: lost.teamRemovals.map(({ teamId, identityId, removedAt }) => ({
				team: label.team(teamId),
				person: label.person(identityId),
				removedAt,
			})),
			keyFingerprint: lost.keyFingerprint,
			/** The key it had access with, when that is on record. */
			earlierKeyFingerprint: lost.earlierKeyFingerprint,
		};
	});
}

const nameWithId = ({ name, shortId }: NamedSubject) => `${name} (${shortId})`;

/** What on the coordinator doesn't allow a change, in words, or null for anything else. */
export function evidenceDetail(
	store: MemoryStore,
	{ problem, subjectId }: { readonly problem?: string; readonly subjectId?: string },
	device: (deviceId: string) => NamedSubject,
): string | null {
	if (!subjectId) return null;
	const label = subjectLabels(store, [subjectId]);
	switch (problem) {
		case "ownership_unverified":
			return `${nameWithId(device(subjectId))} is enrolled for one of these people, but has no matching ownership record. Its owner has to sign in with Google in the Viewer on that device.`;
		case "identity_unknown":
			return `No device of ${nameWithId(label.person(subjectId))} has an ownership record, so this Space can't be shared with them.`;
		case "team_unavailable":
			return `The coordinator has no usable member list for ${nameWithId(label.team(subjectId))}.`;
		default:
			return null;
	}
}
