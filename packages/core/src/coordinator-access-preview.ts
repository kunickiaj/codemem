import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	isCurrentScopeMember,
	MEMBERSHIP_FIELDS,
	READ_ACTIVE_COORDINATOR_SPACE_SQL,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import {
	currentTeamRosterChoiceEvidenceRead,
	matchesEnrollmentKeyEvidence,
	type TeamRosterChoiceEvidence,
} from "./coordinator-team-roster-choice-evidence.js";
import { compareCodepoints, isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

type ReadBatch = Pick<DeviceRemovalBackend, "batch">;

interface PinnedDeviceEntry {
	readonly kind: "device";
	readonly deviceId: string;
	readonly ownershipBindingId: string;
	readonly keyFingerprint: string;
}

export interface MembershipSnapshot {
	readonly scopeEpoch: number;
	readonly deviceIds: readonly string[];
}

interface AccessPreviewInput {
	readonly scopeId: string;
	readonly groupId: string;
	readonly coordinatorId: string;
	readonly desiredAudience: readonly PinnedDeviceEntry[];
	/** Optional prior membership observation, never an audience or apply revision. */
	readonly expectedMembership?: MembershipSnapshot;
}

interface AccessPreview {
	kind: "preview";
	gainingDeviceIds: string[];
	losingDeviceIds: string[];
	deviceCounts: { current: number; proposed: number; gaining: number; losing: number };
	memoryCounts: null;
}

type AccessPreviewResult =
	| AccessPreview
	| { kind: "unavailable" | "stale_membership"; memoryCounts: null };

interface MembershipRow extends CoordinatorScopeMembership {
	enabled: number | null;
	publicKey: string | null;
	keyId: string | null;
	keyFingerprint: string | null;
	deviceRevoked: number;
	keyRevoked: number;
}

// Keep the membership row even when enrollment is absent. Dropping it in the
// join would make an incomplete baseline look like an empty one.
const MEMBERS_SQL = `SELECT m.*, e.enabled, e.public_key AS publicKey, e.key_id AS keyId,
 e.fingerprint AS keyFingerprint,
 EXISTS (SELECT 1 FROM coordinator_device_revocations r
   WHERE r.subject_kind = 'device_id' AND r.subject_value = m.device_id) AS deviceRevoked,
 EXISTS (SELECT 1 FROM coordinator_device_revocations r
   WHERE r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id) AS keyRevoked
 FROM coordinator_scope_memberships m
 LEFT JOIN enrolled_devices e ON e.group_id = ? AND e.device_id = m.device_id
 WHERE m.scope_id = ?`;

const UNAVAILABLE = { kind: "unavailable", memoryCounts: null } as const;
const STALE = { kind: "stale_membership", memoryCounts: null } as const;

function validIds(ids: unknown): ids is string[] {
	return (
		Array.isArray(ids) &&
		Array.from(ids).every(isStrictRecipientPolicyId) &&
		new Set(ids).size === ids.length
	);
}

function validInput(input: AccessPreviewInput): boolean {
	const { scopeId, groupId, coordinatorId, desiredAudience, expectedMembership } = input;
	if (![scopeId, groupId, coordinatorId].every(isStrictRecipientPolicyId)) return false;
	if (!Array.isArray(desiredAudience)) return false;
	if (!Array.from(desiredAudience).every(validEntry)) return false;
	if (!validIds(desiredAudience.map(({ deviceId }) => deviceId))) return false;
	return expectedMembership === undefined || isValidMembershipSnapshot(expectedMembership);
}

export function isValidMembershipSnapshot(expected: MembershipSnapshot): boolean {
	return (
		expected !== null &&
		Number.isSafeInteger(expected.scopeEpoch) &&
		expected.scopeEpoch >= 0 &&
		validIds(expected.deviceIds)
	);
}

function validEntry(entry: PinnedDeviceEntry): boolean {
	return (
		entry?.kind === "device" &&
		isStrictRecipientPolicyId(entry.deviceId) &&
		isStrictRecipientPolicyId(entry.ownershipBindingId) &&
		typeof entry.keyFingerprint === "string" &&
		/^[a-f0-9]{64}$/u.test(entry.keyFingerprint)
	);
}

function rows<T>(result: unknown): T[] {
	const output = result as { success?: boolean; results?: unknown } | null;
	if (output?.success === false || !Array.isArray(output?.results))
		throw new Error("access_preview_incomplete");
	return output.results as T[];
}

async function isLiveMember(scope: CoordinatorScope, member: MembershipRow): Promise<boolean> {
	requireScopeAuthorizationRecord(member, MEMBERSHIP_FIELDS);
	if (member.status === "revoked") return false;
	if (member.status !== "active") throw new Error("access_preview_incomplete");
	if (member.membership_epoch < scope.membership_epoch) return false;
	if (!isCurrentScopeMember(scope, member)) throw new Error("access_preview_incomplete");
	if (member.deviceRevoked === 1 || member.enabled === 0) return false;
	if (member.enabled !== 1 || !(await matchesEnrollmentKeyEvidence(member, member.keyFingerprint)))
		throw new Error("access_preview_incomplete");
	if (member.keyRevoked === 1) return false;
	if (member.deviceRevoked !== 0 || member.keyRevoked !== 0)
		throw new Error("access_preview_incomplete");
	return true;
}

export function diffCoordinatorAccess(
	current: readonly string[],
	proposed: readonly string[],
): AccessPreview {
	const before = new Set(current);
	const after = new Set(proposed);
	const gainingDeviceIds = proposed.filter((id) => !before.has(id)).sort(compareCodepoints);
	const losingDeviceIds = current.filter((id) => !after.has(id)).sort(compareCodepoints);
	return {
		kind: "preview",
		gainingDeviceIds,
		losingDeviceIds,
		deviceCounts: {
			current: before.size,
			proposed: after.size,
			gaining: gainingDeviceIds.length,
			losing: losingDeviceIds.length,
		},
		memoryCounts: null,
	};
}

async function verifiedProposal(
	proposal: AccessPreviewInput["desiredAudience"],
	results: unknown[],
): Promise<boolean> {
	if (results.length !== proposal.length) return false;
	const matches = await Promise.all(
		proposal.map(async (entry, index) => {
			const evidence = rows<TeamRosterChoiceEvidence>(results[index]);
			const [row] = evidence;
			return (
				evidence.length === 1 && !!row && matchesEnrollmentKeyEvidence(row, entry.keyFingerprint)
			);
		}),
	);
	return matches.every(Boolean);
}

export function matchesMembership(
	expected: MembershipSnapshot,
	current: MembershipSnapshot,
): boolean {
	const ids = new Set(current.deviceIds);
	return (
		expected.scopeEpoch === current.scopeEpoch &&
		expected.deviceIds.length === ids.size &&
		expected.deviceIds.every((id) => ids.has(id))
	);
}

export function coordinatorAccessMembershipRead(groupId: string, scopeId: string) {
	return { sql: MEMBERS_SQL, values: [groupId, scopeId], read: true };
}

/** Decode only sibling results from the same transaction as the proposal. */
export async function readCoordinatorAccessMembership(
	scopeResult: unknown,
	memberResult: unknown,
): Promise<MembershipSnapshot> {
	const [scope, extra] = rows<CoordinatorScope>(scopeResult);
	if (!scope || extra) throw new Error("access_preview_incomplete");
	requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
	const members = rows<MembershipRow>(memberResult);
	const live = await Promise.all(members.map((member) => isLiveMember(scope, member)));
	const deviceIds = members.filter((_, index) => live[index]).map(({ device_id }) => device_id);
	if (!validIds(deviceIds)) throw new Error("access_preview_incomplete");
	return { scopeEpoch: scope.membership_epoch, deviceIds: deviceIds.sort(compareCodepoints) };
}

/**
 * Offline calculation only. The batch must execute all reads in one transaction.
 * Key checks use only the captured rows, even if the store changes during hashing.
 * This result describes a membership diff at read time. It does not authorize
 * access, predict actual replication, or provide a token for a future write.
 */
export async function previewCoordinatorAccess(
	backend: ReadBatch,
	input: AccessPreviewInput,
): Promise<AccessPreviewResult> {
	try {
		if (!validInput(input)) return UNAVAILABLE;
		const { scopeId, groupId, coordinatorId } = input;
		const entries = input.desiredAudience.map((entry) => ({ ...entry }));
		const expected = input.expectedMembership && {
			scopeEpoch: input.expectedMembership.scopeEpoch,
			deviceIds: [...input.expectedMembership.deviceIds],
		};
		const [scopeResult, memberResult, ...proposed] = await backend.batch([
			{
				sql: READ_ACTIVE_COORDINATOR_SPACE_SQL,
				values: [scopeId, groupId, coordinatorId],
				read: true,
			},
			coordinatorAccessMembershipRead(groupId, scopeId),
			...entries.map((entry) => {
				const { sql, values } = currentTeamRosterChoiceEvidenceRead({
					...entry,
					groupId,
					coordinatorId,
				});
				return { sql, values: [...values], read: true };
			}),
		]);
		const current = await readCoordinatorAccessMembership(scopeResult, memberResult);
		if (expected && !matchesMembership(expected, current)) return STALE;
		if (!(await verifiedProposal(entries, proposed))) return UNAVAILABLE;
		return diffCoordinatorAccess(
			current.deviceIds,
			entries.map(({ deviceId }) => deviceId),
		);
	} catch {
		return UNAVAILABLE;
	}
}
