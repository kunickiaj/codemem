import type { ExportedTeam, RefusalExport } from "./adoption-refusal-export.js";
import {
	type AudienceEnrollment,
	type AudienceMember,
	type CoordinatorAudienceEntry,
	isOwnedDevice,
	type KeyCheck,
	keyCheck,
} from "./coordinator-audience-derivation.js";
import { groupBy } from "./coordinator-audience-evidence.js";
import { AUDIENCE_LIMITS } from "./coordinator-space-audience-read.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";
import { canonicalRecipientPolicyJson, compareCodepoints } from "./recipient-policy-identifiers.js";
import type { ScopeRefusal, ScopeRefusalReason } from "./scope-refusal.js";

/*
 * What adopting a group would store and end. The preview and the adoption both use it, so the
 * preview can't promise something else. It reads and writes nothing.
 *
 * It never adds access. A Space keeps the devices that have access now, less those that the
 * coordinator or an admin device refuses.
 */

/** What one adoption may write. */
export const ADOPTION_LIMITS = { memberships: 10_000, denials: 10_000 } as const;
/** How many Spaces one stop names. It counts the others, so that the answer can't grow with them. */
export const NAMED_SPACES = 20;

/** What a Space and its memberships have to agree on. It decides whether a membership is current. */
export interface AdoptionSource {
	readonly groupId: string | null;
	readonly coordinatorId: string | null;
	readonly manifestIssuerDeviceId: string | null;
	readonly manifestHash: string | null;
}

export interface AdoptionMember extends AudienceMember {
	readonly membershipEpoch: number;
	readonly source: AdoptionSource;
}

export interface AdoptionSpace {
	readonly scopeId: string;
	readonly source: AdoptionSource;
	readonly coordinatorId: string | null;
	readonly membershipEpoch: number;
	/** The devices with a stored denial for this Space. */
	readonly deniedDeviceIds: readonly string[];
	readonly members: readonly AdoptionMember[];
}

export interface AdoptionTeam {
	readonly teamId: string;
	/** The group that the coordinator has bound the Team to. */
	readonly groupId: string;
	readonly removedIdentityIds: readonly string[];
	readonly deniedDeviceIds: readonly string[];
}

/** The group on the coordinator, from one read. The digest covers every field. */
export interface AdoptionSnapshot {
	readonly groupId: string;
	/** The coordinator's own ID. Null when none is configured. */
	readonly coordinatorId: string | null;
	readonly enrollments: readonly AudienceEnrollment[];
	/** Removed from the group, or blocked. */
	readonly refusedDeviceIds: readonly string[];
	/** The people with an ownership record on this coordinator. */
	readonly ledgerIdentityIds: readonly string[];
	/** Every active Space. */
	readonly spaces: readonly AdoptionSpace[];
	readonly archivedSpaces: number;
	/** The group's Teams, and each exported Team that is bound to another group. */
	readonly teams: readonly AdoptionTeam[];
	/**
	 * The number of the group's newest removal, from any Team. Removals are only ever added, so
	 * this changes with each one. 0 when there is none.
	 */
	readonly newestRemoval: number;
}

export interface AdoptionInput {
	readonly snapshot: AdoptionSnapshot;
	/** From this group. Each one can only end access or stop the adoption. */
	readonly exports: readonly RefusalExport[];
}

type DeviceEntry = Extract<CoordinatorAudienceEntry, { kind: "device" }>;

const UNDECIDED = ["ending_unfinished", "team_held", "team_in_conflict", "not_reviewed"] as const;
type UndecidedReason = (typeof UNDECIDED)[number];

export type AdoptionEndingReason =
	/** Removed from the group, blocked, or denied for the Space. */
	| "refused_by_coordinator"
	| "not_enrolled"
	/** The Space's epoch or source has moved on, so the membership gives no access now either. */
	| "membership_out_of_date"
	| Exclude<ScopeRefusalReason, UndecidedReason>;

export interface AdoptionEnding {
	readonly deviceId: string;
	readonly reason: AdoptionEndingReason;
	/** The Teams that give the reason, when it comes from an admin device. */
	readonly teamIds: readonly string[];
}

