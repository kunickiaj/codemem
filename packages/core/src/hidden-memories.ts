import type { Database } from "./db.js";
import {
	buildFilterClausesWithContext,
	type OwnershipFilterContext,
	withSetAsideCopies,
} from "./filters.js";
import { getEffectiveCachedScopeAuthorization } from "./scope-membership-cache-read.js";
import { readSpaceReadDenials } from "./space-read-denials.js";

/** Reason for a Space that no coordinator refused, but that this device has no proven access to. */
export const NO_ACCESS = "no_access";

export interface HiddenMemories {
	space_id: string;
	memories: number;
	/** `no_access`, or the reason of the coordinator's refusal. */
	reason: string;
}

export interface HiddenMemoryReport {
	/** Stored memories that this device may not read. */
	hidden: HiddenMemories[];
	/** Readable, although a refusal may be meant for them. Nothing shows which coordinator it is. */
	unclear: Array<{ space_id: string; memories: number }>;
}

interface HiddenMemorySource {
	readonly db: Database;
	readonly deviceId: string;
	ownershipFilterContext(): OwnershipFilterContext;
}

/**
 * Counts, per Space, the stored memories that reads leave out. It names no memory. Counts and reasons
 * come from one snapshot, so another process can't change access between them.
 */
export function hiddenMemoryReport(source: HiddenMemorySource): HiddenMemoryReport {
	return source.db.transaction(() => readReport(source))();
}

function readReport(source: HiddenMemorySource): HiddenMemoryReport {
	const context = source.ownershipFilterContext();
	const publicKey = context.expectedPublicKey ?? context.loadExpectedPublicKey?.();
	const classify = publicKey ? spaceClassifier(source, publicKey) : null;
	const { clauses, params } = buildFilterClausesWithContext(null, withSetAsideCopies(context));
	const spaces = source.db
		.prepare(`SELECT scope_id AS space_id, COUNT(*) AS stored,
				SUM(COALESCE((${clauses.join(" AND ")}), 0)) AS readable
			FROM memory_items WHERE active = 1 AND deleted_at IS NULL AND scope_id IS NOT NULL
			GROUP BY scope_id ORDER BY scope_id`)
		.all(...params) as Array<{ space_id: string; stored: number; readable: number }>;
	const report: HiddenMemoryReport = { hidden: [], unclear: [] };
	for (const { space_id, stored, readable } of spaces) {
		const { reason, unclear } = classify?.(space_id) ?? { reason: null, unclear: false };
		if (stored > readable)
			report.hidden.push({ space_id, memories: stored - readable, reason: reason ?? NO_ACCESS });
		if (unclear && readable > 0) report.unclear.push({ space_id, memories: readable });
	}
	return report;
}

/** Why this device can't read each Space, for a report that names Spaces and no memories. */
export function spaceClassifier(
	{ db, deviceId }: Pick<HiddenMemorySource, "db" | "deviceId">,
	publicKey: string,
) {
	const denials = readSpaceReadDenials(db, deviceId);
	return (spaceId: string) => {
		// Reads treat a blank Space ID as no Space, and no coordinator manages one.
		if (!spaceId.trim()) return { reason: null, unclear: false };
		const authorization = getEffectiveCachedScopeAuthorization(db, {
			deviceId,
			scopeId: spaceId,
			expectedPublicKey: publicKey,
		});
		// Without proven access the Space is hidden anyway, and its row may not name its coordinator.
		if (!authorization.authorized) return { reason: null, unclear: false };
		return {
			reason: denials.reasonFor(authorization),
			unclear: denials.isUnclear(authorization),
		};
	};
}
