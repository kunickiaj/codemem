import type { Database } from "./db.js";
import type { CheckedReadContext } from "./filters.js";
import { repositoryIdentitySql } from "./project.js";
import {
	normalizeRepositoryWorkspaceIdentity,
	repositoryIdentityForWorkspace,
} from "./repository-mapping-aliases.js";
import { canonicalWorkspaceIdentity } from "./scope-resolution.js";
import { shownSessionSql } from "./session-reads.js";
import {
	readShownRepositoryIdentities,
	type SavedProjectNames,
	savedProjectNames,
} from "./shown-repository-identities.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";

export interface ShownProjectFact {
	canonicalProjectIdentity: string;
	displayName: string;
	existingMemoryCount: number;
}

interface SessionRow {
	cwd: string | null;
	project: string | null;
	git_remote: string | null;
	git_branch: string | null;
	repository_identity: string | null;
	workspace_id: string | null;
	memory_count: number;
	shown: number;
}

/**
 * Names and counts of Projects for the previews of sharing changes and invitations, by the identity
 * that the lists show. Sessions with an unreadable memory name and count nothing.
 */
export class ShownProjectFacts {
	readonly byIdentity = new Map<string, ShownProjectFact>();
	/** Projects and folders of withheld sessions. */
	readonly #withheld = new Set<string>();

	constructor(readonly names: SavedProjectNames) {}

	addSession(identity: { value: string; displayProject: string | null }, memories: number): void {
		const current = this.byIdentity.get(identity.value);
		this.byIdentity.set(identity.value, {
			canonicalProjectIdentity: identity.value,
			displayName: current?.displayName ?? identity.displayProject ?? identity.value,
			existingMemoryCount: (current?.existingMemoryCount ?? 0) + memories,
		});
	}

	withhold(projectIdentity: string, cwd: string | null): void {
		this.#withheld.add(projectIdentity);
		const folder = normalizeRepositoryWorkspaceIdentity(cwd);
		if (folder) this.#withheld.add(folder);
	}

	/** Whether what was saved for this Project or folder can come from a withheld session. */
	isWithheld(saved: string): boolean {
		const folder = normalizeRepositoryWorkspaceIdentity(saved) ?? saved;
		return this.#withheld.has(this.names.policyIdentity(saved)) || this.#withheld.has(folder);
	}

	/** Whether the lists have this Project or folder. */
	isShown(asked: string): boolean {
		return this.byIdentity.has(this.names.shownIdentity(asked));
	}

	/** Adds a Project that is only known from a saved row, unless a withheld session tells it. */
	addSaved(saved: unknown, displayName: unknown): void {
		if (typeof saved !== "string" || !saved || saved.startsWith("unmapped:")) return;
		if (this.isWithheld(saved)) return;
		const name = typeof displayName === "string" ? displayName.trim() : "";
		for (const identity of this.names.shownAs(saved)) {
			if (this.byIdentity.has(identity)) continue;
			this.byIdentity.set(identity, {
				canonicalProjectIdentity: identity,
				displayName: name || identity,
				existingMemoryCount: 0,
			});
		}
	}
}

/** Without a context, every session is shown. */
export function readShownProjectFacts(
	db: Database,
	readContext?: CheckedReadContext,
): ShownProjectFacts {
	const identities = readShownRepositoryIdentities(db, readContext);
	const facts = new ShownProjectFacts(savedProjectNames(identities));
	const shown = shownSessionSql(readContext);
	const rows = db
		.prepare(
			`SELECT s.id, s.cwd, s.project, s.git_remote, s.git_branch,
				${repositoryIdentitySql("s.metadata_json")} AS repository_identity,
				(SELECT mi.workspace_id FROM memory_items mi
				 WHERE mi.session_id = s.id AND mi.workspace_id IS NOT NULL AND TRIM(mi.workspace_id) <> ''
				 ORDER BY mi.id DESC LIMIT 1) AS workspace_id,
				COUNT(mi_count.id) AS memory_count,
				(${shown.sql}) AS shown
			 FROM sessions s
			 LEFT JOIN memory_items mi_count ON mi_count.session_id = s.id
				AND mi_count.active = 1 AND mi_count.deleted_at IS NULL
			 WHERE (COALESCE(TRIM(s.git_remote), TRIM(s.cwd), TRIM(s.project), '') <> '' OR mi_count.id IS NOT NULL)
			   AND (s.cwd IS NULL OR substr(s.cwd, 1, length(?)) <> ?)
			 GROUP BY s.id ORDER BY s.id`,
		)
		.all(...shown.params, SYNC_BOOTSTRAP_CWD_PREFIX, SYNC_BOOTSTRAP_CWD_PREFIX) as SessionRow[];
	for (const row of rows) {
		const isShown = row.shown === 1;
		const identity = canonicalWorkspaceIdentity({
			cwd: row.cwd,
			project: row.project,
			gitRemote: row.git_remote,
			gitBranch: row.git_branch,
			repositoryIdentity: repositoryIdentityForWorkspace(
				isShown ? identities.shown : identities.all,
				{
					cwd: row.cwd,
					gitRemote: row.git_remote,
					repositoryIdentity: row.repository_identity,
				},
			),
			workspaceId: row.workspace_id,
		});
		if (identity.value.startsWith("unmapped:")) continue;
		if (isShown) facts.addSession(identity, Number(row.memory_count ?? 0));
		else facts.withhold(identity.value, row.cwd);
	}
	return facts;
}
