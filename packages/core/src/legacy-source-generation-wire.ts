import type { LegacySourceAdmission } from "./legacy-source-cutoff.js";

export const LEGACY_SOURCE_GENERATION_PARAM = "legacy_source_generation";
const SCOPE_FIELD = "scope_id";
const INVALID_GENERATION = "legacy_source_generation_invalid";

function isGeneration(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
	);
}

/** The wire query uses decimal text. JSON requests and responses use numbers. */
export function parseLegacySourceGeneration(value: unknown): number | null {
	if (typeof value === "string" && /^(0|[1-9][0-9]*)$/u.test(value)) value = Number(value);
	return isGeneration(value) ? value : null;
}

function isLegacyScope(scopeId: string | null): scopeId is string {
	return (
		typeof scopeId === "string" &&
		scopeId.length > 0 &&
		scopeId === scopeId.trim() &&
		!scopeId.includes("\0") &&
		scopeId !== "local-default"
	);
}

function checkedAdmission(
	expectedScopeId: string | null,
	wireScopeId: unknown,
	generation: unknown,
): LegacySourceAdmission {
	if (
		!isLegacyScope(expectedScopeId) ||
		wireScopeId !== expectedScopeId ||
		!isGeneration(generation)
	)
		throw new Error(INVALID_GENERATION);
	return { sourceScopeId: expectedScopeId, generation };
}

function singleScope(query: URLSearchParams): string | null {
	const scopes = query.getAll(SCOPE_FIELD);
	return scopes.length === 1 ? (scopes[0] ?? null) : null;
}

/** Add before signing the complete scoped query. A v1 query needs no generation field. */
export function setLegacySourceGenerationQuery(
	query: URLSearchParams,
	admission?: LegacySourceAdmission,
): void {
	if (!admission) return;
	const { generation } = checkedAdmission(
		admission.sourceScopeId,
		singleScope(query),
		admission.generation,
	);
	query.set(LEGACY_SOURCE_GENERATION_PARAM, String(generation));
}

/** The expected scope comes from the caller's authenticated scope check. */
export function readLegacySourceQueryAdmission(
	expectedScopeId: string | null,
	query: URLSearchParams,
): LegacySourceAdmission | undefined {
	const values = query.getAll(LEGACY_SOURCE_GENERATION_PARAM);
	if (!values.length) return;
	if (values.length !== 1) throw new Error(INVALID_GENERATION);
	return checkedAdmission(
		expectedScopeId,
		singleScope(query),
		parseLegacySourceGeneration(values[0]),
	);
}

/** Merge into a scoped JSON body before signing, or into its response body after admission. */
export function legacySourceGenerationFields(
	scopeId: string | null,
	admission?: LegacySourceAdmission,
): { [LEGACY_SOURCE_GENERATION_PARAM]?: number } {
	if (!admission) return {};
	const { generation } = checkedAdmission(scopeId, admission.sourceScopeId, admission.generation);
	return { [LEGACY_SOURCE_GENERATION_PARAM]: generation };
}

/** Decode only the already-authenticated JSON body. Absence differs from a malformed value. */
export function readLegacySourceBodyAdmission(
	expectedScopeId: string | null,
	body: Readonly<Record<string, unknown>>,
): LegacySourceAdmission | undefined {
	if (!Object.hasOwn(body, LEGACY_SOURCE_GENERATION_PARAM)) return;
	return checkedAdmission(expectedScopeId, body[SCOPE_FIELD], body[LEGACY_SOURCE_GENERATION_PARAM]);
}

/** Match the scoped generation in an authenticated response before acting on it. */
export function legacySourceResponseMatches(
	admission: LegacySourceAdmission | undefined,
	payload: unknown,
): boolean {
	if (!admission) return true;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
	const response = payload as Record<string, unknown>;
	const generation = response[LEGACY_SOURCE_GENERATION_PARAM];
	return (
		isLegacyScope(admission.sourceScopeId) &&
		isGeneration(admission.generation) &&
		response[SCOPE_FIELD] === admission.sourceScopeId &&
		isGeneration(generation) &&
		generation === admission.generation
	);
}
