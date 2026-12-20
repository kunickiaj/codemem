import type { Database } from "./db.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { authorityId } from "./scope-membership-cache.js";

export interface TestProjectSpaceChange {
	revision: number;
	project_name: string;
	left_scope_id: string | null;
	entered_scope_id?: string | null;
}

/**
 * Confirms a group's Project records as a refresh from its coordinator would: each Project name
 * maps to its Space, and `changes` lists the Projects that left or entered a Space.
 */
export function confirmTestProjectSpaces(
	db: Database,
	options: {
		coordinatorUrl: string;
		groupId: string;
		records?: Record<string, string>;
		/** Each Project's approved remotes, none when left out. */
		approvedRemotes?: Record<string, string[]>;
		changes?: TestProjectSpaceChange[];
		/** Runs while the coordinator's reply is on its way, after the read started. */
		beforeReply?: () => void;
	},
) {
	const records = options.records ?? {};
	const changes = options.changes ?? [];
	const left = changes.flatMap((change) =>
		[change.left_scope_id, change.entered_scope_id].filter((scope): scope is string => !!scope),
	);
	return refreshProjectSpaceCache(
		db,
		{ coordinatorId: authorityId(options.coordinatorUrl), groupId: options.groupId },
		async ({ nonce }) => {
			options.beforeReply?.();
			return {
				version: 1,
				scope_ids: [...new Set([...Object.values(records), ...left])],
				records: Object.entries(records).map(([project_name, scope_id]) => ({
					project_name,
					scope_id,
					approved_remotes: options.approvedRemotes?.[project_name] ?? [],
					revision: 1,
				})),
				changes,
				complete: true,
				request_nonce: nonce,
			};
		},
	);
}
