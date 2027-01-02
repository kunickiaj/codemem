import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	ENROLLMENT_FIELDS,
	enrollmentFieldSql,
	isCurrentScopeMember,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
	usableDeviceIdSql,
} from "./coordinator-scope-authorization.js";
import type {
	CoordinatorEnrollment,
	CoordinatorScope,
	CoordinatorScopeMembership,
} from "./coordinator-store-contract.js";

/**
 * What one answer may hold. A larger group is refused, because pages could mix two states.
 * `bytes` limits the stored values as JSON. The answer itself has the limit `answerBytes`.
 */
export const GROUP_VIEW_LIMITS = {
	devices: { rows: 500, bytes: 1_000_000 },
	spaces: { rows: 500, bytes: 1_000_000 },
	memberships: { rows: 50_000, bytes: 10_000_000 },
	blockedKeys: 10_000,
	answerBytes: 10_000_000,
} as const;

/** The enrollment that the signature was verified against. */
export type GroupViewRequester = Pick<
	CoordinatorEnrollment,
	"group_id" | "device_id" | "public_key" | "fingerprint" | "identity_id"
>;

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

/** Result names and the columns that they come from. */
type Columns = Record<string, string>;
const columns = (alias: string, fields: readonly string[], prefix = ""): Columns =>
	Object.fromEntries(fields.map((field) => [prefix + field, `${alias}.${field}`]));
const selected = (read: Columns) =>
	Object.entries(read)
		.map(([name, column]) => `${column} AS ${name}`)
		.join(", ");

const BINDING_FIELDS = ["group_id", "coordinator_id", "manifest_issuer_device_id", "manifest_hash"];
const REQUESTER_FIELDS = ["scope_id", "status", "membership_epoch", ...BINDING_FIELDS];
const MEMBER_FIELDS = ["scope_id", "device_id", "role", "membership_epoch", "updated_at"];

/** The same rule as `isCurrentScopeMember`, for an active membership of Space `s`. */
const isCurrent = (alias: string) => `${alias}.membership_epoch >= s.membership_epoch
 AND ${BINDING_FIELDS.map(
		(field) => `(${alias}.${field} IS NULL OR ${alias}.${field} = s.${field})`,
 ).join(" AND ")}`;

const isText = (value: string) =>
	`(typeof(${value}) = 'text' AND ${value} <> '' AND instr(${value}, char(0)) = 0)`;

/** Whether the fields that `isCurrent` compares are ones that the member route would accept. */
const isReadable = (alias: string) => `(typeof(${alias}.membership_epoch) = 'integer'
 AND ${alias}.membership_epoch BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
 AND ${BINDING_FIELDS.map((field) => `(${alias}.${field} IS NULL OR ${isText(`${alias}.${field}`)})`).join(" AND ")})`;

/** An active membership, or one whose status can't be read. Treating that as ended would guess. */
const mayBeActive = (alias: string) =>
	`(${alias}.status = 'active' OR NOT ${isText(`${alias}.status`)})`;
const isDamaged = (alias: string) => `(NOT ${isText(`${alias}.status`)}
 OR (${alias}.status = 'active' AND NOT ${isReadable(alias)}))`;

const notBlocked = (kind: string, value: string) => `NOT EXISTS (
 SELECT 1 FROM coordinator_device_revocations r
 WHERE r.subject_kind = '${kind}' AND r.subject_value = ${value})`;

interface Part {
	columns: Columns;
	/** Everything after FROM, with `values` bound to its placeholders. */
	source: string;
	values: string[];
	order: string;
	limit: { rows: number; bytes: number };
	/** Counts rows that could be left out only because they are damaged. */
	damaged?: string;
}

/**
 * Measures a part, then reads it only if it fits, so an oversized part never leaves the database.
 * The two statements must run in one transaction.
 */
