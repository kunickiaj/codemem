/**
 * What a first-time person's completion writes for the Team: the new roster and the reviewed Space
 * memberships. Staging builds the same statements to refuse a plan that D1 couldn't write.
 */
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { editor } from "./coordinator-space-audience-commit.js";
import { canBind } from "./coordinator-space-audience-read.js";
import { membershipStatements } from "./coordinator-space-membership-write.js";
import { type RosterWrite, rosterStatements } from "./coordinator-team-roster-commit.js";
import type { TeamRosterPlan } from "./coordinator-team-roster-plan.js";

/** Exactly what the plan lists, under the admin device that approved it. */
export function teamWrites(
	plan: TeamRosterPlan,
	commit: Omit<RosterWrite, "plan">,
): AuthLinkStatement[] {
	const write = { ...commit, plan: { ...plan, revision: plan.revision + 1 } };
	return [
		...rosterStatements(write),
		...membershipStatements({ ...write, actor: editor(write), spaces: plan.spaces }),
	];
}

/**
 * D1's limits for one statement, and half of the 32 MiB that one request to a database may hold,
 * which leaves room for the parts of a completion that don't depend on the Team.
 */
export const WRITE_LIMITS = {
	statementBytes: 100_000,
	values: 100,
	batchBytes: 16 * 1024 * 1024,
} as const;

const bytes = (value: unknown) => new TextEncoder().encode(String(value)).length;

/** Whether D1 takes these statements as one batch. */
export function fitsOneWrite(statements: readonly AuthLinkStatement[]): boolean {
	let total = 0;
	for (const { sql, values } of statements) {
		const text = bytes(sql);
		if (text > WRITE_LIMITS.statementBytes || values.length > WRITE_LIMITS.values) return false;
		if (!canBind(values)) return false;
		total += values.reduce<number>((sum, value) => sum + bytes(value), text);
	}
	return total <= WRITE_LIMITS.batchBytes;
}
