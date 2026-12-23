import * as p from "@clack/prompts";
import { connectReadOnly, type Database, resolveDbPath } from "@codemem/core";
import { type DbOpts, resolveDbOpt } from "./shared-options.js";

export const PROJECT_APPLY_HELP = "apply the change (refused if any stored name would change)";

/**
 * Why a stored Project name can't change (ADR 0011). Peer filters and Project records choose
 * recipients by name, and a session's name also files its later captures. No store records who was
 * approved to receive a memory, so nothing here can prove that another name keeps the same
 * recipients. A missing peer or coordinator proves nothing either, because a restore or an older
 * version can lose its trace. Names that already disagree are the evidence for resolving them.
 */
export interface ProjectChangeRefusal {
	error: "project_change_unavailable";
	message: string;
}

/** The answer to a request that would change stored names, or null when it changes none. */
export function projectChangeRefusal(
	selection: string,
	changesNames: boolean,
): ProjectChangeRefusal | null {
	if (!changesNames) return null;
	return {
		error: "project_change_unavailable",
		// It never says which row stood in the way, so it can't reveal a hidden one.
		message: `Can't ${selection}: codemem can't confirm that the same devices would keep receiving these memories. No memories changed.`,
	};
}

/** Reads on a read-only connection, because opening a store for writing can move or repair it. */
export function readProjectStore<T>(opts: DbOpts, read: (db: Database) => T): T {
	const db = connectReadOnly(resolveDbPath(resolveDbOpt(opts)), { findLegacyStore: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

/** Ends a preview, or a request with nothing to change, without suggesting that --apply would work. */
export function finishProjectPreview(refusal: ProjectChangeRefusal | null): void {
	if (refusal) p.log.warn(refusal.message);
	p.outro(
		refusal
			? "Preview only. --apply refuses this change."
			: "This request changes no stored names.",
	);
}
