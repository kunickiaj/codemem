const common = new Set(
	"the and for from with that this was are has have now when but not its into".split(" "),
);

export function terms(row: { title: string; body_text: string }) {
	const words = `${row.title} ${row.body_text}`.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	return new Set(words.filter((word) => word.length >= 3 && !common.has(word)));
}

export function similarity(left: Set<string>, right: Set<string>) {
	let overlap = 0;
	for (const term of left) if (right.has(term)) overlap++;
	if (overlap < 3) return 0;
	return overlap / Math.sqrt(left.size * right.size);
}

export function timestamp(value: string) {
	// Local timestamps would give different cutoffs on different machines.
	return /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : Number.NaN;
}
