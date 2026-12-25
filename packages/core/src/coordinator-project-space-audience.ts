/**
 * Who receives a Project's memories, as the admin's preview read it, checked again by the statement
 * that writes the record. The record's own revision doesn't move when a Space's members change, so
 * only this check notices that one member replaced another after the preview.
 */
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";

/** One current member of a Space the change affects. The device ID, key and person identify it. */
export interface ReviewedSpaceMember {
	scope_id: string;
	device_id: string;
	public_key: string;
	/** The person the coordinator lists for the device, or null when it lists none. */
	identity_id: string | null;
	/** Whether the coordinator sends to the device: its enrollment is enabled and not revoked. */
	receives: boolean;
}

const MAX_MEMBERS = 2000;

const isText = (value: unknown): value is string =>
	typeof value === "string" && value.length > 0 && !value.includes("\0");

function isReviewedMember(value: unknown): value is ReviewedSpaceMember {
	if (!value || typeof value !== "object") return false;
	const member = value as Record<string, unknown>;
	return (
		isText(member.scope_id) &&
		isText(member.device_id) &&
		isText(member.public_key) &&
		(member.identity_id === null || isText(member.identity_id)) &&
		typeof member.receives === "boolean"
	);
}

/**
 * The members as the check reads them, or null when they are not valid. Each member may appear once
 * per Space, because the check compares how many there are. The key ID comes from the key itself:
 * SQL can't derive it, and a device can be revoked by key alone.
 */
export async function reviewedAudienceJson(members: unknown): Promise<string | null> {
	if (!Array.isArray(members) || members.length > MAX_MEMBERS) return null;
	if (!members.every(isReviewedMember)) return null;
	const keys = new Set(
		members.map((member) => JSON.stringify([member.scope_id, member.device_id])),
	);
	if (keys.size !== members.length) return null;
	return JSON.stringify(
		await Promise.all(
			members.map(async ({ scope_id, device_id, public_key, identity_id, receives }) => ({
				scope_id,
				device_id,
				public_key,
				identity_id,
				receives,
				key_id: await ed25519KeyIdForRevocation(public_key),
			})),
		),
	);
}

const reviewed = (field: string) => `json_extract(reviewed.value, '$.${field}')`;

/** The person an admin listing shows: the enrollment's, else its key's only ownership binding. */
const PERSON = `COALESCE(e.identity_id, (
	SELECT CASE WHEN count(*) = 1 AND max(b.key_id) = ${reviewed("key_id")} THEN max(b.identity_id) END
	FROM coordinator_device_ownership_bindings b WHERE b.device_id = e.device_id
))`;

const RECEIVES = `(e.enabled = 1 AND NOT EXISTS (
	SELECT 1 FROM coordinator_device_revocations r
	WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
		OR (r.subject_kind = 'ed25519_key' AND r.subject_value = ${reviewed("key_id")})
))`;

/**
 * SQL that holds when the affected Spaces have exactly the reviewed members: as many as reviewed,
 * and each reviewed one still there with the same key, person and delivery. A member without an
 * enrollment matches nothing, so it refuses the change.
 *
 * `affectedMembers` is a FROM clause with its conditions over memberships `m`. `audience` and
 * `groupId` are the SQL parameters for the reviewed members' JSON and the coordinator group.
 */
export function audienceAsReviewedSql(
	affectedMembers: string,
	{ audience, groupId }: { audience: string; groupId: string },
): string {
	return `(SELECT count(*) ${affectedMembers}) = json_array_length(${audience})
		AND NOT EXISTS (
			SELECT 1 FROM json_each(${audience}) reviewed
			WHERE NOT EXISTS (
				SELECT 1 ${affectedMembers}
					AND m.scope_id = ${reviewed("scope_id")} AND m.device_id = ${reviewed("device_id")}
					AND EXISTS (
						SELECT 1 FROM enrolled_devices e
						WHERE e.group_id = ${groupId} AND e.device_id = m.device_id
							AND e.public_key = ${reviewed("public_key")}
							AND ${PERSON} IS ${reviewed("identity_id")}
							AND ${RECEIVES} = ${reviewed("receives")}
					)
			)
		)`;
}
