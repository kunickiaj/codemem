import type { Database } from "better-sqlite3";
import { safeLabel } from "./legacy-team-setup-label-policy.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { resolveVisibleScopeIds, type ScopeVisibilityOptions } from "./scope-visibility.js";
import { placementId, readVerifiedSpacePlacement } from "./space-placement-source.test-support.js";

interface ProjectLabel {
	id: string;
	label: string;
}

interface SpaceProject extends ProjectLabel {
	memoryCount: number | null;
}

interface Space extends ProjectLabel {
	projects: readonly SpaceProject[];
}

interface SpacePlacementPanel {
	spaces: readonly Space[];
	localProjects: readonly SpaceProject[];
	reviewProjects: readonly ProjectLabel[];
}

interface SpaceRow {
	scope_id: string;
	label: string;
	coordinator_id: string | null;
	group_id: string | null;
}

function readSpaces(db: Database, visible: readonly string[]): SpaceRow[] {
	// ADR 0008 keeps the known coordinator Spaces, including the old default.
	// Like the legacy Space mover, exclude personal and managed Project IDs even
	// when their kind has been recorded with a different value.
	return db
		.prepare<[string, string, string], SpaceRow>(
			`SELECT scope_id, label, coordinator_id, group_id
			FROM replication_scopes
			WHERE scope_id IN (SELECT value FROM json_each(?))
			  AND authority_type = 'coordinator' AND status = 'active'
			  AND kind IN ('user', 'team', 'team_default', 'org', 'client')
			  AND scope_id NOT IN ('', ?, ?)
			  AND scope_id NOT LIKE 'personal:%' AND scope_id NOT LIKE 'managed-project:%'
			ORDER BY label COLLATE NOCASE, scope_id`,
		)
		.all(JSON.stringify(visible), LOCAL_DEFAULT_SCOPE_ID, LEGACY_SHARED_REVIEW_SCOPE_ID);
}

function readSharedTotals(db: Database, scopeIds: readonly string[]): ReadonlyMap<string, number> {
	const rows = db
		.prepare<[string], { scope_id: string; count: number }>(
			`SELECT scope_id, COUNT(*) AS count FROM memory_items
			WHERE scope_id IN (SELECT value FROM json_each(?))
			  AND active = 1 AND deleted_at IS NULL AND visibility = 'shared'
			GROUP BY scope_id`,
		)
		.all(JSON.stringify(scopeIds));
	return new Map(rows.map((row) => [placementId("space", row.scope_id), row.count]));
}

function displaySpaceLabel(row: SpaceRow): string {
	const forbidden = [row.scope_id, row.coordinator_id, row.group_id]
		.map((id) => id?.trim().normalize("NFKC").toLowerCase())
		.filter((id): id is string => Boolean(id));
	return safeLabel(row.label, "Unnamed Space", new Set(forbidden));
}

type Evidence = ReturnType<typeof readVerifiedSpacePlacement>;

function coveredCounts(evidence: Evidence): ReadonlyMap<string, number> {
	const known = new Map<string, number>();
	for (const { placements } of evidence) {
		for (const { spaceId, memoryCount } of placements) {
			known.set(spaceId, (known.get(spaceId) ?? 0) + memoryCount);
		}
	}
	return known;
}

function panelFromEvidence(
	spaces: readonly SpaceRow[],
	evidence: Evidence,
	sharedTotals: ReadonlyMap<string, number>,
): SpacePlacementPanel {
	const known = coveredCounts(evidence);
	const reviewProjects: ProjectLabel[] = [];
	const projectsBySpace = new Map<string, SpaceProject[]>();
	for (const { projectId: id, placements } of evidence) {
		const label =
			placements.flatMap(({ observedLabels }) => observedLabels).sort()[0] ?? "Unnamed Project";
		if (placements.length > 1) reviewProjects.push({ id, label });
		for (const { spaceId, memoryCount } of placements) {
			const projects = projectsBySpace.get(spaceId) ?? [];
			// Rows without usable evidence might belong to any Project in this Space.
			projects.push({
				id,
				label,
				memoryCount: known.get(spaceId) === sharedTotals.get(spaceId) ? memoryCount : null,
			});
			projectsBySpace.set(spaceId, projects);
		}
	}
	return {
		spaces: spaces.map((row) => {
			const id = placementId("space", row.scope_id);
			return { id, label: displaySpaceLabel(row), projects: projectsBySpace.get(id) ?? [] };
		}),
		localProjects: [],
		reviewProjects,
	};
}

/**
 * Test-only panel projection. The key or loader must come from the runtime's
 * signing identity. Visibility and evidence come from the same read snapshot.
 */
export function readSpacePlacementPanel(
	db: Database,
	runtime: { deviceId: string } & ScopeVisibilityOptions,
): SpacePlacementPanel {
	return db
		.transaction(() => {
			const visible = resolveVisibleScopeIds(db, runtime.deviceId, runtime);
			const spaces = readSpaces(db, visible);
			const scopeIds = spaces.map(({ scope_id }) => scope_id);
			const evidence = readVerifiedSpacePlacement(db, new Set(scopeIds));
			return panelFromEvidence(spaces, evidence, readSharedTotals(db, scopeIds));
		})
		.deferred();
}
