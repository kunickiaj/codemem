/**
 * Removals saved on this device that the coordinator may never have heard of. The sharing job
 * writes its local refusal only after it has read the coordinator, so a removal saved while the
 * coordinator was out of reach, or just before an adoption, leaves no refusal behind.
 */
import type { Database } from "./db.js";
import { recipientPolicyManagedScopeId } from "./recipient-policy-reconciler.js";
import {
	canonicalProjectRecipientRows,
	deriveRecipientPolicyEffectiveDevicesFromDatabase,
} from "./recipient-policy-reconciliation.js";
import {
	canonicalRepositoryProjectIdentity,
	repositoryIdentitiesByWorkspace,
} from "./repository-mapping-aliases.js";

const MAPPED_SQL = `SELECT workspace_identity FROM project_scope_mappings
	WHERE scope_id = ? AND workspace_identity IS NOT NULL`;

const PERSON_DEVICES_SQL = "SELECT device_id FROM identity_devices WHERE identity_id = ?";

const TEAM_DEVICES_SQL = `SELECT device.device_id FROM identity_devices AS device
	JOIN policy_team_memberships AS member ON member.identity_id = device.identity_id
	WHERE member.team_id = ?`;

/** The Project that the sharing job keeps the Space for. Null for any other Space. */
function projectOfSpace(db: Database, scopeId: string): string | null {
	const repositories = repositoryIdentitiesByWorkspace(db);
	for (const identity of db.prepare(MAPPED_SQL).pluck().all(scopeId) as string[]) {
		const project = canonicalRepositoryProjectIdentity(repositories, identity);
		if (recipientPolicyManagedScopeId(db, project) === scopeId) return project;
	}
	return null;
}

/**
 * When each device was last taken off the Space's Project here, for devices that the Project's
 * current sharing doesn't reach.
 */
export function unsentRemovalTimes(db: Database, scopeId: string): ReadonlyMap<string, string> {
	const times = new Map<string, string>();
	const project = projectOfSpace(db, scopeId);
	if (!project) return times;
	const removals = canonicalProjectRecipientRows(db, project).filter(
		(row) => row.status === "revoked" && row.provenance === "user",
	);
	if (removals.length === 0) return times;
	// A blocked policy names no devices, and the job ends nothing then.
	const desired = deriveRecipientPolicyEffectiveDevicesFromDatabase(db, project);
	if (desired.status !== "eligible") return times;
	for (const { recipient_kind: kind, recipient_id: id, updated_at: removedAt } of removals) {
		const sql = kind === "team" ? TEAM_DEVICES_SQL : PERSON_DEVICES_SQL;
		for (const deviceId of db.prepare(sql).pluck().all(id) as string[])
			if (removedAt > (times.get(deviceId) ?? "")) times.set(deviceId, removedAt);
	}
	for (const { deviceId } of desired.devices) times.delete(deviceId);
	return times;
}
