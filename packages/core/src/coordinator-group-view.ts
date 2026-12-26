import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ENROLLMENT_FIELDS,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorEnrollment, CoordinatorScope } from "./coordinator-store-contract.js";

/** What one answer may hold. A larger group is refused, because pages could mix two states. */
export const GROUP_VIEW_LIMITS = {
	devices: 500,
	spaces: 500,
	memberships: 50_000,
	blockedKeys: 10_000,
	bytes: 10_000_000,
} as const;

/** The device whose signature was verified, with the key that it was verified against. */
export interface GroupViewRequester {
	groupId: string;
	deviceId: string;
	publicKey: string;
}

/** A current membership. Its group, coordinator and manifest are those of its Space. */
export interface GroupViewMember {
	device_id: string;
	role: string;
	membership_epoch: number;
	updated_at: string;
	signed_manifest_json?: string;
}

export interface GroupView {
	kind: "view";
	keyId: string;
	/** Each device that is a member of a listed Space, once. */
	devices: { enrollment: CoordinatorEnrollment; key_id: string }[];
	/** Every active Space that the requester is a current member of. */
	spaces: { scope: CoordinatorScope; members: GroupViewMember[] }[];
}

export type GroupViewResult =
	| GroupView
	| { kind: "refused"; error: "group_view_too_large" | "group_view_unavailable" };

type ReadBatch = NonNullable<AuthLinkBackend["readBatch"]>;
type Row = Record<string, unknown>;

const columns = (alias: string, fields: readonly string[]) =>
	fields.map((field) => `${alias}.${field}`).join(", ");

/** The same rule as `isCurrentScopeMember`, for a membership of Space `s`. */
const currentMember = (alias: string) => `${alias}.status = 'active'
 AND ${alias}.membership_epoch >= s.membership_epoch
 AND ${["group_id", "coordinator_id", "manifest_issuer_device_id", "manifest_hash"]
		.map((field) => `(${alias}.${field} IS NULL OR ${alias}.${field} = s.${field})`)
		.join(" AND ")}`;

const REQUESTER_SPACES = `coordinator_scope_memberships mine
 JOIN coordinator_scopes s ON s.scope_id = mine.scope_id`;
const REQUESTER_SPACES_WHERE = `mine.device_id = ? AND s.group_id = ? AND s.status = 'active'
 AND ${currentMember("mine")}`;

const GROUP_SQL = "SELECT group_id FROM groups WHERE group_id = ? AND archived_at IS NULL";
const DEVICES_SQL = `SELECT ${columns("e", ENROLLMENT_FIELDS)} FROM enrolled_devices e
 WHERE e.group_id = ? AND e.enabled = 1 AND NOT EXISTS (
  SELECT 1 FROM coordinator_device_revocations r
  WHERE r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
 LIMIT ${GROUP_VIEW_LIMITS.devices + 1}`;
// Devices enrolled by an older coordinator can lack a stored key ID, so SQL can't match these.
const BLOCKED_KEYS_SQL = `SELECT subject_value FROM coordinator_device_revocations
 WHERE subject_kind = 'ed25519_key' LIMIT ${GROUP_VIEW_LIMITS.blockedKeys + 1}`;
const SPACES_SQL = `SELECT ${columns("s", SCOPE_FIELDS)} FROM ${REQUESTER_SPACES}
 WHERE ${REQUESTER_SPACES_WHERE} ORDER BY s.scope_id LIMIT ${GROUP_VIEW_LIMITS.spaces + 1}`;
const MEMBER_FIELDS = ["scope_id", "device_id", "role", "membership_epoch", "updated_at"];
const MEMBERS_SQL = `SELECT ${columns("m", MEMBER_FIELDS)}, m.signed_manifest_json
 FROM ${REQUESTER_SPACES} JOIN coordinator_scope_memberships m ON m.scope_id = s.scope_id
 WHERE ${REQUESTER_SPACES_WHERE} AND ${currentMember("m")}
 ORDER BY m.scope_id, m.device_id LIMIT ${GROUP_VIEW_LIMITS.memberships + 1}`;

