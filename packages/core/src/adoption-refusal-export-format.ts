import type { ExportedRefusal, ExportedTeam, RefusalExport } from "./adoption-refusal-export.js";
import { hasOnly, isFields } from "./coordinator-access-edit-route.js";
import { isStorableId } from "./coordinator-space-audience-read.js";
import type { ScopeRefusalReason } from "./scope-refusal.js";

export const REFUSAL_EXPORT_VERSION = 1;

const REASONS: Record<ScopeRefusalReason, true> = {
	ending_unfinished: true,
	team_held: true,
	team_in_conflict: true,
	left_out_by_recovery: true,
	left_out_by_setup: true,
	excluded: true,
	not_reviewed: true,
	person_removed: true,
	no_other_access: true,
};

type Check<T> = (value: unknown) => value is T;

const listOf =
	<T>(item: Check<T>): Check<readonly T[]> =>
	(value): value is readonly T[] =>
		Array.isArray(value) && value.every(item);

const oneOf =
	<T extends string>(...allowed: readonly T[]): Check<T> =>
	(value): value is T =>
		allowed.some((candidate) => candidate === value);

/** An object with exactly these fields. */
const record =
	<T>(fields: { readonly [Name in keyof T]-?: Check<T[Name]> }): Check<T> =>
	(value): value is T =>
		isFields(value) &&
		hasOnly(value, Object.keys(fields)) &&
		Object.entries<Check<unknown>>(fields).every(([name, check]) => check(value[name]));

const isId = (value: unknown): value is string => isStorableId(value);
const isTeamId = (value: unknown): value is string | null => value === null || isId(value);
const isFingerprint = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const isTime = (value: unknown): value is string =>
	typeof value === "string" && Number.isFinite(Date.parse(value));
const isVersion = (value: unknown): value is typeof REFUSAL_EXPORT_VERSION =>
	value === REFUSAL_EXPORT_VERSION;

const isRefusal = record<ExportedRefusal>({
	deviceId: isId,
	reason: oneOf(...(Object.keys(REASONS) as ScopeRefusalReason[])),
	teamId: isTeamId,
});

const isTeam = record<ExportedTeam>({
	teamId: isId,
	state: oneOf("active", "held", "quarantined", "inactive"),
	group: oneOf("this_group", "none", "conflict"),
	deviceMode: isId,
	memberIdentityIds: listOf(isId),
	removedIdentityIds: listOf(isId),
	choices: listOf(
		record<ExportedTeam["choices"][number]>({
			deviceId: isId,
			decision: oneOf("included", "excluded"),
		}),
	),
	permanentRefusals: listOf(
		record<ExportedTeam["permanentRefusals"][number]>({
			deviceId: isId,
			keyFingerprint: isFingerprint,
			reason: oneOf("left_out_by_recovery", "left_out_by_setup"),
		}),
	),
});

/**
 * Whether a value from a file or a request is an export that this version understands. It checks
 * the form only. Nothing proves which device wrote it.
 */
export const isRefusalExport: Check<RefusalExport> = record<RefusalExport>({
	version: isVersion,
	coordinatorId: isId,
	groupId: isId,
	deviceId: isId,
	exportedAt: isTime,
	spaces: listOf(
		record<RefusalExport["spaces"][number]>({ scopeId: isId, refusals: listOf(isRefusal) }),
	),
	teams: listOf(isTeam),
});