function measuredRead(part: Part): AuthLinkStatement[] {
	const { source, values, order, limit, damaged = "0" } = part;
	const stored = Object.values(part.columns).join(", ");
	const measured = `(SELECT length(CAST(json_array(${stored}) AS BLOB)) AS bytes, ${damaged} AS damaged
  FROM ${source} LIMIT ${limit.rows + 1})`;
	const fits = `COUNT(*) <= ${limit.rows} AND COALESCE(SUM(bytes), 0) <= ${limit.bytes}`;
	return [
		{
			sql: `SELECT ${fits} AS fits, COALESCE(SUM(damaged), 0) AS damaged FROM ${measured}`,
			values,
		},
		{
			sql: `SELECT ${selected(part.columns)} FROM ${source} AND (SELECT ${fits} FROM ${measured}) ORDER BY ${order}`,
			values: [...values, ...values],
		},
	];
}

const ENROLLMENT_COLUMNS: Columns = Object.fromEntries(
	ENROLLMENT_FIELDS.map((field) => [field, enrollmentFieldSql("e", field)]),
);
const SELF_SQL = `SELECT ${selected(ENROLLMENT_COLUMNS)} FROM enrolled_devices e
 JOIN groups g ON g.group_id = e.group_id AND g.archived_at IS NULL
 WHERE e.group_id = ? AND e.device_id = ? AND ${notBlocked("device_id", "e.device_id")}
 AND ${notBlocked("ed25519_key", "?")}`;
// Devices enrolled by an older coordinator can lack a stored key ID, so SQL can't match these.
const BLOCKED_KEYS_SQL = `SELECT subject_value FROM coordinator_device_revocations
 WHERE subject_kind = 'ed25519_key' LIMIT ${GROUP_VIEW_LIMITS.blockedKeys + 1}`;

// Spaces are few, so they are read before the rule for a current member is applied.
const SPACES = `coordinator_scope_memberships mine
 JOIN coordinator_scopes s ON s.scope_id = mine.scope_id
 WHERE mine.device_id = ? AND ${mayBeActive("mine")} AND ${mayBeActive("s")}
 AND (s.group_id = ? OR (s.group_id IS NOT NULL AND NOT ${isText("s.group_id")}))`;
const SHARED = `coordinator_scope_memberships mine
 JOIN coordinator_scopes s ON s.scope_id = mine.scope_id
 JOIN coordinator_scope_memberships m ON m.scope_id = s.scope_id
 WHERE mine.device_id = ? AND mine.status = 'active' AND s.group_id = ? AND s.status = 'active'
 AND ${isCurrent("mine")} AND ${usableDeviceIdSql("m.device_id")}`;
const CURRENT = `m.status = 'active' AND ${isCurrent("m")}`;
const MEMBERS = `${SHARED} AND ((${CURRENT}) OR ${isDamaged("m")})`;
// Starts from the shared Spaces, so that the rest of a large group costs nothing. More rows
// than the inner limit can't be answered, because the part for memberships doesn't fit then.
const DEVICES = `enrolled_devices e
 WHERE e.group_id = ? AND e.device_id IN (
  SELECT m.device_id FROM ${SHARED} AND ${CURRENT}
  LIMIT ${GROUP_VIEW_LIMITS.memberships.rows + 1})
 AND ${notBlocked("device_id", "e.device_id")}`;

function readStatements(requester: GroupViewRequester, keyId: string): AuthLinkStatement[] {
	const { group_id: groupId, device_id: deviceId } = requester;
	return [
		{ sql: SELF_SQL, values: [groupId, deviceId, keyId] },
		{ sql: BLOCKED_KEYS_SQL, values: [] },
		...measuredRead({
			columns: ENROLLMENT_COLUMNS,
			source: DEVICES,
			values: [groupId, deviceId, groupId],
			order: "e.device_id",
			limit: GROUP_VIEW_LIMITS.devices,
		}),
		...measuredRead({
			columns: {
				...columns("s", SCOPE_FIELDS),
				...columns("mine", REQUESTER_FIELDS, "mine_"),
			},
			source: SPACES,
			values: [deviceId, groupId],
			order: "s.scope_id",
			limit: GROUP_VIEW_LIMITS.spaces,
		}),
		...measuredRead({
			columns: columns("m", [...MEMBER_FIELDS, "signed_manifest_json"]),
			source: MEMBERS,
			values: [deviceId, groupId],
			order: "m.scope_id, m.device_id",
			limit: GROUP_VIEW_LIMITS.memberships,
			damaged: isDamaged("m"),
		}),
	];
}

const unavailable = () => new Error("group_view_unavailable");