function readStatements({ groupId, deviceId }: GroupViewRequester): AuthLinkStatement[] {
	return [
		{ sql: GROUP_SQL, values: [groupId] },
		{ sql: DEVICES_SQL, values: [groupId] },
		{ sql: BLOCKED_KEYS_SQL, values: [] },
		{ sql: SPACES_SQL, values: [deviceId, groupId] },
		{ sql: MEMBERS_SQL, values: [deviceId, groupId] },
	];
}

type ViewDevice = GroupView["devices"][number];

/** Enabled devices that aren't blocked, by ID. A key without a key ID can't be a member. */
async function usableDevices(rows: Row[], blocked: Row[]): Promise<Map<string, ViewDevice>> {
	const blockedKeys = new Set(blocked.map((row) => row.subject_value));
	const devices = new Map<string, ViewDevice>();
	for (const row of rows) {
		requireScopeAuthorizationRecord(row, ENROLLMENT_FIELDS);
		const enrollment = row as unknown as CoordinatorEnrollment;
		const keyId = await ed25519KeyIdForRevocation(enrollment.public_key);
		if (keyId && !blockedKeys.has(keyId))
			devices.set(enrollment.device_id, { enrollment, key_id: keyId });
	}
	return devices;
}

function viewSpaces(rows: Row[]): Map<string, GroupView["spaces"][number]> {
	return new Map(
		rows.map((row) => {
			requireScopeAuthorizationRecord(row, SCOPE_FIELDS);
			const scope = row as unknown as CoordinatorScope;
			// Leaving the Space out would tell the device that it lost it.
			if (scope.authority_type !== "coordinator") throw new Error("group_view_unavailable");
			return [scope.scope_id, { scope, members: [] }];
		}),
	);
}

function viewMember(row: Row): GroupViewMember {
	requireScopeAuthorizationRecord(row, [...MEMBER_FIELDS, "signed_manifest_json"]);
	const { scope_id: _scope, signed_manifest_json: manifest, ...member } = row;
	return {
		...(member as unknown as GroupViewMember),
		...(manifest === null ? {} : { signed_manifest_json: manifest as string }),
	};
}

async function assembleView(requester: GroupViewRequester, rows: Row[][]): Promise<GroupView> {
	const [groups = [], enrolled = [], blocked = [], spaceRows = [], memberRows = []] = rows;
	const devices = await usableDevices(enrolled, blocked);
	const self = devices.get(requester.deviceId);
	// The device can have changed since its signature was checked. Its next request says how.
	if (groups.length !== 1 || self?.enrollment.public_key !== requester.publicKey)
		throw new Error("group_view_unavailable");
	const spaces = viewSpaces(spaceRows);
	const listed = new Set<string>();
	for (const row of memberRows) {
		const member = viewMember(row);
		const space = spaces.get(String(row.scope_id));
		if (!space) throw new Error("group_view_unavailable");
		if (!devices.has(member.device_id)) continue;
		space.members.push(member);
		listed.add(member.device_id);
	}
	return {
		kind: "view",
		keyId: self.key_id,
		devices: [...devices.values()].filter(({ enrollment }) => listed.has(enrollment.device_id)),
		spaces: [...spaces.values()],
	};
}

/**
 * Everything the coordinator says about the requester's access in one group. `readBatch` runs the
 * statements in one transaction, so the answer shows one state of Spaces, members, devices and keys.
 */
export async function readGroupView(
	readBatch: ReadBatch | undefined,
	requester: GroupViewRequester,
): Promise<GroupViewResult> {
	try {
		if (!readBatch) throw new Error("group_view_unavailable");
		const rows = await readBatch<Row>(readStatements(requester));
		const { devices, blockedKeys, spaces, memberships } = GROUP_VIEW_LIMITS;
		const limits = [1, devices, blockedKeys, spaces, memberships];
		if (rows.length !== limits.length) throw new Error("group_view_unavailable");
		if (rows.some((result, index) => result.length > (limits[index] ?? 0)))
			return { kind: "refused", error: "group_view_too_large" };
		return await assembleView(requester, rows);
	} catch {
		return { kind: "refused", error: "group_view_unavailable" };
	}
}