export interface AdoptionSpacePlan {
	readonly scopeId: string;
	/** Who keeps access. */
	readonly entries: readonly DeviceEntry[];
	/** Who loses the membership, for good. */
	readonly endings: readonly AdoptionEnding[];
	/** Who never gets this Space again, whether or not they have a membership now. */
	readonly deniedForGood: readonly string[];
	/** Devices without a membership that a Team still has to review. */
	readonly waitingForReview: readonly string[];
}

export interface AdoptionTeamPlan {
	readonly teamId: string;
	/** Null when no roster is stored. `withoutRoster` then says why. */
	readonly contents: TeamRosterContents | null;
	readonly withoutRoster: "no_records" | "not_active" | "not_bound" | null;
	/** People who are left off the roster. An admin can add them later. */
	readonly peopleLeftOff: readonly {
		readonly identityId: string;
		readonly reason: "no_ownership_record" | "removal_not_recorded";
	}[];
	/** Devices that a Team includes and that the coordinator can't tie to a person. */
	readonly reviewsLeftOff: readonly string[];
	/** The Team never admits these again. */
	readonly deniedForGood: readonly { readonly deviceId: string; readonly keyFingerprint: string }[];
}

export type AdoptionStop =
	| { readonly kind: "coordinator_without_id" }
	| { readonly kind: "no_export" }
	| {
			readonly kind: "space_without_coordinator" | "space_of_other_coordinator";
			readonly scopeId: string;
	  }
	/** The admin device reaches the coordinator at a URL that isn't the coordinator's own ID. */
	| {
			readonly kind: "exported_for_other_coordinator";
			readonly exportedByDeviceId: string;
			readonly coordinatorId: string;
	  }
	/** The admin device's export doesn't have `count` Spaces, of which `scopeIds` names the first. */
	| {
			readonly kind: "spaces_not_checked";
			readonly exportedByDeviceId: string;
			readonly count: number;
			readonly scopeIds: readonly string[];
	  }
	/** The device has access, and nobody has decided yet whether it keeps it. */
	| {
			readonly kind: "access_undecided";
			readonly scopeId: string;
			readonly deviceId: string;
			readonly reason: UndecidedReason;
			readonly teamIds: readonly string[];
	  }
	/** The enrolled key and its stored fingerprint or ID don't match. No later edit would work. */
	| { readonly kind: "device_key_unverified"; readonly scopeId: string; readonly deviceId: string }
	| {
			readonly kind: "team_held" | "team_quarantined" | "team_in_conflict" | "team_not_bound";
			readonly teamId: string;
	  }
	| {
			readonly kind: "too_large";
			readonly what: "devices" | "memberships" | "denials" | "people" | "reviews";
			readonly count: number;
			readonly limit: number;
	  };

export interface AdoptionPlan {
	readonly groupId: string;
	readonly coordinatorId: string | null;
	/** The group can be adopted only when this is empty. The rest is worked out either way. */
	readonly stops: readonly AdoptionStop[];
	readonly spaces: readonly AdoptionSpacePlan[];
	readonly teams: readonly AdoptionTeamPlan[];
	readonly archivedSpaces: number;
	/** Names everything that the plan was worked out from. */
	readonly digest: string;
}

/*
 * What an admin device's reason does to a device with access. The first reason in this order that
 * the device has decides. Ending access can't be undone, so a reason that an admin or a finished
 * job can still lift stops the adoption, unless another reason keeps the device out anyway.
 */
const REASONS: readonly ScopeRefusalReason[] = [
	"left_out_by_recovery",
	"left_out_by_setup",
	"ending_unfinished",
	"team_held",
	"team_in_conflict",
	"excluded",
	"not_reviewed",
	"person_removed",
	"no_other_access",
];

const isUndecided = (reason: ScopeRefusalReason): reason is UndecidedReason =>
	(UNDECIDED as readonly string[]).includes(reason);
const isPermanent = (reason: ScopeRefusalReason) =>
	reason === "left_out_by_recovery" || reason === "left_out_by_setup";

const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort(compareCodepoints);
const byDevice = (a: { readonly deviceId: string }, b: { readonly deviceId: string }) =>
	compareCodepoints(a.deviceId, b.deviceId);

function decisiveRefusal(refusals: readonly ScopeRefusal[]) {
	const reason = REASONS.find((candidate) => refusals.some((row) => row.reason === candidate));
	if (!reason) return null;
	const teams = refusals.flatMap((row) =>
		row.reason === reason && row.teamId !== null ? [row.teamId] : [],
	);
	return { reason, teamIds: sorted(teams) };
}

