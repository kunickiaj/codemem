import type { AccessLoss, AudienceEnrollment } from "./coordinator-audience-derivation.js";
import type { IdSource } from "./coordinator-audience-evidence.js";
import type { AuthRead } from "./coordinator-auth-read-set.js";
import type { AudienceReading, SpaceEvidence } from "./coordinator-space-audience-read.js";
import type { MembershipReturn } from "./coordinator-space-membership-write.js";
import { compareCodepoints } from "./recipient-policy-identifiers.js";

/*
 * An admin can add a device back to a Space that it lost. The preview shows what is on record about
 * the loss, and the save names each device that comes back.
 */

/** A stored reason of an ending, and the entry that it belongs to, when one is on record. */
export interface StoredReason {
	readonly entryKind: string | null;
	readonly entryId: string | null;
	readonly reason: string;
}

/** A device whose access to the Space has ended, and what an admin reviews before adding it back. */
export interface ReturningDevice {
	readonly deviceId: string;
	readonly identityId: string | null;
	readonly ownerIdentityId: string | null;
	readonly keyFingerprint: string;
	readonly ownershipBindingId: string | null;
	readonly endedAt: string;
	/** The actor type of the audit row that ended the access. Null when there is none. */
	readonly recordedAs: string | null;
	/** Empty when no reason is on record. */
	readonly reasons: readonly StoredReason[];
	/** The key of its own entry, or the one it was last removed with. Null when neither is known. */
	readonly earlierKeyFingerprint: string | null;
	/** The latest removal of the device or its key from the group. */
	readonly removal: { readonly removedAt: string; readonly liftedAt: string | null } | null;
	/** The recorded removals of its person from any Team of the group. */
	readonly teamRemovals: readonly {
		readonly teamId: string;
		readonly identityId: string;
		readonly removedAt: string;
	}[];
}

interface EndedRow {
	readonly scopeId: string;
	readonly deviceId: string;
	readonly epoch: number;
	readonly endedAt: string;
	readonly spaceEpoch: number;
}
interface RecordRow {
	readonly scopeId: string;
	readonly deviceId: string;
	readonly effectId: string;
	readonly requestJson: string;
	readonly createdAt: string;
	/** Of the audit row. Null when there is none. */
	readonly eventId: number | null;
	readonly recordedAs: string | null;
	/** What the membership was before. A direct revocation can follow when the access has ended. */
	readonly before: string | null;
}
interface RemovalRow {
	readonly deviceId: string;
	readonly removedDeviceId: string;
	readonly removalSeq: number;
	readonly removedAt: string;
	readonly liftedAt: string | null;
	readonly keyFingerprint: string;
}
interface TeamRemovalRow {
	readonly teamId: string;
	readonly identityId: string;
	readonly removalSeq: number;
	readonly removedAt: string;
}

/** Leaves room for the later losses of the device, which add 1 each. */
const MAX_NEXT_EPOCH = Number.MAX_SAFE_INTEGER - 1_000_000;
/** A clock that is this far is wrong. The number that it gives would be stored for good. */
const WRONG_CLOCK = Date.UTC(2100, 0, 1);

const ENDED = `main.coordinator_scope_memberships m
 JOIN main.enrolled_devices e ON e.group_id = ? AND e.device_id = m.device_id`;

/** The devices whose access to one of the Spaces has ended. Bind the IDs and the group. */
const endedDevices = (ids: string) => `(SELECT e.device_id
 FROM main.coordinator_scope_memberships m CROSS JOIN main.enrolled_devices e
 WHERE m.scope_id IN (${ids}) AND m.status = 'revoked' AND e.group_id = ?
  AND e.device_id = m.device_id)`;

