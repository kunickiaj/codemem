import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { safeLabel } from "./legacy-team-setup-label-policy.js";
import { repositoryIdentitySql } from "./project.js";
import { cleanProjectIdentity } from "./project-identity.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { canonicalWorkspaceIdentity } from "./workspace-identity.js";

interface PlacementRow {
	scope_id: string;
	name: string | null;
	repository_identity: string | null;
	git_remote: string | null;
}

interface PlacementEvidence {
	readonly spaceId: string;
	readonly memoryCount: number;
	readonly observedLabels: readonly string[];
}

interface ProjectEvidence {
	readonly projectId: string;
	readonly placements: readonly PlacementEvidence[];
}

interface PlacementCount {
	count: number;
	labels: Set<string>;
}

function readPlacementRows(db: Database, scopeIds: readonly string[]): PlacementRow[] {
	return db
		.prepare<[string, number, string], PlacementRow>(
			`WITH eligible AS MATERIALIZED (
				SELECT m.scope_id, m.session_id, m.project
				FROM memory_items m
				WHERE m.scope_id IN (SELECT value FROM json_each(?))
				  AND m.active = 1 AND m.deleted_at IS NULL AND m.visibility = 'shared'
			)
			SELECT e.scope_id, COALESCE(e.project, s.project) AS name,
			       ${repositoryIdentitySql("s.metadata_json")} AS repository_identity, s.git_remote
			FROM eligible e JOIN sessions s ON s.id = e.session_id
			WHERE COALESCE(s.user, '') <> 'sync'
			  AND COALESCE(s.tool_version, '') <> 'sync_replication'
			  AND substr(COALESCE(s.cwd, ''), 1, ?) <> ?`,
		)
		.all(JSON.stringify(scopeIds), SYNC_BOOTSTRAP_CWD_PREFIX.length, SYNC_BOOTSTRAP_CWD_PREFIX);
}

export function placementId(kind: "space" | "project", value: string): string {
	return createHash("sha256").update(`${kind}\0${value}`).digest("hex");
}

function groupPlacementEvidence(
	rows: readonly PlacementRow[],
	forbiddenIds: ReadonlySet<string>,
): ProjectEvidence[] {
	const projects = new Map<string, Map<string, PlacementCount>>();
	for (const row of rows) {
		const name = cleanProjectIdentity(row.name);
		if (!name) continue;
		const identity = canonicalWorkspaceIdentity({
			repositoryIdentity: row.repository_identity,
			gitRemote: row.git_remote,
		});
		if (identity.source === "unmapped") continue;

		const spaces = projects.get(identity.value) ?? new Map<string, PlacementCount>();
		const evidence = spaces.get(row.scope_id) ?? { count: 0, labels: new Set<string>() };
		const safeName = safeLabel(name, "", forbiddenIds);
		const label = safeLabel(
			safeName,
			"",
			new Set([row.scope_id.toLowerCase(), identity.value.toLowerCase()]),
		);
		if (label) evidence.labels.add(label);
		evidence.count += 1;
		spaces.set(row.scope_id, evidence);
		projects.set(identity.value, spaces);
	}
	return [...projects].map(([identity, spaces]) => ({
		projectId: placementId("project", identity),
		placements: [...spaces].map(([scopeId, { count, labels }]) => ({
			spaceId: placementId("space", scopeId),
			memoryCount: count,
			observedLabels: [...labels].sort(),
		})),
	}));
}

/**
 * Internal source. The caller must supply actual Space IDs already verified
 * for the runtime key. No global alias evidence, name matching, or local-only
 * inference can expand the result. Counts cover only rows with usable evidence.
 */
export function readVerifiedSpacePlacement(
	db: Database,
	verifiedSpaceScopeIds: ReadonlySet<string>,
	forbiddenIds: ReadonlySet<string> = new Set(),
): readonly ProjectEvidence[] {
	const scopeIds = [...verifiedSpaceScopeIds].filter(
		(id) => id.trim() && id !== LOCAL_DEFAULT_SCOPE_ID && id !== LEGACY_SHARED_REVIEW_SCOPE_ID,
	);
	if (!scopeIds.length) return [];
	return groupPlacementEvidence(readPlacementRows(db, scopeIds), forbiddenIds);
}