interface Group {
	readonly input: AdoptionInput;
	readonly enrolled: ReadonlyMap<string, AudienceEnrollment>;
	/** Removed from the group, or blocked. */
	readonly refused: ReadonlySet<string>;
	/** The people with an ownership record on this coordinator. */
	readonly people: ReadonlySet<string>;
	/** Each Space as the admin devices exported it. */
	readonly checked: ReadonlyMap<string, readonly RefusalExport["spaces"][number][]>;
	readonly hasKey: KeyCheck;
}

/** One Space, with what the coordinator and the admin devices refuse in it. */
interface SpaceFacts {
	readonly space: AdoptionSpace;
	readonly denied: ReadonlySet<string>;
	readonly refusals: ReadonlyMap<string, readonly ScopeRefusal[]>;
}

function factsOf({ checked }: Group, space: AdoptionSpace): SpaceFacts {
	const refusals = (checked.get(space.scopeId) ?? []).flatMap((exported) => exported.refusals);
	return {
		space,
		denied: new Set(space.deniedDeviceIds),
		refusals: groupBy(refusals, ({ deviceId }) => deviceId),
	};
}

const isRefusedHere = ({ enrolled, refused }: Group, { denied }: SpaceFacts, deviceId: string) =>
	enrolled.get(deviceId)?.keyRefused === 1 || refused.has(deviceId) || denied.has(deviceId);

/** Why the coordinator itself gives the member no access, now or after the next edit. */
function coordinatorReason(
	group: Group,
	facts: SpaceFacts,
	{ deviceId, current }: AudienceMember,
): AdoptionEndingReason | null {
	if (isRefusedHere(group, facts, deviceId)) return "refused_by_coordinator";
	if (!group.enrolled.has(deviceId)) return "not_enrolled";
	return current ? null : "membership_out_of_date";
}

type MemberOutcome =
	| { readonly entry: DeviceEntry }
	| { readonly ending: AdoptionEnding }
	| { readonly stop: AdoptionStop };

async function memberOutcome(
	group: Group,
	facts: SpaceFacts,
	member: AudienceMember,
): Promise<MemberOutcome> {
	const { deviceId } = member;
	const { scopeId } = facts.space;
	const own = coordinatorReason(group, facts, member);
	if (own) return { ending: { deviceId, reason: own, teamIds: [] } };
	const refusal = decisiveRefusal(facts.refusals.get(deviceId) ?? []);
	if (refusal) {
		const { reason, teamIds } = refusal;
		if (!isUndecided(reason)) return { ending: { deviceId, reason, teamIds } };
		return { stop: { kind: "access_undecided", scopeId, deviceId, reason, teamIds } };
	}
	const row = group.enrolled.get(deviceId);
	if (!row || !(await group.hasKey(row)))
		return { stop: { kind: "device_key_unverified", scopeId, deviceId } };
	const { keyFingerprint, ownershipBindingId } = row;
	return { entry: { kind: "device", deviceId, keyFingerprint, ownershipBindingId } };
}

function spaceStops({ snapshot }: AdoptionInput, space: AdoptionSpace): AdoptionStop[] {
	const { scopeId, coordinatorId } = space;
	if (coordinatorId === null) return [{ kind: "space_without_coordinator", scopeId }];
	if (snapshot.coordinatorId === null || coordinatorId === snapshot.coordinatorId) return [];
	return [{ kind: "space_of_other_coordinator", scopeId }];
}

async function planSpace(
	group: Group,
	space: AdoptionSpace,
): Promise<{ plan: AdoptionSpacePlan; stops: AdoptionStop[] }> {
	const facts = factsOf(group, space);
	const { refusals, denied } = facts;
	const active = space.members.filter(({ status }) => status === "active");
	const members = new Set(active.map(({ deviceId }) => deviceId));
	const outcomes = await Promise.all(active.map((member) => memberOutcome(group, facts, member)));
	const decided = (matches: (reason: ScopeRefusalReason) => boolean) =>
		sorted(refusals.keys()).filter((deviceId) => {
			const refusal = decisiveRefusal(refusals.get(deviceId) ?? []);
			return refusal !== null && matches(refusal.reason);
		});
	const canJoin = (deviceId: string) =>
		group.enrolled.has(deviceId) && !isRefusedHere(group, facts, deviceId);
	return {
		stops: [
			...spaceStops(group.input, space),
			...outcomes.flatMap((outcome) => ("stop" in outcome ? [outcome.stop] : [])),
		],
		plan: {
			scopeId: space.scopeId,
			entries: outcomes
				.flatMap((outcome) => ("entry" in outcome ? [outcome.entry] : []))
				.sort(byDevice),
			endings: outcomes
				.flatMap((outcome) => ("ending" in outcome ? [outcome.ending] : []))
				.sort(byDevice),
			deniedForGood: decided(isPermanent).filter((id) => !denied.has(id)),
			waitingForReview: decided((reason) => reason === "not_reviewed").filter(
				(id) => !members.has(id) && canJoin(id),
			),
		},
	};
}

