import { type LearningDetail, SCOPE_LABELS, type Scope } from "../lib/api/learning";

/** Mirror the server's strict intersection rule for immediate form feedback. */
export function checkScopeRestriction(detail: LearningDetail, requested: Scope): string {
	const conditions = [...detail.claims.map(({ scope }) => scope), detail.state.scope];
	let added = false;
	for (const key of Object.keys(SCOPE_LABELS) as (keyof Scope)[]) {
		const current = new Set(
			conditions.map((scope) => scope?.[key]).filter((value) => value != null),
		);
		const value = requested[key];
		if (current.size > 1 || (value != null && current.size && !current.has(value)))
			return `${SCOPE_LABELS[key]} conflicts with the lesson’s current scope.`;
		if (value != null && /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value))
			return `Enter a valid ${SCOPE_LABELS[key].toLowerCase()}.`;
		if (value != null && !current.size) added = true;
	}
	const has = (key: keyof Scope) => requested[key] || conditions.some((scope) => scope?.[key]);
	if (has("toolVersion") && !has("tool")) return "Specify a tool before restricting its version.";
	return added ? "" : "Add at least one condition that narrows the lesson’s scope.";
}