/** What is on record about the ended memberships of the group's devices in these Spaces. */
export function returnReads(groupId: string, { sql: ids, values }: IdSource): readonly AuthRead[] {
	return [
		{
			// The Space's source belongs here too, because the new membership takes it over.
			sql: `SELECT json_object('scopeId', m.scope_id, 'deviceId', m.device_id,
			  'epoch', m.membership_epoch, 'endedAt', m.updated_at, 'spaceEpoch', s.membership_epoch,
			  'source', json_array(s.coordinator_id, s.group_id, s.manifest_issuer_device_id,
			   s.manifest_hash)) AS row
			 FROM ${ENDED} JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id
			 WHERE m.status = 'revoked' AND m.scope_id IN (${ids}) ORDER BY row`,
			values: [groupId, ...values],
		},
		{
			// The first table decides the cost: this goes through the receipts once.
			sql: `SELECT json_object('scopeId', r.scope_id, 'deviceId', r.device_id,
			  'effectId', r.effect_id, 'requestJson', r.request_json, 'createdAt', r.created_at,
			  'eventId', a.event_id, 'recordedAs', a.actor_type, 'before', a.previous_status) AS row
			 FROM main.coordinator_scope_membership_effect_receipts r
			 CROSS JOIN ${ENDED}
			 LEFT JOIN main.coordinator_scope_membership_audit_log a ON a.effect_id = r.effect_id
			 WHERE m.scope_id = r.scope_id AND m.device_id = r.device_id
			  AND m.status = 'revoked' AND r.action = 'revoke'
			  AND r.membership_epoch >= m.membership_epoch AND r.scope_id IN (${ids}) ORDER BY row`,
			values: [groupId, ...values],
		},
		{
			sql: `SELECT json_object('deviceId', e.device_id, 'removedDeviceId', r.device_id,
			  'removalSeq', r.removal_seq, 'removedAt', r.removed_at, 'liftedAt', r.lifted_at,
			  'keyFingerprint', r.fingerprint) AS row
			 FROM main.coordinator_device_removals r JOIN main.enrolled_devices e
			  ON e.group_id = r.group_id AND (e.device_id = r.device_id OR e.public_key = r.public_key
			   OR e.fingerprint = r.fingerprint OR e.key_id = r.key_id)
			 WHERE r.group_id = ? AND e.device_id IN ${endedDevices(ids)} ORDER BY row`,
			values: [groupId, ...values, groupId],
		},
		{
			sql: `SELECT json_object('teamId', team_id, 'identityId', identity_id,
			  'removalSeq', removal_seq, 'removedAt', removed_at) AS row
			 FROM main.coordinator_team_member_removals WHERE group_id = ? AND identity_id IN (
			  SELECT identity_id FROM main.enrolled_devices
			  WHERE group_id = ? AND device_id IN ${endedDevices(ids)}
			  UNION SELECT identity_id FROM main.coordinator_device_ownership_bindings
			  WHERE device_id IN ${endedDevices(ids)}) ORDER BY row`,
			values: [groupId, groupId, ...values, groupId, ...values, groupId],
		},
	];
}

/** The reasons that an edit or the adoption stored with the ending. Every other record has none. */
function storedReasons(requestJson: string): StoredReason[] {
	let request: { reasons?: unknown; adoptionReason?: unknown; teamIds?: unknown } | null;
	try {
		request = JSON.parse(requestJson);
	} catch {
		return [];
	}
	const { reasons, adoptionReason: reason, teamIds } = request ?? {};
	if (typeof reason === "string") {
		const teams = Array.isArray(teamIds) ? teamIds.filter((id) => typeof id === "string") : [];
		if (teams.length === 0) return [{ entryKind: null, entryId: null, reason }];
		return teams.map((entryId) => ({ entryKind: "team", entryId, reason }));
	}
	if (!Array.isArray(reasons)) return [];
	return reasons.flatMap((part: unknown) => {
		if (!Array.isArray(part) || part.length !== 3) return [];
		const [entryKind, entryId, reason] = part;
		if (![entryKind, entryId, reason].every((value) => typeof value === "string")) return [];
		return [{ entryKind, entryId, reason }];
	});
}

const epochAfter = ({ epoch, spaceEpoch }: EndedRow, now: number) =>
	Math.max(epoch, spaceEpoch, now) + 1;

export interface ReturnEvidence {
	/** Null when the device has no ended membership that can become active again. */
	returnOf(deviceId: string): ReturningDevice | null;
	/** Everything on record about these devices. The digest of a save covers it. */
	recordsOf(deviceIds: readonly string[]): unknown;
	/** The numbers of the new memberships, or null when the clock can't be right. */
	numbered(deviceIds: readonly string[], now: number): readonly MembershipReturn[] | null;
}

/** The rows about one device of the Space. */
interface DeviceRecords {
	readonly membership: EndedRow | null;
	/** The latest first. */
	readonly endings: readonly RecordRow[];
	/** The latest first. */
	readonly removals: readonly RemovalRow[];
	readonly teamRemovals: readonly TeamRemovalRow[];
}

function recordsIn(
	scopeId: string,
	enrolled: ReadonlyMap<string, AudienceEnrollment>,
	[ended = [], endings = [], removals = [], teamRemovals = []]: readonly (readonly unknown[])[],
) {
	const ofDevice = <Row extends { deviceId: string }>(rows: readonly unknown[]) =>
		Map.groupBy(rows as readonly Row[], ({ deviceId }) => deviceId);
	const ofSpace = (rows: readonly unknown[]) =>
		(rows as { scopeId: string }[]).filter((row) => row.scopeId === scopeId);
	const memberships = ofDevice<EndedRow>(ofSpace(ended));
	const endingsOf = ofDevice<RecordRow>(ofSpace(endings));
	const removalsOf = ofDevice<RemovalRow>(removals);
	return (deviceId: string): DeviceRecords => {
		const row = enrolled.get(deviceId);
		const people = [row?.identityId, row?.ownerIdentityId];
		return {
			membership: memberships.get(deviceId)?.[0] ?? null,
			endings: (endingsOf.get(deviceId) ?? []).sort((a, b) => (b.eventId ?? 0) - (a.eventId ?? 0)),
			removals: (removalsOf.get(deviceId) ?? []).sort((a, b) => b.removalSeq - a.removalSeq),
			teamRemovals: (teamRemovals as TeamRemovalRow[]).filter((removal) =>
				people.includes(removal.identityId),
			),
		};
	};
}