interface KnownTeam {
	readonly teamId: string;
	/** As each admin device has it. */
	readonly exported: readonly ExportedTeam[];
	/** The coordinator's records, when the Team is bound to this group. */
	readonly bound: AdoptionTeam | null;
	readonly boundElsewhere: boolean;
}

function knownTeams({ snapshot, exports }: AdoptionInput): KnownTeam[] {
	const bindings = new Map(snapshot.teams.map((team) => [team.teamId, team]));
	const exported = groupBy(
		exports.flatMap(({ teams }) => teams),
		({ teamId }) => teamId,
	);
	const inGroup = snapshot.teams.filter(({ groupId }) => groupId === snapshot.groupId);
	return sorted([...exported.keys(), ...inGroup.map(({ teamId }) => teamId)]).map((teamId) => {
		const binding = bindings.get(teamId);
		const isHere = binding?.groupId === snapshot.groupId;
		return {
			teamId,
			exported: exported.get(teamId) ?? [],
			bound: binding && isHere ? binding : null,
			boundElsewhere: binding !== undefined && !isHere,
		};
	});
}

/** Whether the Team is this group's, as far as the coordinator or an admin device can tell. */
const isOfGroup = ({ exported, bound }: KnownTeam) =>
	bound !== null || exported.some(({ group }) => group !== "none");

function teamStops(team: KnownTeam): AdoptionStop[] {
	const { teamId, exported, bound, boundElsewhere } = team;
	const stops: AdoptionStop[] = [];
	const has = (matches: (row: ExportedTeam) => boolean) => exported.some(matches);
	if (has(({ group }) => group === "conflict" || (group === "this_group" && boundElsewhere)))
		stops.push({ kind: "team_in_conflict", teamId });
	else if (!bound && !boundElsewhere && has((row) => row.permanentRefusals.length > 0))
		stops.push({ kind: "team_not_bound", teamId });
	// A Team of nobody's group matters only where it refuses a device that has access.
	if (!isOfGroup(team)) return stops;
	if (has(({ state }) => state === "held")) stops.push({ kind: "team_held", teamId });
	if (has(({ state }) => state === "quarantined")) stops.push({ kind: "team_quarantined", teamId });
	return stops;
}

const activeOnly = (exported: readonly ExportedTeam[]) =>
	exported.filter(({ state }) => state === "active");

/** Everyone a Team knew, and whom of them the coordinator can put on the roster. */
function rosterPeople(group: Group, exported: readonly ExportedTeam[], bound: AdoptionTeam) {
	// A removed person's row gives no access. It keeps their unreviewed devices out.
	const removed = new Set(bound.removedIdentityIds);
	const removedLocally = new Set(exported.flatMap((team) => team.removedIdentityIds));
	const members = activeOnly(exported).flatMap((team) => team.memberIdentityIds);
	// An export has a removed person only among the removed people.
	const people = sorted([...members, ...removedLocally]);
	const leftOff: AdoptionTeamPlan["peopleLeftOff"][number][] = [];
	const listed = [...removed];
	for (const identityId of people) {
		if (removed.has(identityId)) continue;
		// Without the removal on record, a row would give the person the Team's access.
		if (removedLocally.has(identityId))
			leftOff.push({ identityId, reason: "removal_not_recorded" });
		else if (group.people.has(identityId)) listed.push(identityId);
		else leftOff.push({ identityId, reason: "no_ownership_record" });
	}
	return { listed: sorted(listed), leftOff };
}

/**
 * What an exclusion says when the coordinator can't tie the device to a person. An exclusion holds
 * for the device ID, whatever these two fields say.
 */
