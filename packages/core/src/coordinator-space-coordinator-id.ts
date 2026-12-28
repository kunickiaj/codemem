/**
 * Fills in the coordinator's own ID on a Space that was created without one, and on its members,
 * and takes it out again. Only that ID changes. A Space update can't do this: it treats the ID as
 * a change of authority, and ends every membership.
 */
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	type AuthRead,
	changedRows,
	readSnapshot,
	requireReadBatch,
	writeGuarded,
} from "./coordinator-auth-read-set.js";
import {
	legacyMembershipFenceStorage,
	legacyMembershipFenceVerdict,
} from "./coordinator-legacy-membership-fence.js";
import {
	isCurrentScopeMember,
	MEMBERSHIP_FIELDS,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";

type Member = Omit<CoordinatorScopeMembership, "signed_manifest_json">;

export interface SpaceCoordinatorIdRequest {
	readonly groupId: string;
	readonly scopeId: string;
	/** The coordinator's own ID, from its configuration. */
	readonly coordinatorId: string | null;
	/** Empties the ID on the Space and all its members. */
	readonly undo: boolean;
}

interface SpaceRows {
	readonly scope: CoordinatorScope;
	readonly members: readonly Member[];
}

export interface SpaceCoordinatorIdPlan {
	readonly kind: "plan";
	readonly before: SpaceRows;
	readonly after: SpaceRows;
	/** The devices whose membership counts, before and after. */
	readonly currentDevices: readonly string[];
	/** Covers everything that was read, and the rows after. The write needs it back. */
	readonly digest: string;
}

export interface SpaceCoordinatorIdRefusal {
	readonly kind: "refused";
	readonly reason:
		| "coordinator_id_not_configured"
		| "group_not_found"
		| "group_archived"
		| "scope_not_found"
		| "group_access_frozen"
		| "scope_membership_managed"
		| "scope_membership_authority_unavailable"
		| "scope_has_coordinator_id"
		| "scope_coordinator_id_differs"
		| "group_coordinator_id_differs"
		| "current_devices_would_change"
		| "member_has_coordinator_id"
		| "preview_changed";
	/** The Spaces or devices that are the reason. */
	readonly ids: readonly string[];
}

const refuse = (
	reason: SpaceCoordinatorIdRefusal["reason"],
	ids: readonly string[] = [],
): SpaceCoordinatorIdRefusal => ({ kind: "refused", reason, ids });

type Rows = {
	group: { archived: number }[];
	scope: CoordinatorScope[];
	members: Member[];
	/** The IDs that the group's other Spaces name. */
	siblings: { scope_id: string; coordinator_id: string }[];
	access: string[];
};

const row = (fields: readonly string[]) =>
	`json_object(${fields.map((field) => `'${field}', ${field}`).join(", ")}) AS row`;
const MEMBER_FIELDS = MEMBERSHIP_FIELDS.filter((field) => field !== "signed_manifest_json");

function rowReads(
	{ groupId, scopeId }: SpaceCoordinatorIdRequest,
	access: AuthLinkStatement,
): Record<keyof Rows, AuthRead> {
	return {
		group: {
			sql: `SELECT json_object('archived', archived_at IS NOT NULL) AS row
			 FROM main.groups WHERE group_id = ? ORDER BY row`,
			values: [groupId],
		},
		scope: {
			sql: `SELECT ${row(SCOPE_FIELDS)} FROM main.coordinator_scopes
			 WHERE scope_id = ? AND group_id = ? ORDER BY scope_id`,
			values: [scopeId, groupId],
		},
		members: {
			sql: `SELECT ${row(MEMBER_FIELDS)} FROM main.coordinator_scope_memberships
			 WHERE scope_id = ? ORDER BY device_id`,
			values: [scopeId],
		},
		siblings: {
			sql: `SELECT ${row(["scope_id", "coordinator_id"])} FROM main.coordinator_scopes
			 WHERE group_id = ? AND scope_id != ? AND coordinator_id IS NOT NULL ORDER BY scope_id`,
			values: [groupId, scopeId],
		},
		access: {
			sql: `SELECT json_quote(verdict) AS row FROM (${access.sql}) ORDER BY row`,
			values: access.values,
		},
	};
}

const currentDevices = ({ scope, members }: SpaceRows) =>
	members.filter((member) => isCurrentScopeMember(scope, member)).map((member) => member.device_id);

function accessRefusal(verdict: string | undefined): SpaceCoordinatorIdRefusal | null {
	if (verdict === "legacy") return null;
	if (verdict === "frozen") return refuse("group_access_frozen");
	if (verdict === "managed") return refuse("scope_membership_managed");
	return refuse("scope_membership_authority_unavailable");
}

/** Why the Space's own ID, or its group's, doesn't allow this change. */
function spaceRefusal(
	{ coordinatorId, undo }: SpaceCoordinatorIdRequest,
	scope: CoordinatorScope,
	siblings: Rows["siblings"],
): SpaceCoordinatorIdRefusal | null {
	if (undo)
		return scope.coordinator_id === coordinatorId ? null : refuse("scope_coordinator_id_differs");
	if (scope.coordinator_id !== null) return refuse("scope_has_coordinator_id");
	const others = siblings.filter((space) => space.coordinator_id !== coordinatorId);
	if (others.length === 0) return null;
	return refuse(
		"group_coordinator_id_differs",
		others.map((space) => space.scope_id),
	);
}

/**
 * A member that names an ID this change doesn't expect was never current here, or its row says
 * something this change would overwrite. It is refused even when it is revoked.
 */
function memberRefusal(before: SpaceRows, after: SpaceRows): SpaceCoordinatorIdRefusal | null {
	const [current, next] = [currentDevices(before), currentDevices(after)];
	const changed = [
		...current.filter((device) => !next.includes(device)),
		...next.filter((device) => !current.includes(device)),
	];
	if (changed.length > 0) return refuse("current_devices_would_change", changed);
	const expected = [null, before.scope.coordinator_id];
	const others = before.members.filter((member) => !expected.includes(member.coordinator_id));
	if (others.length === 0) return null;
	return refuse(
		"member_has_coordinator_id",
		others.map((member) => member.device_id),
	);
}

async function digestOf(rows: Rows, after: SpaceRows): Promise<string> {
	const text = JSON.stringify(["space-coordinator-id-v1", rows, after]);
	const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;
interface Planned {
	readonly plan: SpaceCoordinatorIdPlan;
	/** A write runs these first, so that everything the plan was worked out from still holds. */
	readonly guards: readonly AuthLinkStatement[];
}

async function planChange(
	backend: Backend,
	request: SpaceCoordinatorIdRequest,
	options: StorageLayoutOptions,
): Promise<Planned | SpaceCoordinatorIdRefusal> {
	if (request.coordinatorId === null) return refuse("coordinator_id_not_configured");
	const layout = await backend.first<{ storage: string }>(legacyMembershipFenceStorage(options));
	let access: AuthLinkStatement;
	try {
		access = legacyMembershipFenceVerdict(layout?.storage, request.scopeId, options);
	} catch {
		return refuse("scope_membership_authority_unavailable");
	}
	const { rows, guards } = await readSnapshot<Rows>(backend, rowReads(request, access));
	const [group] = rows.group;
	if (!group) return refuse("group_not_found");
	if (group.archived) return refuse("group_archived");
	const [scope] = rows.scope;
	if (!scope) return refuse("scope_not_found");

	const before = { scope, members: rows.members };
	const coordinator_id = request.undo ? null : request.coordinatorId;
	const after = {
		scope: { ...scope, coordinator_id },
		members: rows.members.map((member) => ({ ...member, coordinator_id })),
	};
	const refusal =
		accessRefusal(rows.access[0]) ??
		spaceRefusal(request, scope, rows.siblings) ??
		memberRefusal(before, after);
	if (refusal) return refusal;
	return {
		plan: {
			kind: "plan",
			before,
			after,
			currentDevices: currentDevices(after),
			digest: await digestOf(rows, after),
		},
		guards: Object.values(guards),
	};
}

/** `updated_at` stays, so that an undo gives back exactly the rows from before. */
function idWrites({ before, after }: SpaceCoordinatorIdPlan): AuthLinkStatement[] {
	const { scope_id: scopeId, coordinator_id: next } = after.scope;
	const changing = before.members.filter((member) => member.coordinator_id !== next);
	return [
		{
			sql: `UPDATE main.coordinator_scopes SET coordinator_id = ?
			 WHERE scope_id = ? AND coordinator_id IS NOT ?`,
			values: [next, scopeId, next],
		},
		changedRows(),
		{
			sql: `UPDATE main.coordinator_scope_memberships SET coordinator_id = ?
			 WHERE scope_id = ? AND coordinator_id IS NOT ?`,
			values: [next, scopeId, next],
		},
		changedRows(changing.length),
	];
}

/** What a store offers the coordinator ID routes. */
export interface SpaceCoordinatorIdOperations {
	/** Writes nothing. */
	preview(
		request: SpaceCoordinatorIdRequest,
	): Promise<SpaceCoordinatorIdPlan | SpaceCoordinatorIdRefusal>;
	/** Writes the change that was previewed, in one transaction or batch, or nothing. */
	apply(
		request: SpaceCoordinatorIdRequest & { readonly digest: string },
	): Promise<SpaceCoordinatorIdPlan | SpaceCoordinatorIdRefusal>;
}

export function spaceCoordinatorIdOperations(
	backend: AuthLinkBackend,
	options: StorageLayoutOptions = {},
): SpaceCoordinatorIdOperations {
	const atomic: Backend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	return {
		preview: async (request) => {
			const planned = await planChange(atomic, request, options);
			return "plan" in planned ? planned.plan : planned;
		},
		apply: async ({ digest, ...request }) => {
			const planned = await planChange(atomic, request, options);
			if (!("plan" in planned)) return planned;
			const { plan, guards } = planned;
			if (plan.digest !== digest) return refuse("preview_changed");
			const written = await writeGuarded(atomic, guards, idWrites(plan));
			return written === "committed" ? plan : refuse("preview_changed");
		},
	};
}
