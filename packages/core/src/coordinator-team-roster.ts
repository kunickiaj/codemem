import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { TEAM_ROSTER_STORAGE_PRESENT_SQL } from "./coordinator-team-roster-schema.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

interface TeamGroup {
	teamId: string;
	groupId: string;
}

interface TeamRosterChoice {
	deviceId: string;
	ownershipBindingId: string;
	keyFingerprint: string;
	decision: "included" | "excluded";
}

export interface TeamRosterContents {
	deviceMode: "person_all_devices" | "reviewed_allowlist";
	memberIdentityIds: readonly string[];
	deviceChoices: readonly TeamRosterChoice[];
}

interface RosterHeader {
	revision: number;
	deviceMode: TeamRosterContents["deviceMode"];
	adoptedByDeviceId: string;
	adoptedAt: string;
}

export type TeamRoster = TeamGroup & RosterHeader & TeamRosterContents;

type Batch = Pick<DeviceRemovalBackend, "batch">;
type Statement = Parameters<Batch["batch"]>[0][number];

const BINDING_SOURCE = "FROM coordinator_team_group_bindings WHERE team_id = ? AND group_id = ?";
const BOUND_TEAM = `SELECT team_id ${BINDING_SOURCE}`;
const ROSTER = `SELECT 1 FROM coordinator_teams WHERE team_id = (${BOUND_TEAM})`;
const CURRENT_REVISION = `${ROSTER} AND revision = ?`;

const READ_SCOPE = `WHERE team.team_id = (${BOUND_TEAM}) AND team.revision > 0`;
const HEADER = `SELECT revision, device_mode AS deviceMode,
 adopted_by_device_id AS adoptedByDeviceId, adopted_at AS adoptedAt
 FROM coordinator_teams AS team ${READ_SCOPE}`;

const ADOPT = `INSERT INTO coordinator_teams
 (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
 SELECT team_id, 0, ?, ?, ? ${BINDING_SOURCE}
 ON CONFLICT (team_id) DO NOTHING`;

const WRITE_REVISION = `UPDATE coordinator_teams SET revision = revision + 1, device_mode = ?
 WHERE team_id = (${BOUND_TEAM}) AND revision = ?`;

function key({ teamId, groupId }: TeamGroup): [string, string] {
	if (!isStrictRecipientPolicyId(teamId) || !isStrictRecipientPolicyId(groupId))
		throw new Error("invalid_input");
	return [teamId, groupId];
}

function rows<T>(result: unknown): T[] {
	const value = (result as { results?: unknown } | null)?.results;
	if (!Array.isArray(value)) throw new Error("team_roster_incomplete");
	return value as T[];
}

/** Read these together with any other evidence that must match this roster revision. */
export function teamRosterReadStatements(target: TeamGroup): Statement[] {
	const values = key(target);
	return [
		{ sql: HEADER, values, read: true },
		{
			sql: `SELECT identity_id FROM coordinator_team_members
			 JOIN coordinator_teams AS team USING (team_id) ${READ_SCOPE}
			 ORDER BY identity_id`,
			values,
			read: true,
		},
		{
			sql: `SELECT device_id AS deviceId, ownership_binding_id AS ownershipBindingId,
			  key_fingerprint AS keyFingerprint, decision FROM coordinator_team_device_choices
			 JOIN coordinator_teams AS team USING (team_id) ${READ_SCOPE}
			 ORDER BY device_id`,
			values,
			read: true,
		},
	];
}

export function teamRosterReadResult(
	target: TeamGroup,
	results: readonly unknown[],
): TeamRoster | null {
	const [header, members, choices] = results;
	const [roster, extra] = rows<RosterHeader>(header);
	if (!roster || extra) return null;
	return {
		teamId: target.teamId,
		groupId: target.groupId,
		...roster,
		memberIdentityIds: rows<{ identity_id: string }>(members).map((row) => row.identity_id),
		deviceChoices: rows<TeamRosterChoice>(choices),
	};
}