const WITHOUT_OWNER = {
	ownershipBindingId: "no-ownership-record",
	keyFingerprint: "0".repeat(64),
} as const;

/**
 * The reviews by an admin. An exclusion on any admin device counts, and none is left off: a device
 * without an ownership record would get the Team's access once its owner is recorded.
 */
async function rosterChoices(
	{ input, enrolled, hasKey }: Group,
	exported: readonly ExportedTeam[],
) {
	const excluded = new Set(
		exported
			.flatMap((team) => team.choices)
			.filter(({ decision }) => decision === "excluded")
			.map(({ deviceId }) => deviceId),
	);
	const reviewed = activeOnly(exported).flatMap((team) => team.choices);
	const stored: TeamRosterContents["deviceChoices"][number][] = [];
	const leftOff: string[] = [];
	for (const deviceId of sorted([...excluded, ...reviewed.map((choice) => choice.deviceId)])) {
		const row = enrolled.get(deviceId);
		const owned = row && isOwnedDevice(row, input.snapshot.coordinatorId ?? "");
		const decision = excluded.has(deviceId) ? "excluded" : "included";
		if (owned && row.ownershipBindingId && (await hasKey(row))) {
			const { ownershipBindingId, keyFingerprint } = row;
			stored.push({ deviceId, ownershipBindingId, keyFingerprint, decision });
		} else if (decision === "excluded") stored.push({ deviceId, ...WITHOUT_OWNER, decision });
		else leftOff.push(deviceId);
	}
	return { stored, leftOff };
}

function whyNoRoster({ exported, bound }: KnownTeam): AdoptionTeamPlan["withoutRoster"] {
	if (!bound) return "not_bound";
	if (exported.length === 0) return "no_records";
	return exported.some(({ state }) => state === "active") ? null : "not_active";
}

/**
 * One for each device, because a denial refuses the device with any key. When a device was refused
 * with several keys, the lowest one is stored, whatever the order of the exports.
 */
function teamDenials({ exported, bound }: KnownTeam): AdoptionTeamPlan["deniedForGood"] {
	const stored = new Set(bound?.deniedDeviceIds);
	const keys = groupBy(
		exported.flatMap((team) => team.permanentRefusals),
		({ deviceId }) => deviceId,
	);
	return sorted(keys.keys())
		.filter((deviceId) => !stored.has(deviceId))
		.flatMap((deviceId) => {
			const [keyFingerprint] = sorted((keys.get(deviceId) ?? []).map((row) => row.keyFingerprint));
			return keyFingerprint ? [{ deviceId, keyFingerprint }] : [];
		});
}

async function planTeam(group: Group, team: KnownTeam): Promise<AdoptionTeamPlan> {
	const { teamId, exported, bound } = team;
	const deniedForGood = teamDenials(team);
	const withoutRoster = whyNoRoster(team);
	if (!bound || withoutRoster)
		return {
			teamId,
			contents: null,
			withoutRoster,
			peopleLeftOff: [],
			reviewsLeftOff: [],
			deniedForGood,
		};
	const people = rosterPeople(group, exported, bound);
	const choices = await rosterChoices(group, exported);
	const reviewed = activeOnly(exported).some(
		({ deviceMode }) => deviceMode !== "person_all_devices",
	);
	return {
		teamId,
		contents: {
			deviceMode: reviewed ? "reviewed_allowlist" : "person_all_devices",
			memberIdentityIds: people.listed,
			deviceChoices: choices.stored,
		},
		withoutRoster: null,
		peopleLeftOff: people.leftOff,
		reviewsLeftOff: choices.leftOff,
		deniedForGood,
	};
}

/** Devices record the coordinator by the URL they use, so it has to be the coordinator's ID. */
function coordinatorStops({ snapshot, exports }: AdoptionInput): AdoptionStop[] {
	const stops: AdoptionStop[] = exports.length === 0 ? [{ kind: "no_export" }] : [];
	if (snapshot.coordinatorId === null) return [{ kind: "coordinator_without_id" }, ...stops];
	for (const { deviceId, coordinatorId } of exports)
		if (coordinatorId !== snapshot.coordinatorId)
			stops.push({
				kind: "exported_for_other_coordinator",
				exportedByDeviceId: deviceId,
				coordinatorId,
			});
	return stops;
}

