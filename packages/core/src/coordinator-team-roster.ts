import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	currentTeamRosterChoiceEvidenceRead,
	currentTeamRosterChoicesPredicate,
	type TeamRosterChoiceEvidence,
	verifyTeamRosterChoiceEvidence,
} from "./coordinator-team-roster-choice-evidence.js";
import { TEAM_ROSTER_STORAGE_PRESENT_SQL } from "./coordinator-team-roster-schema.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

interface TeamGroup {
	teamId: string;
	groupId: string;
}

type ChoiceTarget = TeamGroup & { coordinatorId: string };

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
type EvidencePredicate = ReturnType<typeof currentTeamRosterChoicesPredicate>;
type RosterWrite = { adoptedByDeviceId: string } | { expectedRevision: number };

const BINDING_SOURCE =
	"FROM main.coordinator_team_group_bindings WHERE team_id = ? AND group_id = ?";
const BOUND_TEAM = `SELECT team_id ${BINDING_SOURCE}`;
const ROSTER = `SELECT 1 FROM main.coordinator_teams WHERE team_id = (${BOUND_TEAM})`;
const CURRENT_REVISION = `${ROSTER} AND revision = ?`;

const READ_SCOPE = `WHERE team.team_id = (${BOUND_TEAM}) AND team.revision > 0`;
const HEADER = `SELECT revision, device_mode AS deviceMode,
 adopted_by_device_id AS adoptedByDeviceId, adopted_at AS adoptedAt
 FROM main.coordinator_teams AS team ${READ_SCOPE}`;

const ADOPT = `INSERT INTO main.coordinator_teams
 (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
 SELECT team_id, 0, ?, ?, ? ${BINDING_SOURCE}`;

const WRITE_REVISION = `UPDATE main.coordinator_teams SET revision = revision + 1, device_mode = ?
 WHERE team_id = (${BOUND_TEAM}) AND revision = ?`;

function key({ teamId, groupId }: TeamGroup): [string, string] {
	if (!isStrictRecipientPolicyId(teamId) || !isStrictRecipientPolicyId(groupId))
		throw new Error("invalid_input");
	return [teamId, groupId];
}

function rows<T>(result: unknown): T[] {
	const { results, success } = (result ?? {}) as { results?: unknown; success?: unknown };
	// A failed result can carry an empty list, which must not read as an empty roster.
	if (success === false || !Array.isArray(results)) throw new Error("team_roster_incomplete");
	return results as T[];
}

