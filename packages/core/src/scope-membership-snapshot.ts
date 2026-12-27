import { createHash } from "node:crypto";
import { parseSshEd25519PublicKeyForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ENROLLMENT_FIELDS,
	isCurrentScopeMember,
	MEMBERSHIP_FIELDS,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
	scopeAuthorizationError,
} from "./coordinator-scope-authorization.js";
import type {
	CoordinatorEnrollment,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";
import { isReservedSpaceId } from "./reserved-space-ids.js";

export interface ScopeMembershipCatalog {
	version: 1;
	/** The nonce of the request this answers. A coordinator without the echo omits it. */
	request_nonce?: string;
	items: CoordinatorScope[];
}

export interface ScopeMembershipSnapshot {
	authorization_version: 1;
	/** The nonce of the request this answers. A coordinator without the echo omits it. */
	request_nonce?: string;
	scope: CoordinatorScope;
	items: Array<{
		membership: CoordinatorScopeMembership;
		enrollment: CoordinatorEnrollment;
		key_id: string;
	}>;
}

function requireEnvelope(raw: unknown, versionField: string): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Invalid current scope snapshot.");
	const envelope = raw as Record<string, unknown>;
	if (envelope[versionField] !== 1 || !Array.isArray(envelope.items))
		throw new Error("Current scope snapshot version 1 and items required.");
	return envelope;
}

function requireScope(raw: unknown, groupId: string): CoordinatorScope {
	requireScopeAuthorizationRecord(raw, SCOPE_FIELDS);
	const scope = raw as CoordinatorScope;
	if (scopeAuthorizationError(scope, groupId)) throw new Error("Invalid scope source or status.");
	return scope;
}

/** Whether a catalog row names a Space that every device keeps for itself under the same ID. */
function namesReservedSpace(row: unknown): boolean {
	const id = (row as { scope_id?: unknown } | null)?.scope_id;
	return typeof id === "string" && isReservedSpaceId(id);
}

/**
 * The group's Spaces that this device may store. A row for a reserved ID is dropped before it is
 * checked, so it can't replace this device's own record or stop the other Spaces' refresh.
 */
export function normalizeScopeCatalog(raw: unknown, groupId: string): CoordinatorScope[] {
	const envelope = requireEnvelope(raw, "version");
	const rows = (envelope.items as unknown[]).filter((item) => !namesReservedSpace(item));
	const scopes = rows.map((item) => requireScope(item, groupId));
	if (new Set(scopes.map((scope) => scope.scope_id)).size !== scopes.length)
		throw new Error("Duplicate scope in catalog.");
	return scopes;
}

function copyFields<T extends object>(value: T, fields: readonly (keyof T)[]): T {
	return Object.fromEntries(fields.map((field) => [field, value[field]])) as T;
}

function requireMember(
	raw: unknown,
	scope: CoordinatorScope,
): ScopeMembershipSnapshot["items"][number] {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Invalid current scope member.");
	const member = raw as ScopeMembershipSnapshot["items"][number];
	requireScopeAuthorizationRecord(member.membership, MEMBERSHIP_FIELDS);
	requireScopeAuthorizationRecord(member.enrollment, ENROLLMENT_FIELDS);
	const { membership, enrollment } = member;
	// Legacy fingerprints are stored tuple evidence; canonical identity comes from the key blob.
	const parsed = parseSshEd25519PublicKeyForRevocation(enrollment.public_key);
	if (
		!isCurrentScopeMember(scope, membership) ||
		enrollment.enabled !== 1 ||
		enrollment.group_id !== scope.group_id ||
		enrollment.device_id !== membership.device_id ||
		parsed.kind !== "ed25519" ||
		createHash("sha256").update(parsed.blob).digest("hex") !== member.key_id
	)
		throw new Error("Current scope member evidence mismatch.");
	return {
		membership: copyFields(membership, MEMBERSHIP_FIELDS),
		enrollment: copyFields(enrollment, ENROLLMENT_FIELDS),
		key_id: member.key_id,
	};
}

