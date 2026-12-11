import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const migrations = join(import.meta.dirname, "../../cloudflare-coordinator-worker/migrations");
const names = readdirSync(migrations)
	.filter((name) => name.endsWith(".sql"))
	.sort();
const number = (name: string) => Number(name.slice(0, 4));

/**
 * Two migrations took 0014 before this check existed. Neither depends on the other, and
 * D1 records a migration by its file name, so renaming one would run it a second time on
 * a deployed coordinator. They stay as they are and no other number may repeat.
 */
const SHARED_NUMBER = [
	"0014_add_legacy_team_completions.sql",
	"0014_add_request_nonces_created_at_index.sql",
];

describe("D1 coordinator migration file names", () => {
	it("start with a four-digit number and an underscore", () => {
		expect(names.filter((name) => !/^\d{4}_[a-z0-9_]+\.sql$/.test(name))).toEqual([]);
	});

	// Wrangler orders migrations by number and then by name. The test pool orders by
	// number alone, so two files with one number can run in a different order there.
	it("use each number once, apart from the two files that already share 0014", () => {
		const repeated = names.filter(
			(name, index) => index > 0 && number(name) === number(names[index - 1] as string),
		);

		expect(names.filter((name) => number(name) === 14)).toEqual(SHARED_NUMBER);
		expect(repeated).toEqual([SHARED_NUMBER[1]]);
	});

	it("count up from 1 without a gap, so a new migration takes the next number", () => {
		const numbers = [...new Set(names.map(number))];

		expect(numbers).toEqual(numbers.map((_, index) => index + 1));
	});
});