function checkWrite(results: unknown[], revision: number): number {
	const [write, binding, roster] = results.slice(-3);
	const changes = (write as { meta?: { changes?: unknown } } | null)?.meta?.changes;
	if (changes === 1) return revision + 1;
	if (changes !== 0) throw new Error("team_roster_incomplete");
	if (rows(binding).length === 0) throw new Error("team_roster_binding_missing");
	if (revision === 0) throw new Error("team_roster_already_adopted");
	if (rows(roster).length === 0) throw new Error("team_roster_missing");
	throw new Error("team_roster_revision_conflict");
}

function replaceContents(
	target: [string, string],
	revision: number,
	contents: TeamRosterContents,
): Statement[] {
	const current = [...target, revision];
	return [
		{
			sql: `DELETE FROM coordinator_team_members WHERE team_id = ? AND EXISTS (${CURRENT_REVISION})`,
			values: [target[0], ...current],
		},
		{
			sql: `DELETE FROM coordinator_team_device_choices WHERE team_id = ? AND EXISTS (${CURRENT_REVISION})`,
			values: [target[0], ...current],
		},
		{
			sql: `INSERT INTO coordinator_team_members (team_id, identity_id)
			 SELECT ?, value FROM json_each(?) WHERE EXISTS (${CURRENT_REVISION})`,
			values: [target[0], JSON.stringify(contents.memberIdentityIds), ...current],
		},
		{
			sql: `INSERT INTO coordinator_team_device_choices
			 (team_id, device_id, ownership_binding_id, key_fingerprint, decision)
			 SELECT ?, value ->> '$.deviceId', value ->> '$.ownershipBindingId',
			  value ->> '$.keyFingerprint', value ->> '$.decision'
			 FROM json_each(?) WHERE EXISTS (${CURRENT_REVISION})`,
			values: [target[0], JSON.stringify(contents.deviceChoices), ...current],
		},
		{ sql: WRITE_REVISION, values: [contents.deviceMode, ...current] },
		{ sql: BOUND_TEAM, values: target, read: true },
		{ sql: ROSTER, values: target, read: true },
	];
}

/** Internal storage only. Choice pins record intent; they do not verify ownership or grant access. */
export class TeamRosterOperations {
	constructor(
		private readonly backend: Batch,
		private readonly clock: () => number = Date.now,
	) {}

	private async runBatch(statements: Statement[]): Promise<unknown[]> {
		const results = await this.backend.batch(statements);
		if (results.length !== statements.length) throw new Error("team_roster_incomplete");
		return results;
	}

	private async requireStorage(): Promise<void> {
		const [availability] = await this.runBatch([
			{ sql: TEAM_ROSTER_STORAGE_PRESENT_SQL, values: [], read: true },
		]);
		if (rows<{ present: number }>(availability)[0]?.present !== 1)
			throw new Error("team_roster_unavailable");
	}

	/** A missing or wrong-group roster returns null. An adopted roster may have no members. */
	async read(target: TeamGroup): Promise<TeamRoster | null> {
		const [teamId, groupId] = key(target);
		const captured = { teamId, groupId };
		await this.requireStorage();
		return teamRosterReadResult(captured, await this.runBatch(teamRosterReadStatements(captured)));
	}

	async adopt(target: TeamGroup, contents: TeamRosterContents, deviceId: string): Promise<number> {
		const binding = key(target);
		if (!isStrictRecipientPolicyId(deviceId)) throw new Error("invalid_input");
		const adoptedAt = new Date(this.clock()).toISOString();
		await this.requireStorage();
		// Revision zero exists only inside the adoption batch. A second adoption
		// cannot match it, even if it submitted the same device, time and roster.
		const results = await this.runBatch([
			{ sql: ADOPT, values: [contents.deviceMode, deviceId, adoptedAt, ...binding] },
			...replaceContents(binding, 0, contents),
		]);
		return checkWrite(results, 0);
	}

	async edit(
		target: TeamGroup,
		expectedRevision: number,
		contents: TeamRosterContents,
	): Promise<number> {
		const binding = key(target);
		if (
			!Number.isSafeInteger(expectedRevision) ||
			expectedRevision < 1 ||
			expectedRevision === Number.MAX_SAFE_INTEGER
		)
			throw new Error("invalid_input");
		await this.requireStorage();
		// D1 cannot branch between statements. Each child write checks the
		// previous revision, and only the final write advances it.
		const results = await this.runBatch(replaceContents(binding, expectedRevision, contents));
		return checkWrite(results, expectedRevision);
	}
}
