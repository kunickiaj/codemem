import {
	coordinatorAccessMembershipRead,
	diffCoordinatorAccess,
	isValidMembershipSnapshot,
	type MembershipSnapshot,
	matchesMembership,
	readCoordinatorAccessMembership,
} from "./coordinator-access-preview.js";
import {
	type AudienceBoundary,
	type AudienceDeviceGroup,
	type AudienceRecovery,
	type AudienceSnapshot,
	type CoordinatorAudienceEntry,
	expandCoordinatorAudience,
} from "./coordinator-audience-expansion.js";
import { planCoordinatorAudienceSnapshot } from "./coordinator-audience-snapshot.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";

type BatchStatements = Parameters<DeviceRemovalBackend["batch"]>[0];

function fixtureRows<Row>(result: unknown): Row[] {
	const output = result as { success?: boolean; results?: unknown } | null;
	if (output?.success === false || !Array.isArray(output?.results))
		throw new Error("audience_fixture_read_incomplete");
	return output.results as Row[];
}

export function planFixtureAudienceRead(
	boundary: AudienceBoundary,
	audience: readonly CoordinatorAudienceEntry[],
): { statements: BatchStatements; decode(results: readonly unknown[]): AudienceSnapshot | null } {
	const plan = planCoordinatorAudienceSnapshot({
		...boundary,
		teamIds: audience.flatMap((entry) => (entry.kind === "team" ? [entry.teamId] : [])),
	});
	const values = [boundary.scopeId];
	const statements = [
		...plan.statements,
		{
			sql: `SELECT owner_id, device_group_id, pins FROM audience_fixture_groups WHERE scope_id = ?`,
			values,
			read: true,
		},
		{
			sql: `SELECT team_id, evidence FROM audience_fixture_recovery WHERE scope_id = ?`,
			values,
			read: true,
		},
	];
	return {
		statements,
		decode(results: readonly unknown[]) {
			if (results.length !== statements.length) return null;
			const groups = fixtureRows<{ owner_id: string; device_group_id: string; pins: string }>(
				results.at(-2),
			);
			const recovery = fixtureRows<{ team_id: string; evidence: string }>(results.at(-1));
			const deviceGroups: AudienceDeviceGroup[] = groups.map((row) => ({
				ownerIdentityId: row.owner_id,
				deviceGroupId: row.device_group_id,
				pins: JSON.parse(row.pins),
			}));
			const recoveryByTeam = new Map<string, AudienceRecovery>(
				recovery.map((row) => [row.team_id, JSON.parse(row.evidence)]),
			);
			return plan.decode(results.slice(0, -2), { deviceGroups, recoveryByTeam });
		},
	};
}

const UNAVAILABLE = { kind: "unavailable", memoryCounts: null } as const;

interface AudiencePlanInput extends AudienceBoundary {
	readonly desiredAudience: readonly CoordinatorAudienceEntry[];
	readonly expectedMembership?: MembershipSnapshot;
}

type AudiencePlanResult =
	| typeof UNAVAILABLE
	| {
			kind: "test_preview";
			plan: {
				boundary: AudienceBoundary;
				audience: readonly CoordinatorAudienceEntry[];
				current: MembershipSnapshot;
				proposedDeviceIds: readonly string[];
			};
			preview: ReturnType<typeof diffCoordinatorAccess>;
	  };

/** Test fixtures stand in for group and recovery authority. This plan cannot authorize a write. */
export async function previewCoordinatorAudienceForTests(
	backend: Pick<DeviceRemovalBackend, "batch">,
	input: AudiencePlanInput,
): Promise<AudiencePlanResult> {
	try {
		const { scopeId, groupId, coordinatorId, expectedMembership } = input;
		const boundary = { scopeId, groupId, coordinatorId };
		if (!Array.isArray(input.desiredAudience)) return UNAVAILABLE;
		const audience = input.desiredAudience.map((entry) => ({ ...entry }));
		if (expectedMembership !== undefined && !isValidMembershipSnapshot(expectedMembership))
			return UNAVAILABLE;
		const expected = expectedMembership && {
			scopeEpoch: expectedMembership.scopeEpoch,
			deviceIds: [...expectedMembership.deviceIds],
		};
		const read = planFixtureAudienceRead(boundary, audience);
		const results = await backend.batch([
			...read.statements,
			coordinatorAccessMembershipRead(groupId, scopeId),
		]);
		const snapshot = read.decode(results.slice(0, -1));
		if (!snapshot) return UNAVAILABLE;
		const current = await readCoordinatorAccessMembership(results[0], results.at(-1));
		if (expected && !matchesMembership(expected, current)) return UNAVAILABLE;
		const proposed = await expandCoordinatorAudience(snapshot, audience);
		if (proposed.kind !== "complete") return UNAVAILABLE;
		return {
			kind: "test_preview",
			plan: { boundary, audience, current, proposedDeviceIds: proposed.deviceIds },
			preview: diffCoordinatorAccess(current.deviceIds, proposed.deviceIds),
		};
	} catch {
		return UNAVAILABLE;
	}
}