/** The Spaces that are missing in an export. A Space that was added later is one of them. */
function uncheckedStops({ snapshot, exports }: AdoptionInput): AdoptionStop[] {
	const all = sorted(snapshot.spaces.map(({ scopeId }) => scopeId));
	return exports.flatMap(({ deviceId, spaces }) => {
		const checked = new Set(spaces.map(({ scopeId }) => scopeId));
		const missing = all.filter((scopeId) => !checked.has(scopeId));
		if (missing.length === 0) return [];
		return {
			kind: "spaces_not_checked",
			exportedByDeviceId: deviceId,
			count: missing.length,
			scopeIds: missing.slice(0, NAMED_SPACES),
		};
	});
}

type SizeStop = Extract<AdoptionStop, { kind: "too_large" }>;

function sizeStops(
	{ snapshot }: AdoptionInput,
	{ spaces, teams }: Pick<AdoptionPlan, "spaces" | "teams">,
): AdoptionStop[] {
	const total = (counts: readonly number[]) => counts.reduce((sum, count) => sum + count, 0);
	const members = snapshot.spaces.map(
		(space) => space.members.filter(({ status }) => status === "active").length,
	);
	const denials = [...spaces, ...teams].map((plan) => plan.deniedForGood.length);
	const people = teams.map(({ contents }) => contents?.memberIdentityIds.length ?? 0);
	const reviews = teams.map(({ contents }) => contents?.deviceChoices.length ?? 0);
	const sizes: readonly (readonly [SizeStop["what"], count: number, limit: number])[] = [
		["devices", snapshot.enrollments.length, AUDIENCE_LIMITS.devices],
		["memberships", total(members), ADOPTION_LIMITS.memberships],
		["denials", total(denials), ADOPTION_LIMITS.denials],
		["people", Math.max(0, ...people), AUDIENCE_LIMITS.people],
		["reviews", Math.max(0, ...reviews), AUDIENCE_LIMITS.choices],
	];
	return sizes.flatMap(([what, count, limit]) =>
		count > limit ? [{ kind: "too_large", what, count, limit }] : [],
	);
}

/** Every list here is a set, so the same facts in another order give the same text. */
function inAnyOrder(value: unknown): unknown {
	if (Array.isArray(value))
		return value
			.map(inAnyOrder)
			.map((item) => ({ item, text: canonicalRecipientPolicyJson(item) }))
			.sort((a, b) => compareCodepoints(a.text, b.text))
			.map(({ item }) => item);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inAnyOrder(item)]));
}

/**
 * Names the facts, and the way this version works the plan out from them. Raise `plan` when a
 * release would work out something else than the release before it.
 */
async function inputDigest({ snapshot, exports }: AdoptionInput): Promise<string> {
	// An export made again from the same records is the same export.
	const facts = exports.map(({ exportedAt: _time, ...exported }) => exported);
	const text = canonicalRecipientPolicyJson(
		inAnyOrder({ plan: "group-adoption-v2", snapshot, exports: facts }),
	);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function planGroupAdoption(input: AdoptionInput): Promise<AdoptionPlan> {
	const { snapshot } = input;
	const group: Group = {
		input,
		enrolled: new Map(snapshot.enrollments.map((row) => [row.deviceId, row])),
		refused: new Set(snapshot.refusedDeviceIds),
		people: new Set(snapshot.ledgerIdentityIds),
		checked: groupBy(
			input.exports.flatMap((exported) => exported.spaces),
			({ scopeId }) => scopeId,
		),
		hasKey: keyCheck(),
	};
	const ordered = snapshot.spaces.toSorted((a, b) => compareCodepoints(a.scopeId, b.scopeId));
	const planned = await Promise.all(ordered.map((space) => planSpace(group, space)));
	const known = knownTeams(input).filter((team) => isOfGroup(team) || teamStops(team).length > 0);
	const spaces = planned.map(({ plan }) => plan);
	const teams = await Promise.all(known.map((team) => planTeam(group, team)));
	return {
		groupId: snapshot.groupId,
		coordinatorId: snapshot.coordinatorId,
		stops: [
			...coordinatorStops(input),
			...uncheckedStops(input),
			...planned.flatMap((space) => space.stops),
			...known.flatMap(teamStops),
			...sizeStops(input, { spaces, teams }),
		],
		spaces,
		teams,
		archivedSpaces: snapshot.archivedSpaces,
		digest: await inputDigest(input),
	};
}
