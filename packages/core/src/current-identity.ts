import type { Database } from "./db.js";

/** A merged Identity counts as the one it was merged into, because its devices moved there with it. */
export function currentIdentity(db: Database, identity: string): string {
	const target = db
		.prepare("SELECT merged_into_actor_id FROM actors WHERE actor_id = ? AND status = 'merged'")
		.pluck();
	const seen = new Set([identity]);
	for (let next = target.get(identity); typeof next === "string"; next = target.get(next)) {
		if (seen.has(next)) break;
		seen.add(next);
	}
	return [...seen].at(-1) ?? identity;
}