/** Read these together with any other evidence that must match this roster revision. */
export function teamRosterReadStatements(target: TeamGroup): Statement[] {
	const values = key(target);
	return [
		{ sql: HEADER, values, read: true },
		{
			sql: `SELECT identity_id FROM main.coordinator_team_members
			 JOIN main.coordinator_teams AS team USING (team_id) ${READ_SCOPE}
			 ORDER BY identity_id`,
			values,
			read: true,
		},
		{
			sql: `SELECT device_id AS deviceId, ownership_binding_id AS ownershipBindingId,
			  key_fingerprint AS keyFingerprint, decision FROM main.coordinator_team_device_choices
			 JOIN main.coordinator_teams AS team USING (team_id) ${READ_SCOPE}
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

function writeRevision(write: RosterWrite): number {
	if ("adoptedByDeviceId" in write) {
		if (!isStrictRecipientPolicyId(write.adoptedByDeviceId)) throw new Error("invalid_input");
		return 0;
	}
	const { expectedRevision } = write;
	if (
		!Number.isSafeInteger(expectedRevision) ||
		expectedRevision < 1 ||
		expectedRevision === Number.MAX_SAFE_INTEGER
	)
		throw new Error("invalid_input");
	return expectedRevision;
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

function rosterMutation(evidence?: EvidencePredicate) {
	return (sql: string, values: Statement["values"]): Statement => {
		if (!evidence) return { sql, values };
		return { sql: `${sql} AND (${evidence.sql})`, values: [...values, ...evidence.values] };
	};
}

function replaceContents(
	target: [string, string],
	revision: number,
	contents: TeamRosterContents,
	mutation: ReturnType<typeof rosterMutation>,
): Statement[] {
	const current = [...target, revision];
	return [
		mutation(
			`DELETE FROM main.coordinator_team_members WHERE team_id = ? AND EXISTS (${CURRENT_REVISION})`,
			[target[0], ...current],
		),
		mutation(
			`DELETE FROM main.coordinator_team_device_choices WHERE team_id = ? AND EXISTS (${CURRENT_REVISION})`,
			[target[0], ...current],
		),
		mutation(
			`INSERT INTO main.coordinator_team_members (team_id, identity_id)
			 SELECT ?, value FROM json_each(?) WHERE EXISTS (${CURRENT_REVISION})`,
			[target[0], JSON.stringify(contents.memberIdentityIds), ...current],
		),
		mutation(
			`INSERT INTO main.coordinator_team_device_choices
			 (team_id, device_id, ownership_binding_id, key_fingerprint, decision)
			 SELECT ?, value ->> '$.deviceId', value ->> '$.ownershipBindingId',
			  value ->> '$.keyFingerprint', value ->> '$.decision'
			 FROM json_each(?) WHERE EXISTS (${CURRENT_REVISION})`,
			[target[0], JSON.stringify(contents.deviceChoices), ...current],
		),
		mutation(WRITE_REVISION, [contents.deviceMode, ...current]),
		{ sql: BOUND_TEAM, values: target, read: true },
		{ sql: ROSTER, values: target, read: true },
	];
}

function snapshotContents(contents: TeamRosterContents): TeamRosterContents {
	return {
		deviceMode: contents.deviceMode,
		memberIdentityIds: [...contents.memberIdentityIds],
		deviceChoices: Array.from(
			contents.deviceChoices,
			({ deviceId, ownershipBindingId, keyFingerprint, decision }) => ({
				deviceId,
				ownershipBindingId,
				keyFingerprint,
				decision,
			}),
		),
	};
}

async function verifyChoice(
	{ deviceId, ownershipBindingId, keyFingerprint }: TeamRosterChoice,
	result: unknown,
) {
	const found = rows<TeamRosterChoiceEvidence>(result);
	const evidence = await verifyTeamRosterChoiceEvidence(
		found.length === 1 ? (found[0] ?? null) : null,
		keyFingerprint,
	);
	// JSON extraction in SQLite need not preserve text after an embedded NUL.
	// Ownership IDs already have a database constraint against it.
	if (!evidence || evidence.publicKey.includes("\0")) throw new Error("team_roster_stale_evidence");
	const { identityId, keyId, publicKey } = evidence;
	return { deviceId, ownershipBindingId, keyFingerprint, identityId, keyId, publicKey };
}

/** Internal storage only. Plain writes record pins without verifying them. No write grants access. */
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
		return this.writeRoster(target, contents, { adoptedByDeviceId: deviceId });
	}

	async edit(
		target: TeamGroup,
		expectedRevision: number,
		contents: TeamRosterContents,
	): Promise<number> {
		return this.writeRoster(target, contents, { expectedRevision });
	}

	/** Dormant: verifies only active choice pins. Does not verify the adopter or record a nonce. */
	async adoptWithCurrentChoices(
		target: ChoiceTarget,
		contents: TeamRosterContents,
		deviceId: string,
	): Promise<number> {
		return this.writeWithCurrentChoices(target, contents, { adoptedByDeviceId: deviceId });
	}

	/** Dormant: rejects stale pins, including exclusions. Historical exclusions need a policy. */
	async editWithCurrentChoices(
		target: ChoiceTarget,
		expectedRevision: number,
		contents: TeamRosterContents,
	): Promise<number> {
		return this.writeWithCurrentChoices(target, contents, { expectedRevision });
	}

	private async readChoiceEvidence(
		{ groupId, coordinatorId }: ChoiceTarget,
		choices: TeamRosterContents["deviceChoices"],
	): Promise<EvidencePredicate> {
		const reads = choices.map((choice) => {
			const { sql, values } = currentTeamRosterChoiceEvidenceRead({
				...choice,
				groupId,
				coordinatorId,
			});
			return { sql, values: [...values], read: true };
		});
		const results = reads.length ? await this.runBatch(reads) : [];
		const verified = await Promise.all(
			choices.map((choice, index) => verifyChoice(choice, results[index])),
		);
		return currentTeamRosterChoicesPredicate(groupId, coordinatorId, verified);
	}

	private async writeWithCurrentChoices(
		target: ChoiceTarget,
		input: TeamRosterContents,
		write: RosterWrite,
	): Promise<number> {
		const { teamId, groupId, coordinatorId } = target;
		if (!isStrictRecipientPolicyId(coordinatorId)) throw new Error("invalid_input");
		// Use the same pins for verification and storage even across asynchronous reads.
		const contents = snapshotContents(input);
		return this.writeRoster({ teamId, groupId }, contents, write, { coordinatorId });
	}

	private async writeRoster(
		target: TeamGroup,
		contents: TeamRosterContents,
		write: RosterWrite,
		check?: { coordinatorId: string },
	): Promise<number> {
		const binding = key(target);
		const revision = writeRevision(write);
		const adoptedAt = revision === 0 ? new Date(this.clock()).toISOString() : "";
		await this.requireStorage();
		const evidence = check
			? await this.readChoiceEvidence({ ...target, ...check }, contents.deviceChoices)
			: undefined;
		const mutation = rosterMutation(evidence);
		const statements: Statement[] = [];
		if (evidence) {
			statements.push({
				sql: `SELECT (${evidence.sql}) AS current`,
				values: [...evidence.values],
				read: true,
			});
		}
		if ("adoptedByDeviceId" in write) {
			// Only this batch can see revision zero. A second adoption cannot match it.
			const insert = mutation(ADOPT, [
				contents.deviceMode,
				write.adoptedByDeviceId,
				adoptedAt,
				...binding,
			]);
			statements.push({ ...insert, sql: `${insert.sql} ON CONFLICT (team_id) DO NOTHING` });
		}
		// The batch's own writes do not change the evidence. Every mutation also
		// checks the team binding and only the last write advances the revision.
		statements.push(...replaceContents(binding, revision, contents, mutation));
		const results = await this.runBatch(statements);
		if (evidence) {
			const current = rows<{ current: number }>(results[0])[0]?.current;
			if (current === 0) throw new Error("team_roster_stale_evidence");
			if (current !== 1) throw new Error("team_roster_incomplete");
		}
		return checkWrite(results, revision);
	}
}
