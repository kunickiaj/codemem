import type { RefusalExport } from "./adoption-refusal-export.js";
import {
	decodeMembers,
	groupBy,
	type IdSource,
	idList,
	type MemberRow,
	memberRead,
	planAudienceEvidence,
	select,
	selectIn,
} from "./coordinator-audience-evidence.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { readSnapshot } from "./coordinator-auth-read-set.js";
import {
	type AdoptionPlan,
	type AdoptionSnapshot,
	type AdoptionSource,
	type AdoptionSpace,
	type AdoptionTeam,
	planGroupAdoption,
} from "./coordinator-group-adoption-plan.js";
import {
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import {
	type AudienceReadBackend,
	accessRead,
	fitsInValues,
	named,
	spaceReads,
	storageRead,
} from "./coordinator-space-audience-read.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { CoordinatorScope } from "./coordinator-store-contract.js";

/*
 * Reads a whole group for `planGroupAdoption`, before the coordinator manages it. An edit reads
 * through `readAudiences`, which needs an adopted group and leaves out what it can't use. Here a
 * Space without the coordinator's ID has to show up, because it stops the adoption.
 */

export type AdoptionRefusal =
	| {
			readonly kind: "refused";
			readonly reason:
				| "adoption_unavailable"
				| "adoption_too_large"
				/** The group isn't adopted, but one of its Spaces or Teams is already managed here. */
				| "group_partly_managed"
				| "group_archived"
				/** Freezing named another coordinator ID, and that can't be changed. */
				| "group_frozen_for_other_coordinator";
	  }
	/** `planDigest` is the digest of the plan that was adopted. */
	| {
			readonly kind: "refused";
			readonly reason: "group_already_adopted";
			readonly planDigest: string | null;
	  }
	/** The Space's record is malformed, or the Space gets its members from somewhere else. */
	| { readonly kind: "refused"; readonly reason: "space_unusable"; readonly scopeId: string };

export interface AdoptionRequest {
	readonly groupId: string;
	/** The coordinator's own ID. Null when none is configured. */
	readonly coordinatorId: string | null;
	/** From this group, at most one of each admin device. */
	readonly exports: readonly RefusalExport[];
}

export interface AdoptionPreview {
	readonly kind: "preview";
	/** An older version may have left the group frozen. That doesn't change the plan. */
	readonly groupState: "open" | "frozen";
	readonly plan: AdoptionPlan;
}

type Rows = {
	storage: { audiences: number; markers: number }[];
	group: { archived: number }[];
	access: { state: string; coordinatorId: string; planDigest: string | null }[];
	scopes: CoordinatorScope[];
	members: MemberRow[];
	archived: { spaces: number }[];
	rosters: { stored: number }[];
	bindings: Pick<AdoptionTeam, "teamId" | "groupId">[];
	removals: { newest: number }[];
	headers: unknown[];
	denials: { scopeId: string; deviceId: string }[];
	[evidence: `evidence${number}`]: unknown[];
};

export interface AdoptionReading {
	readonly snapshot: AdoptionSnapshot;
	readonly groupState: AdoptionPreview["groupState"];
	/** A write runs these first in its own batch, so that all of the above still holds. */
	readonly guards: readonly AuthLinkStatement[];
}

const refused = (
	reason: Exclude<AdoptionRefusal["reason"], "space_unusable" | "group_already_adopted">,
) => ({ kind: "refused", reason }) as const;

const activeSpaces = (groupId: string): IdSource => ({
	sql: "SELECT scope_id FROM main.coordinator_scopes WHERE group_id = ? AND status = 'active'",
	values: [groupId],
});
const teamsOf = (groupId: string): IdSource => ({
	sql: "SELECT team_id FROM main.coordinator_team_group_bindings WHERE group_id = ?",
	values: [groupId],
});

const groupReads = (groupId: string, exports: AdoptionRequest["exports"]) => ({
	group: select(
		["archived"],
		"SELECT archived_at IS NOT NULL AS archived FROM main.groups WHERE group_id = ?",
		groupId,
	),
	access: accessRead(groupId),
	scopes: select(
		SCOPE_FIELDS,
		"SELECT * FROM main.coordinator_scopes WHERE group_id = ? AND status = 'active'",
		groupId,
	),
	members: memberRead(activeSpaces(groupId)),
	archived: select(
		["spaces"],
		`SELECT count(*) AS spaces FROM main.coordinator_scopes
		 WHERE group_id = ? AND status <> 'active'`,
		groupId,
	),
	// Counts a roster that no other read returns, because it is damaged or was never finished.
	rosters: selectIn(
		["stored"],
		"SELECT count(*) AS stored FROM main.coordinator_teams WHERE team_id",
		teamsOf(groupId),
	),
	// An exported Team can belong to another group here.
	bindings: select(
		["teamId", "groupId"],
		`SELECT team_id AS teamId, group_id AS groupId FROM main.coordinator_team_group_bindings
		 WHERE group_id = ? OR team_id IN (SELECT value FROM json_each(?))`,
		groupId,
		JSON.stringify(exports.flatMap(({ teams }) => teams.map(({ teamId }) => teamId))),
	),
	// Admin devices read every removal of the group, also from a Team that isn't bound to it.
	removals: select(
		["newest"],
		`SELECT coalesce(max(removal_seq), 0) AS newest
		 FROM main.coordinator_team_member_removals WHERE group_id = ?`,
		groupId,
	),
});

const sourceOf = (
	row: Pick<
		CoordinatorScope,
		"group_id" | "coordinator_id" | "manifest_issuer_device_id" | "manifest_hash"
	>,
): AdoptionSource => ({
	groupId: row.group_id,
	coordinatorId: row.coordinator_id,
	manifestIssuerDeviceId: row.manifest_issuer_device_id,
	manifestHash: row.manifest_hash,
});

function decodeSpace(
	scope: CoordinatorScope,
	members: readonly MemberRow[],
	denials: Rows["denials"],
): AdoptionSpace | null {
	try {
		requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
		if (scope.authority_type !== "coordinator") return null;
		return {
			scopeId: scope.scope_id,
			source: sourceOf(scope),
			coordinatorId: scope.coordinator_id,
			membershipEpoch: scope.membership_epoch,
			deniedDeviceIds: denials.map(({ deviceId }) => deviceId),
			members: members.flatMap((row) =>
				decodeMembers(scope, [row]).map((member) => ({
					...member,
					membershipEpoch: row.membership_epoch,
					source: sourceOf(row),
				})),
			),
		};
	} catch {
		return null;
	}
}

function decodeSpaces(rows: Rows): readonly AdoptionSpace[] | AdoptionRefusal {
	const spaces: AdoptionSpace[] = [];
	const members = groupBy(rows.members, ({ scope_id }) => scope_id);
	const denials = groupBy(rows.denials, ({ scopeId }) => scopeId);
	for (const scope of rows.scopes) {
		const { scope_id: scopeId } = scope;
		const space = decodeSpace(scope, members.get(scopeId) ?? [], denials.get(scopeId) ?? []);
		if (!space) return { kind: "refused", reason: "space_unusable", scopeId };
		spaces.push(space);
	}
	return spaces;
}

/** Why the group can't be adopted, whatever its Spaces and Teams are like. */
function groupRefusal(rows: Rows, coordinatorId: string | null): AdoptionRefusal | null {
	const [group] = rows.group;
	if (!group) return refused("adoption_unavailable");
	if (group.archived === 1) return refused("group_archived");
	const [access] = rows.access;
	if (access?.state === "adopted")
		return { kind: "refused", reason: "group_already_adopted", planDigest: access.planDigest };
	if (access && coordinatorId !== null && access.coordinatorId !== coordinatorId)
		return refused("group_frozen_for_other_coordinator");
	if (rows.headers.length > 0 || rows.rosters[0]?.stored !== 0)
		return refused("group_partly_managed");
	return null;
}

/** Reads everything the plan is worked out from in one batch, after a look at the sizes. */
export async function readGroup(
	backend: AudienceReadBackend,
	{ groupId, coordinatorId, exports }: AdoptionRequest,
	options: StorageLayoutOptions,
): Promise<AdoptionReading | AdoptionRefusal> {
	const evidence = planAudienceEvidence({
		groupId,
		// Only finds the people with an ownership record. Without an ID, the plan stops anyway.
		coordinatorId: coordinatorId ?? groupId,
		// It leaves out a Space without this coordinator's ID, so the Spaces are read here.
		spaces: idList([]),
		teams: teamsOf(groupId),
	});
	const evidenceReads = named("evidence", evidence.reads);
	const { headers, denials } = spaceReads(activeSpaces(groupId));
	const reads = {
		storage: storageRead(options),
		...groupReads(groupId, exports),
		headers,
		denials,
		...Object.fromEntries(evidenceReads),
	};
	if (!(await fitsInValues(backend, Object.values(reads)))) return refused("adoption_too_large");
	const { rows, guards } = await readSnapshot<Rows>(backend, reads);

	const [storage] = rows.storage;
	const decoded = evidence.decode(evidenceReads.map(([name]) => rows[name]));
	if (storage?.audiences !== 1 || storage.markers !== 1 || !decoded)
		return refused("adoption_unavailable");
	const refusal = groupRefusal(rows, coordinatorId);
	if (refusal) return refusal;
	const spaces = decodeSpaces(rows);
	if ("kind" in spaces) return spaces;

	const teams: AdoptionTeam[] = [];
	for (const binding of rows.bindings) {
		const refusals = decoded.refusalsOf(binding.teamId);
		if (!refusals) return refused("adoption_unavailable");
		teams.push({ ...binding, ...refusals });
	}
	return {
		groupState: rows.access.length > 0 ? "frozen" : "open",
		guards: Object.values(guards),
		snapshot: {
			groupId,
			coordinatorId,
			enrollments: decoded.enrollments,
			refusedDeviceIds: decoded.refusedDeviceIds,
			ledgerIdentityIds: decoded.ledgerIdentityIds,
			spaces,
			archivedSpaces: rows.archived[0]?.spaces ?? 0,
			teams,
			newestRemoval: rows.removals[0]?.newest ?? 0,
		},
	};
}

/** Works out what adopting the group would change. Writes nothing. */
export async function previewGroupAdoption(
	backend: AudienceReadBackend,
	request: AdoptionRequest,
	options: StorageLayoutOptions = {},
): Promise<AdoptionPreview | AdoptionRefusal> {
	const reading = await readGroup(backend, request, options);
	if ("kind" in reading) return reading;
	const { snapshot, groupState } = reading;
	const plan = await planGroupAdoption({ snapshot, exports: request.exports });
	return { kind: "preview", groupState, plan };
}