export function normalizeScopeSnapshot(
	raw: unknown,
	catalogScope: CoordinatorScope,
	groupId: string,
	coordinatorId: string,
): {
	scope: CoordinatorScope;
	memberships: CoordinatorScopeMembership[];
	sourceCoordinatorId: string | null;
	evidence: ScopeMembershipSnapshot;
} {
	const envelope = requireEnvelope(raw, "authorization_version");
	const source = requireScope(envelope.scope, groupId);
	if (
		source.scope_id !== catalogScope.scope_id ||
		source.membership_epoch < catalogScope.membership_epoch ||
		source.coordinator_id !== catalogScope.coordinator_id
	)
		throw new Error("Current scope snapshot source mismatch.");
	const members = (envelope.items as unknown[]).map((item) => requireMember(item, source));
	if (new Set(members.map((member) => member.membership.device_id)).size !== members.length)
		throw new Error("Duplicate device in current scope snapshot.");
	// The configured cache authority can be a URL, not the server's coordinator ID.
	const capturedScope = copyFields(source, SCOPE_FIELDS);
	const scope = { ...capturedScope, coordinator_id: coordinatorId };
	const memberships = members.map((member) => ({
		...member.membership,
		coordinator_id: coordinatorId,
		group_id: groupId,
	}));
	return {
		scope,
		memberships,
		sourceCoordinatorId: source.coordinator_id,
		evidence: { authorization_version: 1, scope: capturedScope, items: members },
	};
}

/** A Space in a group view: its epoch, and the epoch of each member. */
export interface GroupViewSpace {
	membershipEpoch: number;
	memberEpochs: ReadonlyMap<string, number>;
}

interface GroupViewItem {
	scope: CoordinatorScope;
	members: Array<{ device_id: string }>;
}

/**
 * The Spaces in an answer of `GET /v1/group-view`, by their ID. Every row is checked by the rules
 * for the Space list and the member lists, so an answer that those would reject throws here too.
 */
export function normalizeGroupView(
	raw: unknown,
	{ groupId, coordinatorId }: { groupId: string; coordinatorId: string },
): ReadonlyMap<string, GroupViewSpace> {
	const envelope = requireEnvelope(raw, "version");
	if (!Array.isArray(envelope.devices)) throw new Error("Invalid group view.");
	const items = envelope.items as GroupViewItem[];
	const enrolled = envelope.devices as ScopeMembershipSnapshot["items"];
	const devices = new Map(enrolled.map((device) => [device.enrollment.device_id, device]));
	if (devices.size !== enrolled.length) throw new Error("Duplicate device in group view.");
	const members = new Map(items.map((item) => [item.scope.scope_id, item.members]));
	const scopes = normalizeScopeCatalog(
		{ version: 1, items: items.map(({ scope }) => scope) },
		groupId,
	);
	return new Map(
		scopes.map((scope) => {
			const wire = {
				authorization_version: 1,
				scope,
				items: (members.get(scope.scope_id) ?? []).map((member) =>
					expandViewMember(scope, member, devices.get(member.device_id)),
				),
			};
			const { memberships } = normalizeScopeSnapshot(wire, scope, groupId, coordinatorId);
			return [
				scope.scope_id,
				{
					membershipEpoch: scope.membership_epoch,
					memberEpochs: new Map(
						memberships.map((member) => [member.device_id, member.membership_epoch]),
					),
				},
			];
		}),
	);
}

/** Adds what a view leaves out of a member, because a current membership takes it from its Space. */
function expandViewMember(
	scope: CoordinatorScope,
	member: { device_id: string },
	device: ScopeMembershipSnapshot["items"][number] | undefined,
) {
	return {
		membership: {
			scope_id: scope.scope_id,
			status: "active",
			coordinator_id: scope.coordinator_id,
			group_id: scope.group_id,
			manifest_issuer_device_id: scope.manifest_issuer_device_id,
			manifest_hash: scope.manifest_hash,
			signed_manifest_json: null,
			...member,
		},
		enrollment: device?.enrollment,
		key_id: device?.key_id,
	};
}
