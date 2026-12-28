/* A reviewed Project record write trusts a Space's access revision to stand for its access entries.
 * So every statement that writes entries has to move the revision, or create the Space's first one,
 * in the same batch. This reads the source: a declaration that builds such a statement also has to
 * build the revision's. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SOURCES = ["./", "../../cloudflare-coordinator-worker/src/"].map((path) =>
	fileURLToPath(new URL(path, import.meta.url)),
);

const WRITES_ENTRIES =
	/\b(INSERT(\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(\s+OR\s+\w+)?|DELETE\s+FROM)\s+(main\.)?coordinator_space_audience_entries\b/iu;
const MOVES_REVISION =
	/\b(UPDATE\s+(main\.)?coordinator_managed_scopes(\s+AS\s+\w+)?\s+SET\s+revision|INSERT\s+INTO\s+(main\.)?coordinator_managed_scopes)\b/iu;

/** The text of each top-level declaration. */
const declarations = (source: string) =>
	source.split(/^(?=(?:export )?(?:async )?(?:function|const|class)\b)/mu);

const isSource = (name: string) =>
	name.endsWith(".ts") && !/\.test\.|test-fixture|test-harness/u.test(name);

const writers = SOURCES.flatMap((directory) =>
	readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter(isSource)
		.flatMap((name) =>
			declarations(readFileSync(join(directory, name), "utf8"))
				.filter((text) => WRITES_ENTRIES.test(text))
				.map((text) => ({ name, text })),
		),
);

describe("statements that write a Space's access entries", () => {
	it("are found", () => {
		expect(writers.map(({ name }) => name)).toContain("coordinator-space-audience-commit.ts");
	});

	it("are declared with a statement that moves the access revision", () => {
		const without = writers.filter(({ text }) => !MOVES_REVISION.test(text));
		expect(without.map(({ name }) => name)).toEqual([]);
	});
});
