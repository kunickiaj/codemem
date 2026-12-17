// Negative evidence only. An unrecognized phrase says nothing about standing intent.
export function hasOneOffLimit(field: string) {
	const text = field.toLowerCase().replaceAll("’", "'").replace(/\s+/gu, " ");
	return (
		/\b(?:this once|just this time|this time only|for (?:today|tonight) only)\b/u.test(text) ||
		/\bfor (?:today's|tonight's) (?:[a-z-]+ ){1,4}(?:alone|only)\b/u.test(text) ||
		/\bfor (?:this|the next) (?:run|session|task|request|rehearsal|attempt|demo|turn) (?:alone|only)\b/u.test(
			text,
		)
	);
}