/** The device can have changed since its signature was checked. Its next request says how. */
function requireSameRequester(rows: Row[], requester: GroupViewRequester): void {
	const [current] = rows;
	requireScopeAuthorizationRecord(current, ENROLLMENT_FIELDS);
	const same = (["public_key", "fingerprint", "identity_id"] as const).every(
		(field) => current?.[field] === requester[field],
	);
	if (!same || current?.enabled !== 1) throw unavailable();
}

type ViewDevice = GroupView["devices"][number];

/** Enabled devices that aren't blocked, by ID. A key without a key ID can't be a member. */
async function usableDevices(rows: Row[], blocked: Row[]): Promise<Map<string, ViewDevice>> {
	const blockedKeys = new Set(blocked.map((row) => row.subject_value));
	const devices = new Map<string, ViewDevice>();
	for (const row of rows) {
		requireScopeAuthorizationRecord(row, ENROLLMENT_FIELDS);
		const enrollment = row as unknown as CoordinatorEnrollment;
		if (enrollment.enabled !== 1) continue;
		const keyId = await ed25519KeyIdForRevocation(enrollment.public_key);
		if (keyId && !blockedKeys.has(keyId))
			devices.set(enrollment.device_id, { enrollment, key_id: keyId });
	}
	return devices;
}

function viewSpaces(rows: Row[]): Map<string, GroupView["spaces"][number]> {
	const spaces = new Map<string, GroupView["spaces"][number]>();
	for (const row of rows) {
		const pick = (fields: readonly string[], prefix = "") =>
			Object.fromEntries(fields.map((field) => [field, row[prefix + field]]));
		const space = pick(SCOPE_FIELDS);
		const mine = pick(REQUESTER_FIELDS, "mine_");
		requireScopeAuthorizationRecord(space, SCOPE_FIELDS);
		requireScopeAuthorizationRecord(mine, REQUESTER_FIELDS);
		const scope = space as unknown as CoordinatorScope;
		if (!isCurrentScopeMember(scope, mine as unknown as CoordinatorScopeMembership)) continue;
		// Leaving the Space out would tell the device that it lost it.
		if (scope.authority_type !== "coordinator") throw unavailable();
		spaces.set(scope.scope_id, { scope, members: [] });
	}
	return spaces;
}

function viewMember(row: Row): GroupViewMember {
	requireScopeAuthorizationRecord(row, [...MEMBER_FIELDS, "signed_manifest_json"]);
	const { scope_id: _scope, signed_manifest_json: manifest, ...member } = row;
	return {
		...(member as unknown as GroupViewMember),
		...(manifest === null ? {} : { signed_manifest_json: manifest as string }),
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
		const keyId = await ed25519KeyIdForRevocation(requester.public_key);
		if (!readBatch || !keyId) throw unavailable();
		const read = await readBatch<Row>(readStatements(requester, keyId));
		const [self = [], blocked = [], deviceSize, devices, spaceSize, spaces, memberSize, members] =
			read;
		if (!deviceSize || !devices || !spaceSize || !spaces || !memberSize || !members)
			throw unavailable();
		requireSameRequester(self, requester);
		const sizes = [deviceSize[0], spaceSize[0], memberSize[0]];
		if (blocked.length > GROUP_VIEW_LIMITS.blockedKeys || sizes.some((size) => size?.fits !== 1))
			return { kind: "refused", error: "group_view_too_large" };
		if (sizes.some((size) => size?.damaged !== 0)) throw unavailable();
		return {
			kind: "view",
			keyId,
			...withMembers(viewSpaces(spaces), await usableDevices(devices, blocked), members),
		};
	} catch {
		return { kind: "refused", error: "group_view_unavailable" };
	}
}

function withMembers(
	spaces: ReturnType<typeof viewSpaces>,
	devices: Map<string, ViewDevice>,
	rows: Row[],
): Pick<GroupView, "devices" | "spaces"> {
	for (const row of rows) {
		const member = viewMember(row);
		const space = spaces.get(String(row.scope_id));
		if (!space) throw unavailable();
		if (devices.has(member.device_id)) space.members.push(member);
	}
	return { devices: [...devices.values()], spaces: [...spaces.values()] };
}