function describeReturn(
	device: AudienceEnrollment,
	{ endedAt }: EndedRow,
	{ endings, removals, teamRemovals }: DeviceRecords,
	entryKey: string | null,
): ReturningDevice {
	const { deviceId, identityId, ownerIdentityId, keyFingerprint, ownershipBindingId } = device;
	const ending = endings.find(({ before }) => before === "active");
	const [removal] = removals;
	const removedKey = removals.find((row) => row.removedDeviceId === deviceId)?.keyFingerprint;
	return {
		...{ deviceId, identityId, ownerIdentityId, keyFingerprint, ownershipBindingId, endedAt },
		recordedAs: ending?.recordedAs ?? null,
		reasons: ending ? storedReasons(ending.requestJson) : [],
		earlierKeyFingerprint: entryKey ?? removedKey ?? null,
		removal: removal ? { removedAt: removal.removedAt, liftedAt: removal.liftedAt } : null,
		teamRemovals: teamRemovals.map(({ teamId, identityId, removedAt }) => ({
			teamId,
			identityId,
			removedAt,
		})),
	};
}

/** Judges one Space from the rows of `returnReads`. */
export function returnEvidence(
	{ scopeId, entries }: Pick<SpaceEvidence, "scopeId" | "entries">,
	{ evidence }: Pick<AudienceReading, "evidence">,
	rows: readonly (readonly unknown[])[],
): ReturnEvidence {
	const enrolled = new Map(evidence.enrollments.map((row) => [row.deviceId, row]));
	const recordsOf = recordsIn(scopeId, enrolled, rows);
	const entryKeys = new Map(
		entries.flatMap((entry) =>
			entry.kind === "device" ? [[entry.deviceId, entry.keyFingerprint] as const] : [],
		),
	);
	return {
		returnOf(deviceId) {
			const device = enrolled.get(deviceId);
			const records = recordsOf(deviceId);
			const { membership } = records;
			if (!device || !membership || epochAfter(membership, 0) > MAX_NEXT_EPOCH) return null;
			return describeReturn(device, membership, records, entryKeys.get(deviceId) ?? null);
		},
		recordsOf: (deviceIds) => deviceIds.map(recordsOf),
		numbered(deviceIds, now) {
			if (deviceIds.length === 0) return [];
			if (!(now < WRONG_CLOCK)) return null;
			return deviceIds.flatMap((deviceId) => {
				const { membership } = recordsOf(deviceId);
				if (!membership) return [];
				return [{ deviceId, endedEpoch: membership.epoch, epoch: epochAfter(membership, now) }];
			});
		},
	};
}

interface SpaceLists {
	readonly gains: readonly string[];
	readonly staysRemoved: readonly string[];
	readonly lostAccess: readonly AccessLoss[];
}

/** Both are left out for a client that doesn't know returns. */
export interface SpaceReturns {
	/** Of the gains, those that the edit names because they had lost the Space. */
	readonly returning?: readonly ReturningDevice[];
	/** The devices in `staysRemoved` that the edit could name. */
	readonly canReturn?: readonly ReturningDevice[];
}

/**
 * Moves the devices that an edit names for a Space from those that stay removed to those that get
 * access. Answers with the first one that can't return, if there is any.
 */
export function withReturns<Lists extends SpaceLists>(
	lists: Lists,
	names: readonly string[] | undefined,
	{ returnOf }: ReturnEvidence,
): (Lists & SpaceReturns) | { readonly notReturnable: string } {
	if (!names) return lists;
	const removed = new Set(lists.staysRemoved);
	const returning: ReturningDevice[] = [];
	for (const deviceId of [...names].sort(compareCodepoints)) {
		const device = removed.delete(deviceId) ? returnOf(deviceId) : null;
		if (!device) return { notReturnable: deviceId };
		returning.push(device);
	}
	const staysRemoved = [...removed];
	return {
		...lists,
		gains: [...lists.gains, ...names].sort(compareCodepoints),
		staysRemoved,
		// An admin can add a device back unless it is removed, blocked or denied.
		lostAccess: lists.lostAccess.map((loss) => ({
			...loss,
			permanent: loss.reason === "device_refused",
		})),
		returning,
		canReturn: staysRemoved.flatMap((deviceId) => returnOf(deviceId) ?? []),
	};
}
