import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ChangedPath,
	compareBiomePolicy,
	compareBiomeReports,
	compareBiomeToolPolicy,
	compareChangedDiagnostics,
	parsePinnedBiomeReport,
	SUPPORTED_BIOME_VERSION,
} from "./biome-ratchet.js";
import {
	formatGithubAnnotations,
	formatHumanResult,
	parseArguments,
	parseNameStatus,
	resolveAutomaticBaseReference,
	resolveRootBiomeEntrypoint,
	runRatchet,
} from "./biome-ratchet-cli.js";
import { compareDiagnostics, type LintDiagnostic } from "./lint-diagnostics.js";

const temporaryDirectories: string[] = [];

function isolateFixtureGitConfig(): void {
	// Temporary repos must not inherit personal signing, hooks, or init templates.
	vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
	vi.stubEnv("GIT_CONFIG_SYSTEM", devNull);
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function diagnostic(
	pathValue: string,
	line: number,
	measuredValue: number,
	sourceText: string,
): LintDiagnostic {
	return {
		category: "lint/complexity/noExcessiveCognitiveComplexity",
		description: `Excessive complexity of ${measuredValue}`,
		path: pathValue,
		line,
		measuredValue,
		sourceText,
	};
}

function config(options: { include?: string[]; level?: string; maxLines?: number } = {}): string {
	return JSON.stringify({
		files: { includes: options.include ?? ["src/**/*.ts"] },
		linter: {
			rules: {
				complexity: {
					noExcessiveLinesPerFunction: {
						level: options.level ?? "warn",
						options: { maxLines: options.maxLines ?? 5 },
					},
				},
			},
		},
	});
}

describe("Biome diagnostic comparison", () => {
	it("does not let improvement in one same-rule function hide worsening in another", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "first"), scopeIdentity: ":function:first" },
			{ ...diagnostic("src/a.ts", 100, 20, "second"), scopeIdentity: ":function:second" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 100, 20, "first changed"), scopeIdentity: ":function:first" },
			{ ...diagnostic("src/a.ts", 10, 29, "second changed"), scopeIdentity: ":function:second" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([after[1]]);
	});

	it("handles unchanged debt after line shifts and reports additions", () => {
		const unchanged = diagnostic("src/a.ts", 20, 18, "same function");
		const shifted = diagnostic("src/a.ts", 200, 18, "same function");
		const added = diagnostic("src/new.ts", 1, 16, "new function");

		expect(
			compareChangedDiagnostics(
				[unchanged],
				[shifted, added],
				[
					{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
					{ status: "added", afterPath: "src/new.ts" },
				],
			),
		).toEqual([added]);
	});

	it("preserves an unambiguous measured diagnostic when its scope is renamed", () => {
		const before = {
			...diagnostic("src/a.ts", 10, 18, "function beforeName"),
			scopeIdentity: ":function:beforeName",
		};
		const after = {
			...diagnostic("src/a.ts", 10, 18, "function afterName"),
			scopeIdentity: ":function:afterName",
		};

		expect(
			compareChangedDiagnostics(
				[before],
				[after],
				[{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" }],
			),
		).toEqual([]);
	});
});

describe("Biome diagnostic scope comparison", () => {
	it("does not cross-pair a deleted measured scope with a remaining regression", () => {
		const deleted = {
			...diagnostic("src/a.ts", 10, 30, "deleted function"),
			scopeIdentity: ":function:deleted",
		};
		const previous = {
			...diagnostic("src/a.ts", 30, 10, "remaining function"),
			scopeIdentity: ":function:remaining",
		};
		const regression = {
			...diagnostic("src/a.ts", 30, 20, "remaining function changed"),
			scopeIdentity: ":function:remaining",
		};

		expect(
			compareChangedDiagnostics(
				[deleted, previous],
				[regression],
				[{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" }],
			),
		).toEqual([regression]);
	});

	it("does not assign a preceding class to a later top-level diagnostic", () => {
		const report = JSON.stringify({
			summary: { errors: 0, warnings: 1, infos: 0, diagnosticsNotPrinted: 0 },
			diagnostics: [
				{
					category: "lint/style/useConst",
					description: "Use const instead",
					location: {
						path: "src/a.ts",
						start: { line: 4, column: 1 },
						end: { line: 4, column: 15 },
					},
				},
			],
		});
		const source = (className: string) => `class ${className} {\n\tmethod() {}\n}\nlet value = 1;`;
		const before = parsePinnedBiomeReport(report, () => source("Before"));
		const after = parsePinnedBiomeReport(report, () => source("After"));

		expect(before[0]?.scopeIdentity).toBe(":binding:value");
		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("maps renames and ignores diagnostics removed with deleted files", () => {
		const before = [
			diagnostic("src/old.ts", 4, 16, "same"),
			diagnostic("src/gone.ts", 1, 20, "gone"),
		];
		const renamed = diagnostic("src/new.ts", 40, 16, "same");

		expect(
			compareChangedDiagnostics(
				before,
				[renamed],
				[
					{ status: "renamed", beforePath: "src/old.ts", afterPath: "src/new.ts" },
					{ status: "deleted", beforePath: "src/gone.ts" },
				],
			),
		).toEqual([]);
	});
});

describe("Biome diagnostic ambiguity handling", () => {
	it("accepts complete removal of repeated measured diagnostics", () => {
		const before = [
			diagnostic("src/a.ts", 10, 30, "first legacy function"),
			diagnostic("src/a.ts", 30, 20, "second legacy function"),
		];

		expect(
			compareChangedDiagnostics(
				before,
				[],
				[{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" }],
			),
		).toEqual([]);
	});

	it("fails closed when repeated measured scopes cannot be paired", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 20, "same body"), scopeIdentity: ":binding:handler" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 31, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 20, "same body"), scopeIdentity: ":binding:handler" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("allows repeated measured scopes when their sorted values do not increase", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 20, "same body"), scopeIdentity: ":binding:handler" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 20, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 40, 29, "same body"), scopeIdentity: ":binding:handler" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("allows a unique deletion beside unchanged repeated scopes", () => {
		const repeatedBefore = [
			{ ...diagnostic("src/a.ts", 10, 30, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 20, "same body"), scopeIdentity: ":binding:handler" },
		];
		const repeatedAfter = [
			{ ...diagnostic("src/a.ts", 20, 20, "same body"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 40, 30, "same body"), scopeIdentity: ":binding:handler" },
		];
		const deleted = {
			...diagnostic("src/a.ts", 50, 40, "deleted function"),
			scopeIdentity: ":function:deleted",
		};

		expect(
			compareChangedDiagnostics([...repeatedBefore, deleted], repeatedAfter, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("retains uniquely paired regressions beside safe ambiguous diagnostics", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "duplicate"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 10, "duplicate"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 50, 20, "unique"), scopeIdentity: ":function:unique" },
		];
		const regression = {
			...diagnostic("src/a.ts", 50, 90, "unique changed"),
			scopeIdentity: ":function:unique",
		};
		const after = [
			{ ...diagnostic("src/a.ts", 10, 10, "duplicate"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 10, "duplicate"), scopeIdentity: ":binding:handler" },
			regression,
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([regression]);
	});

	it("fails closed when ambiguous measured diagnostic counts shrink", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "duplicate"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 10, "duplicate"), scopeIdentity: ":binding:handler" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 20, "duplicate"), scopeIdentity: ":binding:handler" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("fails closed when a source joins a repeated scope as another member is deleted", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "stable repeated"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 30, 30, "deleted repeated"), scopeIdentity: ":binding:item" },
			diagnostic("src/a.ts", 50, 10, "joined source"),
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 100, "stable repeated"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 50, 20, "joined source"), scopeIdentity: ":binding:item" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([after[1]]);
	});

	it("fails closed when a duplicate source joins a repeated scope", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "duplicate source"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 30, 30, "duplicate source"), scopeIdentity: ":binding:item" },
			diagnostic("src/a.ts", 50, 10, "duplicate source"),
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 100, "duplicate source"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 50, 20, "duplicate source"), scopeIdentity: ":binding:item" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("fails closed when unique sources swap between repeated scopes", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "a1"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 30, 30, "a2"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 100, "b1"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 70, 10, "b2"), scopeIdentity: ":binding:b" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 100, "a1"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 70, 20, "b2"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 100, "b1"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 30, 0, "a2"), scopeIdentity: ":binding:b" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([after[1]]);
	});
});

describe("Biome diagnostic ambiguity source pairs", () => {
	it("keeps stable moved sources from hiding another persistent-scope regression", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "y"), scopeIdentity: ":binding:a" },
			{
				...diagnostic("src/a.ts", 30, 10, "unused"),
				sourceText: undefined,
				scopeIdentity: ":binding:b",
			},
			diagnostic("src/a.ts", 50, 10, "x"),
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "y"), scopeIdentity: ":binding:b" },
			diagnostic("src/a.ts", 40, 20, "x"),
		];

		const regressions = compareChangedDiagnostics(before, after, [
			{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
		]);

		expect(regressions).toEqual(expect.arrayContaining(after));
	});

	it("keeps improved moved sources from masking a persistent-scope regression", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 20, "y"), scopeIdentity: ":binding:a" },
			diagnostic("src/a.ts", 30, 30, "x"),
			{ ...diagnostic("src/a.ts", 50, 0, "x"), scopeIdentity: ":binding:b" },
		];
		const regression = {
			...diagnostic("src/a.ts", 40, 30, "x"),
			scopeIdentity: ":binding:b",
		};
		const after = [
			diagnostic("src/a.ts", 20, 10, "y"),
			regression,
			{ ...diagnostic("src/a.ts", 60, 0, "x"), scopeIdentity: ":binding:a" },
		];

		const regressions = compareChangedDiagnostics(before, after, [
			{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
		]);

		expect(regressions).not.toEqual([]);
	});

	it("fails closed when repeated-scope source values swap beside unchanged outside sources", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "x"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 30, 10, "y"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 50, "x"), scopeIdentity: ":binding:outside-x" },
			{ ...diagnostic("src/a.ts", 70, 50, "y"), scopeIdentity: ":binding:outside-y" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 10, "x"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 40, 100, "y"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 60, 50, "x"), scopeIdentity: ":binding:outside-x" },
			{ ...diagnostic("src/a.ts", 80, 50, "y"), scopeIdentity: ":binding:outside-y" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("retains both source-paired regressions when unique sources swap scopes", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "x"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 30, 10, "y"), scopeIdentity: ":binding:b" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 20, "y"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 40, 110, "x"), scopeIdentity: ":binding:b" },
		];

		const regressions = compareChangedDiagnostics(before, after, [
			{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
		]);

		expect(regressions).toHaveLength(2);
		expect(regressions).toEqual(expect.arrayContaining(after));
	});
});

describe("Biome diagnostic reconciliation", () => {
	it("keeps persistent scope pairs protected beside a surviving repeated-scope contraction", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 0, "x"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 20, 20, "y"), scopeIdentity: ":binding:a" },
			diagnostic("src/a.ts", 30, 30, "z"),
			{ ...diagnostic("src/a.ts", 40, 10, "q"), scopeIdentity: ":binding:c" },
		];
		const regression = {
			...diagnostic("src/a.ts", 30, 30, "r"),
			scopeIdentity: ":binding:c",
		};
		const after = [
			{ ...diagnostic("src/a.ts", 10, 0, "x"), scopeIdentity: ":binding:a" },
			regression,
			diagnostic("src/a.ts", 40, 0, "q"),
		];

		const regressions = compareChangedDiagnostics(before, after, [
			{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
		]);

		expect(regressions).toContainEqual(regression);
	});

	it("keeps persistent scope pairs protected beside a complete repeated-scope deletion", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 10, "x"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 30, 30, "x"), scopeIdentity: ":binding:b" },
			diagnostic("src/a.ts", 50, 20, "y"),
			{ ...diagnostic("src/a.ts", 70, 0, "z"), scopeIdentity: ":binding:a" },
		];
		const regression = {
			...diagnostic("src/a.ts", 20, 10, "z"),
			scopeIdentity: ":binding:a",
		};
		const after = [regression, diagnostic("src/a.ts", 40, 0, "z")];

		const regressions = compareChangedDiagnostics(before, after, [
			{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
		]);

		expect(regressions).not.toEqual([]);
	});

	it("allows an unchanged repeated scope beside an outside contraction", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "=>"), scopeIdentity: ":binding:message" },
			{ ...diagnostic("src/a.ts", 30, 20, "=>"), scopeIdentity: ":binding:message" },
			{ ...diagnostic("src/a.ts", 50, 40, "=>"), scopeIdentity: ":binding:other" },
			{ ...diagnostic("src/a.ts", 70, 50, "=>"), scopeIdentity: ":binding:other" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "=>"), scopeIdentity: ":binding:message" },
			{ ...diagnostic("src/a.ts", 40, 20, "=>"), scopeIdentity: ":binding:message" },
			{ ...diagnostic("src/a.ts", 60, 40, "=>"), scopeIdentity: ":binding:other" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("does not pool stable repeated groups that share source text", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "=>"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 30, 10, "=>"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 100, "=>"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 70, 30, "=>"), scopeIdentity: ":binding:b" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 100, "=>"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 30, 20, "=>"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 100, "=>"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 70, 0, "=>"), scopeIdentity: ":binding:b" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("allows deletion from a repeated scope with indistinguishable source text", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 30, 20, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 50, 40, "=>"), scopeIdentity: ":binding:result" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 40, 20, "=>"), scopeIdentity: ":binding:result" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("allows repeated-scope deletion when indistinguishable outside sources stay unchanged", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 30, 20, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 50, 40, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 70, 60, "=>"), scopeIdentity: ":binding:other" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 40, 20, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 60, 60, "=>"), scopeIdentity: ":binding:other" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("allows exact repeated-scope contraction beside an outside contraction", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 30, 20, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 50, 40, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 70, 60, "=>"), scopeIdentity: ":binding:other" },
			{ ...diagnostic("src/a.ts", 90, 50, "=>"), scopeIdentity: ":binding:other" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 40, 20, "=>"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 60, 60, "=>"), scopeIdentity: ":binding:other" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("allows a unique-source deletion from a repeated scope", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 30, "stable A"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 30, 20, "stable B"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 50, 40, "deleted"), scopeIdentity: ":binding:handler" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 30, "stable A"), scopeIdentity: ":binding:handler" },
			{ ...diagnostic("src/a.ts", 40, 20, "stable B"), scopeIdentity: ":binding:handler" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([]);
	});

	it("fails closed when contraction changes the value paired with a surviving source", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 10, "x"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 30, 100, "y"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 50, 50, "x"), scopeIdentity: ":binding:outside" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 20, 100, "x"), scopeIdentity: ":binding:result" },
			{ ...diagnostic("src/a.ts", 50, 50, "x"), scopeIdentity: ":binding:outside" },
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});
});

describe("Biome diagnostic source comparison", () => {
	it("keeps stable moved source pairs until repeated-scope ambiguity is classified", () => {
		const before = [
			diagnostic("src/a.ts", 10, 100, "x"),
			{ ...diagnostic("src/a.ts", 30, 10, "y"), scopeIdentity: ":binding:a" },
			{ ...diagnostic("src/a.ts", 50, 20, "y"), scopeIdentity: ":binding:b" },
			{ ...diagnostic("src/a.ts", 70, 10, "d"), scopeIdentity: ":binding:a" },
		];
		const regression = {
			...diagnostic("src/a.ts", 20, 100, "y"),
			scopeIdentity: ":binding:b",
		};
		const after = [
			regression,
			{ ...diagnostic("src/a.ts", 40, 10, "y"), scopeIdentity: ":binding:a" },
			diagnostic("src/a.ts", 60, 10, "z"),
			diagnostic("src/a.ts", 80, 10, "d"),
		];

		expect(() =>
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toThrow("Ambiguous");
	});

	it("retains source-paired regressions when measured diagnostics have no scope identity", () => {
		const before = [
			diagnostic("src/a.ts", 10, 100, "source A"),
			diagnostic("src/a.ts", 30, 10, "source B"),
		];
		const regression = diagnostic("src/a.ts", 30, 90, "source B");
		const after = [diagnostic("src/a.ts", 10, 10, "source A"), regression];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([regression]);
	});

	it("retains unique-source regressions within a repeated scope", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "source A"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 30, 10, "source B"), scopeIdentity: ":binding:item" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 10, "source A"), scopeIdentity: ":binding:item" },
			{ ...diagnostic("src/a.ts", 30, 90, "source B"), scopeIdentity: ":binding:item" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([after[1]]);
	});

	it("retains unique-source regressions across conflicting repeated scopes", () => {
		const before = [
			{ ...diagnostic("src/a.ts", 10, 100, "source A"), scopeIdentity: ":binding:before" },
			{ ...diagnostic("src/a.ts", 30, 10, "source B"), scopeIdentity: ":binding:before" },
		];
		const after = [
			{ ...diagnostic("src/a.ts", 10, 10, "source A"), scopeIdentity: ":binding:after" },
			{ ...diagnostic("src/a.ts", 30, 90, "source B"), scopeIdentity: ":binding:after" },
		];

		expect(
			compareChangedDiagnostics(before, after, [
				{ status: "modified", beforePath: "src/a.ts", afterPath: "src/a.ts" },
			]),
		).toEqual([after[1]]);
	});
});

function commandFactory(name: string, statements: number): string {
	return [
		`export function create${name}Command(): Command {`,
		"  addDbOption(new Command()).action(() => {",
		...Array.from({ length: statements }, () => "    run();"),
		"  });",
		"  return new Command();",
		"}",
	].join("\n");
}

function measuredReport(root: string, source: string): string {
	writeFileSync(path.join(root, "src/commands.ts"), source);
	const result = spawnSync(
		process.execPath,
		[
			createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome"),
			"lint",
			"--only=complexity/noExcessiveLinesPerFunction",
			"--reporter=json",
			"src/commands.ts",
		],
		{ cwd: root, encoding: "utf8" },
	);
	if (result.error || ![0, 1].includes(result.status ?? -1)) {
		throw result.error ?? new Error(result.stderr);
	}
	return result.stdout;
}

describe("Biome command factory callback ratchet", () => {
	it.each(["unchanged", "worsened", "added"] as const)(
		"preserves real legacy callback warnings after a regex insertion when %s",
		(scenario) => {
			// Arrange: identical callback bodies must retain separate factory owners.
			const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-regex-test-"));
			temporaryDirectories.push(root);
			mkdirSync(path.join(root, "src"));
			writeFileSync(path.join(root, "biome.json"), config());
			const beforeSource = [commandFactory("First", 7), commandFactory("Second", 7)].join("\n");
			const firstStatements = scenario === "worsened" ? 9 : 7;
			const firstFactory = commandFactory("First", firstStatements).replace(
				"Command {",
				"Command { /}/.test(input);",
			);
			let afterSource = [firstFactory, commandFactory("Second", 7)].join("\n");
			if (scenario === "added") afterSource += `\n${commandFactory("Third", 7)}`;
			const before = parsePinnedBiomeReport(measuredReport(root, beforeSource), () => beforeSource);
			const after = parsePinnedBiomeReport(measuredReport(root, afterSource), () => afterSource);
			// Act: exercise the plugin comparator with actual pinned Biome diagnostics.
			const regressions = compareDiagnostics(before, after);
			// Assert
			expect(
				before.filter((entry) => entry.scopeIdentity?.startsWith(":method:addDbOption")),
			).toHaveLength(2);
			if (scenario === "unchanged") {
				expect(regressions).toEqual([]);
				return;
			}
			const factoryName = scenario === "worsened" ? "First" : "Third";
			expect(regressions).toContainEqual(
				expect.objectContaining({
					category: "lint/complexity/noExcessiveLinesPerFunction",
					scopeIdentity: `:method:addDbOption:factory:create${factoryName}Command`,
					measuredValue: expect.any(Number),
				}),
			);
		},
	);

	it("does not report unchanged legacy callbacks after adding a TypeScript generic helper", () => {
		// Arrange: a valid .ts generic must not make identical callbacks lose their owners.
		const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-generic-test-"));
		temporaryDirectories.push(root);
		mkdirSync(path.join(root, "src"));
		writeFileSync(path.join(root, "biome.json"), config());
		const beforeSource = [commandFactory("First", 7), commandFactory("Second", 7)].join("\n");
		const afterSource = `const id = <T>(value: T): T => value;\n${beforeSource}`;
		const before = parsePinnedBiomeReport(measuredReport(root, beforeSource), () => beforeSource);
		const after = parsePinnedBiomeReport(measuredReport(root, afterSource), () => afterSource);
		// Act
		const regressions = compareDiagnostics(before, after);
		// Assert
		expect(
			before.filter((entry) => entry.scopeIdentity?.startsWith(":method:addDbOption")),
		).toHaveLength(2);
		expect(regressions).toEqual([]);
	});

	// Real pinned reporter measurements must preserve per-factory warning ownership.
	it.each(["reordered", "worsened", "added"] as const)(
		"compares measured factory callbacks when %s",
		(scenario) => {
			// Arrange
			const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-factory-test-"));
			temporaryDirectories.push(root);
			mkdirSync(path.join(root, "src"));
			const configText = config();
			writeFileSync(path.join(root, "biome.json"), configText);
			const beforeSource = [commandFactory("First", 9), commandFactory("Second", 7)].join("\n");
			let afterSource = [commandFactory("Second", 7), commandFactory("First", 9)].join("\n");
			if (scenario === "worsened") {
				afterSource = [commandFactory("Second", 9), commandFactory("First", 7)].join("\n");
			}
			if (scenario === "added") afterSource += `\n${commandFactory("Third", 7)}`;
			const baseOutput = measuredReport(root, beforeSource);
			const headOutput = measuredReport(root, afterSource);
			// Act
			const result = compareBiomeReports({
				baseOutput,
				headOutput,
				baseConfigText: configText,
				headConfigText: configText,
				changes: [
					{
						status: "modified",
						beforePath: "src/commands.ts",
						afterPath: "src/commands.ts",
						beforeSource,
						afterSource,
					},
				],
			});
			// Assert
			expect(result.baseDiagnosticCount).toBeGreaterThanOrEqual(2);
			expect(result.policyViolations).toEqual([]);
			if (scenario === "reordered") {
				expect(result.regressions).toEqual([]);
				return;
			}
			const factoryName = scenario === "worsened" ? "Second" : "Third";
			expect(result.regressions).toContainEqual(
				expect.objectContaining({
					category: "lint/complexity/noExcessiveLinesPerFunction",
					scopeIdentity: `:method:addDbOption:factory:create${factoryName}Command`,
					measuredValue: expect.any(Number),
				}),
			);
		},
	);
});

describe("pinned Biome report schema", () => {
	it("accepts the actual reporter output from the pinned binary", () => {
		const entrypoint = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");
		// Reporter schema coverage needs a single-file rule, not project-wide import graph analysis.
		const result = spawnSync(
			process.execPath,
			[
				entrypoint,
				"lint",
				"--only=correctness/noUnusedVariables",
				"--reporter=json",
				"packages/opencode-plugin/src/lint-diagnostics.ts",
			],
			{ cwd: path.resolve(import.meta.dirname, "../../.."), encoding: "utf8" },
		);

		expect([0, 1]).toContain(result.status);
		expect(() => parsePinnedBiomeReport(result.stdout)).not.toThrow();
	});

	it("derives function identity from the diagnostic source path", () => {
		const output = JSON.stringify({
			summary: { errors: 0, warnings: 1, infos: 0, diagnosticsNotPrinted: 0 },
			diagnostics: [
				{
					category: "lint/complexity/noExcessiveCognitiveComplexity",
					message: "Excessive complexity of 16",
					location: {
						path: "src/a.ts",
						start: { line: 2, column: 1 },
						end: { line: 4, column: 2 },
					},
				},
			],
		});
		const diagnostics = parsePinnedBiomeReport(
			output,
			() => "const before = 1;\nfunction calculate() {\n  return before;\n}\n",
		);

		expect(diagnostics[0]?.scopeIdentity).toBe(":function:calculate");
	});

	it("rejects malformed, truncated, and incomplete reports", () => {
		expect(() => parsePinnedBiomeReport("{")).toThrow();
		expect(() => parsePinnedBiomeReport(JSON.stringify({ diagnostics: [] }))).toThrow(
			"pinned reporter schema",
		);
		expect(() =>
			parsePinnedBiomeReport(
				JSON.stringify({
					summary: { errors: 0, warnings: 1, infos: 0, diagnosticsNotPrinted: 1 },
					diagnostics: [],
				}),
			),
		).toThrow("omitted diagnostics");
		expect(() =>
			parsePinnedBiomeReport(
				JSON.stringify({
					summary: { errors: 1, warnings: 0, infos: 0, diagnosticsNotPrinted: 0 },
					diagnostics: [{ category: "parse", message: "syntax error" }],
				}),
			),
		).toThrow("non-lint diagnostic");
		expect(() =>
			parsePinnedBiomeReport(
				JSON.stringify({
					summary: { errors: 0, warnings: 1, infos: 0, diagnosticsNotPrinted: 0 },
					diagnostics: [
						{
							category: "lint/complexity/noExcessiveCognitiveComplexity",
							message: "Complexity unavailable",
							location: { path: "src/a.ts", start: { line: 1, column: 1 } },
						},
					],
				}),
			),
		).toThrow("no measured value");
	});
});

describe("Biome policy comparison", () => {
	it("requires an explicit policy migration when the pinned Biome version changes", () => {
		const lockfile = (version: string, packageVersions = [version]) => `importers:

  .:
    devDependencies:
      '@biomejs/biome':
        specifier: 'catalog:'
        version: ${version}
${packageVersions
	.slice(1)
	.map(
		(packageVersion, index) => `
  packages/tool-${index}:
    devDependencies:
      '@biomejs/biome':
        specifier: ${packageVersion}
        version: ${packageVersion}`,
	)
	.join("")}

packages:

${packageVersions.map((packageVersion) => `  '@biomejs/biome@${packageVersion}':`).join("\n")}
`;

		expect(
			compareBiomeToolPolicy(lockfile(SUPPORTED_BIOME_VERSION), lockfile("2.6.0")),
		).toMatchObject([{ kind: "coverage", path: "pnpm-lock.yaml" }]);
		expect(compareBiomeToolPolicy(lockfile("2.5.10"), lockfile(SUPPORTED_BIOME_VERSION))).toEqual(
			[],
		);
		expect(
			compareBiomeToolPolicy(lockfile(SUPPORTED_BIOME_VERSION), lockfile(SUPPORTED_BIOME_VERSION)),
		).toEqual([]);
		expect(
			compareBiomeToolPolicy(
				lockfile(SUPPORTED_BIOME_VERSION),
				lockfile(SUPPORTED_BIOME_VERSION, [SUPPORTED_BIOME_VERSION, "2.6.0"]),
			),
		).toEqual([]);
		// Windows checkouts hand the ratchet CRLF lockfiles.
		expect(
			compareBiomeToolPolicy(
				lockfile(SUPPORTED_BIOME_VERSION),
				lockfile(SUPPORTED_BIOME_VERSION).replaceAll("\n", "\r\n"),
			),
		).toEqual([]);
		// pnpm config-dependency importers precede the workspace importers block.
		const configImporters = "importers:\n\n  .:\n    configDependencies: {}\n\n";
		expect(
			compareBiomeToolPolicy(
				configImporters + lockfile(SUPPORTED_BIOME_VERSION),
				configImporters + lockfile(SUPPORTED_BIOME_VERSION),
			),
		).toEqual([]);
		expect(compareBiomeToolPolicy(undefined, undefined)).toMatchObject([
			{ kind: "coverage", path: "pnpm-lock.yaml" },
		]);
	});
});

describe("Biome dependency selection policy", () => {
	it("requires review when dependency inputs select a different Biome binary", () => {
		const lockfile = [
			"importers:",
			"",
			"  .:",
			"    devDependencies:",
			"      '@biomejs/biome':",
			"        specifier: 'catalog:'",
			`        version: ${SUPPORTED_BIOME_VERSION}`,
		].join("\n");
		for (const [changedPath, beforeSource, afterSource] of [
			[
				"pnpm-workspace.yaml",
				'catalog:\n  "@biomejs/biome": ^2.5.11\n',
				'catalog:\n  "@biomejs/biome": ^2.6.0\n',
			],
			[
				"package.json",
				'{"devDependencies":{"@biomejs/biome":"catalog:"}}',
				'{"devDependencies":{"@biomejs/biome":"2.6.0"}}',
			],
		] as const) {
			expect(
				compareBiomeToolPolicy(lockfile, lockfile, [
					{
						status: "modified",
						beforePath: changedPath,
						afterPath: changedPath,
						beforeSource,
						afterSource,
					},
				]),
			).toContainEqual({
				kind: "coverage",
				message: expect.stringContaining("Biome dependency selection changed"),
				path: changedPath,
			});
		}
	});
});

describe("Biome policy comparison", () => {
	it("fails coverage, severity, threshold, and suppression weakening", () => {
		const violations = compareBiomePolicy(
			config(),
			config({ include: ["!src/generated.ts"], level: "info", maxLines: 10 }),
			[
				{
					status: "modified",
					beforePath: "src/a.ts",
					afterPath: "src/a.ts",
					beforeSource: "const value = 1;",
					afterSource: "// biome-ignore lint/suspicious/noExplicitAny\nconst value: any = 1;",
				},
			],
		);

		expect(violations.map((violation) => violation.kind)).toEqual([
			"coverage",
			"coverage",
			"rule-level",
			"suppression",
		]);
	});
});

describe("Biome preset policy comparison", () => {
	it("rejects a new explicit rule disable that could override a preset", () => {
		const baseConfig = JSON.stringify({
			linter: { enabled: true, rules: { preset: "recommended" } },
		});
		const headConfig = JSON.stringify({
			linter: {
				enabled: true,
				rules: { preset: "recommended", correctness: { noUnusedVariables: "off" } },
			},
		});

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
			kind: "rule-level",
			message: "Biome rule explicitly disabled: correctness.noUnusedVariables",
		});
	});

	it("rejects newly weakened severities for recommended preset rules", () => {
		const baseConfig = JSON.stringify({
			linter: { enabled: true, rules: { preset: "recommended" } },
		});

		for (const level of ["warn", "info"]) {
			const headConfig = JSON.stringify({
				linter: {
					enabled: true,
					rules: { preset: "recommended", correctness: { noUnusedVariables: level } },
				},
			});
			expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
				kind: "rule-level",
				message: "Biome preset rule weakened: correctness.noUnusedVariables",
			});
		}
	});

	it("rejects newly weakened severities for all preset rules", () => {
		const baseConfig = JSON.stringify({ linter: { rules: { preset: "all" } } });
		const headConfig = JSON.stringify({
			linter: { rules: { preset: "all", correctness: { noUnusedVariables: "warn" } } },
		});

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
			kind: "rule-level",
			message: "Biome preset rule weakened: correctness.noUnusedVariables",
		});
	});

	it("requires review for options added to an implicitly enabled preset rule", () => {
		const baseConfig = JSON.stringify({ linter: { rules: { preset: "all" } } });
		const headConfig = JSON.stringify({
			linter: {
				rules: {
					preset: "all",
					complexity: {
						noExcessiveLinesPerFunction: {
							level: "error",
							options: { maxLines: 1_000 },
						},
					},
				},
			},
		});

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
			kind: "rule-level",
			message:
				"Biome rule options changed; explicit policy review required: complexity.noExcessiveLinesPerFunction",
		});
	});

	it("rejects narrowing default coverage with explicit includes", () => {
		expect(
			compareBiomePolicy("{}", JSON.stringify({ files: { includes: ["src/**"] } }), []),
		).toContainEqual({
			kind: "coverage",
			message: "Biome includes added to default coverage; explicit coverage review required",
		});
	});

	it("rejects coverage-reducing include reorders", () => {
		const baseConfig = JSON.stringify({ files: { includes: ["!legacy/**", "**"] } });
		const headConfig = JSON.stringify({ files: { includes: ["**", "!legacy/**"] } });

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
			kind: "coverage",
			message: "Biome include ordering changed; explicit coverage review required",
		});
	});

	it("allows removal of an explicitly disabled rule", () => {
		const baseConfig = JSON.stringify({
			linter: { rules: { preset: "recommended", correctness: { noUnusedVariables: "off" } } },
		});
		const headConfig = JSON.stringify({ linter: { rules: { preset: "recommended" } } });

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toEqual([]);
	});
});

describe("Biome suppression policy comparison", () => {
	it("detects changed suppression identities even when the count is unchanged", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					beforePath: "src/a.ts",
					afterPath: "src/a.ts",
					beforeSource: "// biome-ignore lint/a\nconst value = 1;",
					afterSource: "// biome-ignore lint/a lint/b\nconst value = 1;",
				},
			]),
		).toMatchObject([{ kind: "suppression" }]);
	});

	it("detects suppression directives moved between identical function bodies", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					beforePath: "src/a.ts",
					afterPath: "src/a.ts",
					beforeSource:
						"function first() {\n// biome-ignore lint/a\nreturn value;\n}\nfunction second() {\nreturn value;\n}",
					afterSource:
						"function first() {\nreturn value;\n}\nfunction second() {\n// biome-ignore lint/a\nreturn value;\n}",
				},
			]),
		).toMatchObject([{ kind: "suppression" }]);
	});

	it("reports threshold weakening when the rule level stays fixed", () => {
		expect(compareBiomePolicy(config(), config({ maxLines: 10 }), [])).toMatchObject([
			{ kind: "threshold" },
		]);
	});
});

describe("Biome default threshold policy", () => {
	it("requires review when an explicit threshold replaces the Biome default", () => {
		const base = JSON.stringify({
			linter: {
				rules: {
					complexity: {
						noExcessiveLinesPerFunction: {
							level: "warn",
							options: { skipBlankLines: true },
						},
					},
				},
			},
		});
		const head = base.replace('skipBlankLines":true', 'skipBlankLines":true,"maxLines":1000');

		expect(compareBiomePolicy(base, head, [])).toContainEqual({
			kind: "threshold",
			message: "Biome threshold increased: complexity.noExcessiveLinesPerFunction",
		});
	});
});

describe("Biome suppression policy comparison", () => {
	it("does not treat suppression text inside a string as a directive", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					beforePath: "src/a.ts",
					afterPath: "src/a.ts",
					beforeSource: "",
					afterSource: 'const example = "// biome-ignore lint/suspicious/noExplicitAny";',
				},
			]),
		).toEqual([]);
	});

	it("does not treat suppression-like JSX text as a directive", () => {
		const tsxConfig = config({ include: ["src/**/*.tsx"] });
		const jsxExamples = [
			"const example = <code>// biome-ignore lint/suspicious/noExplicitAny</code>;",
			"const example = <>// biome-ignore lint/suspicious/noExplicitAny</>;",
		];

		for (const afterSource of jsxExamples) {
			expect(
				compareBiomePolicy(tsxConfig, tsxConfig, [
					{
						status: "modified",
						beforePath: "src/a.tsx",
						afterPath: "src/a.tsx",
						beforeSource: "",
						afterSource,
					},
				]),
			).toEqual([]);
		}
	});

	it("still detects suppressions inside JSX attribute expressions", () => {
		const tsxConfig = config({ include: ["src/**/*.tsx"] });
		const afterSource = [
			"const example = <Component value={(() => {",
			"// biome-ignore lint/suspicious/noExplicitAny",
			"const value: any = 1;",
			"return value;",
			"})()} />;",
		].join("\n");

		expect(
			compareBiomePolicy(tsxConfig, tsxConfig, [
				{ status: "modified", afterPath: "src/a.tsx", afterSource },
			]),
		).toContainEqual({
			kind: "suppression",
			message: "1 Biome suppression directive added or changed",
			path: "src/a.tsx",
		});
	});
});

describe("Biome suppression coverage comparison", () => {
	it("ignores suppression-like examples outside Biome lint coverage", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					beforePath: "docs/example.md",
					afterPath: "docs/example.md",
					beforeSource: "Example:\n",
					afterSource:
						"Example:\n  // biome-ignore lint/suspicious/noExplicitAny\n  const value: any = 1;",
				},
			]),
		).toEqual([]);
	});

	it("applies ordered file and linter include exceptions to suppression checks", () => {
		const coverageConfig = JSON.stringify({
			files: { includes: ["**", "!docs", "docs/linted.ts"] },
			linter: { includes: ["**/*.ts", "!**/*.generated.ts"] },
		});
		const change = (pathValue: string) => ({
			status: "modified" as const,
			beforePath: pathValue,
			afterPath: pathValue,
			beforeSource: "",
			afterSource: "// biome-ignore lint/suspicious/noExplicitAny\nconst value: any = 1;",
		});

		expect(compareBiomePolicy(coverageConfig, coverageConfig, [change("src/a.ts")])).toMatchObject([
			{ kind: "suppression", path: "src/a.ts" },
		]);
		expect(
			compareBiomePolicy(coverageConfig, coverageConfig, [change("src/a.generated.ts")]),
		).toEqual([]);
		expect(compareBiomePolicy(coverageConfig, coverageConfig, [change("docs/example.md")])).toEqual(
			[],
		);
	});

	it("treats regex metacharacters in include patterns as literal path characters", () => {
		const coverageConfig = JSON.stringify({
			files: { includes: ["src/(legacy)+.ts"] },
		});
		const source = "// biome-ignore lint/suspicious/noExplicitAny\nconst value: any = 1;";

		expect(
			compareBiomePolicy(coverageConfig, coverageConfig, [
				{
					status: "modified",
					beforePath: "src/(legacy)+.ts",
					afterPath: "src/(legacy)+.ts",
					beforeSource: "",
					afterSource: source,
				},
			]),
		).toContainEqual({
			kind: "suppression",
			message: "1 Biome suppression directive added or changed",
			path: "src/(legacy)+.ts",
		});
	});
});

describe("Biome glob coverage compatibility", () => {
	const change = (pathValue: string): ChangedPath => ({
		status: "modified",
		beforePath: pathValue,
		afterPath: pathValue,
		beforeSource: "",
		afterSource: "// biome-ignore lint/suspicious/noExplicitAny\nconst value: any = 1;",
	});

	// CR01: an exclusion must not consume a wildcard from its sibling alternative.
	it.each([
		{ pathValue: "foo.gen", detected: false },
		{ pathValue: "x", detected: false },
		{ pathValue: "foox", detected: true },
		{ pathValue: "foo/x", detected: true },
	])("keeps negative brace includes branch-local for $pathValue", ({ pathValue, detected }) => {
		// Arrange
		const coverage = config({ include: ["**", "!{*.gen,x}"] });
		const changes = [change(pathValue)];
		// Act
		const violations = compareBiomePolicy(coverage, coverage, changes);
		// Assert
		expect(violations).toEqual(
			detected
				? [
						{
							kind: "suppression",
							message: "1 Biome suppression directive added or changed",
							path: pathValue,
						},
					]
				: [],
		);
	});

	// CR01: a nonmatching disabled override must leave suppression checks enabled.
	it.each([
		{ pathValue: "foo.gen", detected: false },
		{ pathValue: "x", detected: false },
		{ pathValue: "foox", detected: true },
		{ pathValue: "foo/x", detected: true },
	])(
		"disables lint only for real brace override matches: $pathValue",
		({ pathValue, detected }) => {
			// Arrange
			const coverage = JSON.stringify({
				files: { includes: ["**"] },
				overrides: [{ includes: ["{*.gen,x}"], linter: { enabled: false } }],
			});
			const changes = [change(pathValue)];
			// Act
			const violations = compareBiomePolicy(coverage, coverage, changes);
			// Assert
			expect(violations).toEqual(
				detected
					? [
							{
								kind: "suppression",
								message: "1 Biome suppression directive added or changed",
								path: pathValue,
							},
						]
					: [],
			);
		},
	);

	// CR03: invalid exclusions must surface an error, not silently remove lint coverage.
	it.each(["[\\]a*]", "[\\]{a,b}]"])(
		"surfaces ambiguous escaped-class exclusions as policy errors: %s",
		(pattern) => {
			// Arrange
			const coverage = config({ include: ["**", `!${pattern}`] });
			const changes = [change("a")];
			// Act
			const compare = () => compareBiomePolicy(coverage, coverage, changes);
			// Assert
			expect(compare).toThrow(SyntaxError);
		},
	);

	it("retains ordered negation, re-inclusion, normalized paths and folder prefixes", () => {
		const coverage = JSON.stringify({
			files: { includes: ["**", "!!docs", "./docs/{a,b}.[jt]s"] },
		});
		expect(compareBiomePolicy(coverage, coverage, [change("docs/nested/a.ts")])).toEqual([]);
		expect(compareBiomePolicy(coverage, coverage, [change("docs/a.ts")])).toMatchObject([
			{ kind: "suppression", path: "docs/a.ts" },
		]);
	});

	it("ignores adversarial include nonmatches without stalling policy comparison", () => {
		const coverage = JSON.stringify({ files: { includes: [`src/${"*a".repeat(10)}b`] } });
		expect(compareBiomePolicy(coverage, coverage, [change(`src/${"a".repeat(40)}`)])).toEqual([]);
	});
});

describe("Biome policy bypass prevention", () => {
	// Preserve keyword suffix boundaries while distinguishing JSX text from comments.
	it.each([
		{ prefix: "return", detected: false },
		{ prefix: "yield", detected: false },
		{ prefix: "value", detected: true },
		{ prefix: "$return", detected: true },
		{ prefix: "return2", detected: true },
		{ prefix: "123", detected: true },
		{ prefix: "123return", detected: false },
		{ prefix: "éreturn", detected: false },
		{ prefix: "returné", detected: true },
	])("preserves JSX comment detection after $prefix", ({ prefix, detected }) => {
		// Arrange: numeric prefixes also cover incomplete source handled by the scanner.
		const coverage = config({ include: ["src/**/*.tsx"] });
		const afterSource = `${prefix} <code>// biome-ignore lint/a</code>;`;
		// Act
		const violations = compareBiomePolicy(coverage, coverage, [
			{ status: "modified", afterPath: "src/a.tsx", afterSource },
		]);
		// Assert
		expect(violations).toEqual(
			detected
				? [
						{
							kind: "suppression",
							message: "1 Biome suppression directive added or changed",
							path: "src/a.tsx",
						},
					]
				: [],
		);
	});

	// A division operand may contain directive text that is not a source comment.
	it.each([
		'return /"/;',
		'throw /"/;',
		'123return /"/;',
		'éreturn /"/;',
		'value / "/// biome-ignore lint/a" / denominator;',
		'$return / "/// biome-ignore lint/a" / denominator;',
		'return2 / "/// biome-ignore lint/a" / denominator;',
		'123 / "/// biome-ignore lint/a" / denominator;',
		'returné / "/// biome-ignore lint/a" / denominator;',
	])("detects only the real suppression after slash expression %s", (expression) => {
		// Arrange
		const afterSource = `${expression}\n// biome-ignore lint/b\nconst hidden = 1;`;
		// Act
		const violations = compareBiomePolicy(config(), config(), [
			{ status: "modified", afterPath: "src/a.ts", afterSource },
		]);
		// Assert
		expect(violations).toEqual([
			{
				kind: "suppression",
				message: "1 Biome suppression directive added or changed",
				path: "src/a.ts",
			},
		]);
	});

	// Control-flow bodies permit regex literals, unlike ordinary function calls.
	it.each([
		{ prefix: "if", detected: true },
		{ prefix: "while", detected: true },
		{ prefix: "notify", detected: false },
		{ prefix: "$if", detected: false },
		{ prefix: "if2", detected: false },
		{ prefix: "123", detected: false },
		{ prefix: "123if", detected: true },
		{ prefix: "éif", detected: true },
		{ prefix: "ifé", detected: false },
	])("preserves regex body comment detection after $prefix", ({ prefix, detected }) => {
		// Arrange
		const afterSource = `${prefix} (ready) /"/;\n// biome-ignore lint/a\nconst hidden = 1;`;
		// Act
		const violations = compareBiomePolicy(config(), config(), [
			{ status: "modified", afterPath: "src/a.ts", afterSource },
		]);
		// Assert
		expect(violations).toEqual(
			detected
				? [
						{
							kind: "suppression",
							message: "1 Biome suppression directive added or changed",
							path: "src/a.ts",
						},
					]
				: [],
		);
	});

	it("treats an absent base linter as enabled by default", () => {
		expect(
			compareBiomePolicy("{}", JSON.stringify({ linter: { enabled: false } }), []),
		).toContainEqual({ kind: "rule-level", message: "Biome linter disabled" });
	});

	it("ignores template text but detects suppressions inside template expressions", () => {
		const templateText = "const example = `// biome-ignore lint/suspicious/noExplicitAny`;";
		const templateExpression = [
			"const example = `$",
			"{(() => {\n// biome-ignore lint/suspicious/noExplicitAny",
			"\nconst value: any = 1;\nreturn value;\n})()}`;",
		].join("");

		expect(
			compareBiomePolicy(config(), config(), [{ status: "modified", afterSource: templateText }]),
		).toEqual([]);
		expect(
			compareBiomePolicy(config(), config(), [
				{ status: "modified", afterPath: "src/a.ts", afterSource: templateExpression },
			]),
		).toContainEqual({
			kind: "suppression",
			message: "1 Biome suppression directive added or changed",
			path: "src/a.ts",
		});
	});

	it("detects suppressions after regex literals containing quotes", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					afterPath: "src/a.ts",
					afterSource:
						'const quote = /"/;\n// biome-ignore lint/suspicious/noExplicitAny\nconst value: any = 1;',
				},
			]),
		).toContainEqual({
			kind: "suppression",
			message: "1 Biome suppression directive added or changed",
			path: "src/a.ts",
		});
	});

	it("detects suppressions after regex literals used as control-flow bodies", () => {
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					afterPath: "src/a.ts",
					afterSource:
						'if (ready(")")) /"/.test(value);\n// biome-ignore lint/suspicious/noExplicitAny\nconst hidden: any = value;',
				},
			]),
		).toContainEqual({
			kind: "suppression",
			message: "1 Biome suppression directive added or changed",
			path: "src/a.ts",
		});
	});
});

describe("Biome suppressed-edit policy", () => {
	it("skips line diffing for large rewrites without retained suppressions", () => {
		const beforeSource = Array.from(
			{ length: 4_000 },
			(_, index) => `const before${index} = 1;`,
		).join("\n");
		const afterSource = Array.from(
			{ length: 4_000 },
			(_, index) => `const after${index} = 2;`,
		).join("\n");

		expect(
			compareBiomePolicy(config(), config(), [
				{ status: "modified", afterPath: "src/a.ts", beforeSource, afterSource },
			]),
		).toEqual([]);
	});

	it("scans TypeScript generics without treating them as JSX", () => {
		const genericTypes = Array.from(
			{ length: 2_000 },
			(_, index) => `type Value${index} = Map<string, number>;`,
		).join("\n");
		const beforeSource = `${genericTypes}\n// biome-ignore lint/a: legacy\nconst hidden = 1;\nconst outside = 1;`;
		const afterSource = beforeSource.replace("const outside = 1;", "const outside = 2;");

		expect(
			compareBiomePolicy(config(), config(), [
				{ status: "modified", afterPath: "src/a.ts", beforeSource, afterSource },
			]),
		).not.toContainEqual({
			kind: "suppression",
			message: "Code changed under an existing Biome suppression",
			path: "src/a.ts",
		});
	}, 2_000);

	it("rejects edits covered by existing broad suppressions", () => {
		const fileWide = "// biome-ignore-all lint/a: legacy\nconst first = 1;";
		const range = [
			"const outside = 1;",
			"// biome-ignore-start lint/a: legacy",
			"const hidden = 1;",
			"// biome-ignore-end lint/a: legacy",
		].join("\n");

		for (const [beforeSource, afterSource] of [
			[fileWide, `${fileWide}\nconst hidden = 2;`],
			[range, range.replace("const hidden = 1;", "const hidden = 2;")],
		]) {
			expect(
				compareBiomePolicy(config(), config(), [
					{ status: "modified", afterPath: "src/a.ts", beforeSource, afterSource },
				]),
			).toContainEqual({
				kind: "suppression",
				message: "Code changed under an existing broad Biome suppression",
				path: "src/a.ts",
			});
		}

		const outsideOnly = range
			.replace("const outside = 1;", "const outside = 2;")
			.concat("\nconst after = 1;");
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					afterPath: "src/a.ts",
					beforeSource: range,
					afterSource: outsideOnly,
				},
			]),
		).not.toContainEqual({
			kind: "suppression",
			message: "Code changed under an existing broad Biome suppression",
			path: "src/a.ts",
		});
	});
});

describe("Biome ordinary suppression edit policy", () => {
	it("rejects edits inside a node with an existing ordinary suppression", () => {
		const beforeSource = [
			"// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: legacy",
			"function calculate(value: number) {",
			"\tif (value > 0) return value;",
			"\treturn 0;",
			"}",
			"const outside = 1;",
		].join("\n");
		const insideEdit = beforeSource.replace(
			"\treturn 0;",
			"\tif (value < 0) return -value;\n\treturn 0;",
		);
		const outsideEdit = beforeSource.replace("const outside = 1;", "const outside = 2;");

		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					afterPath: "src/a.ts",
					beforeSource,
					afterSource: insideEdit,
				},
			]),
		).toContainEqual({
			kind: "suppression",
			message: "Code changed under an existing Biome suppression",
			path: "src/a.ts",
		});
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "modified",
					afterPath: "src/a.ts",
					beforeSource,
					afterSource: outsideEdit,
				},
			]),
		).not.toContainEqual({
			kind: "suppression",
			message: "Code changed under an existing Biome suppression",
			path: "src/a.ts",
		});
	});

	it("limits an ordinary JSX suppression to the annotated element", () => {
		const beforeSource = [
			"const view = <>",
			"\t{/* biome-ignore lint/a: legacy */}",
			'\t<div tabIndex="0">legacy</div>',
			"\t<span>outside</span>",
			"</>;",
		].join("\n");
		const insideEdit = beforeSource.replace("legacy</div>", "changed</div>");
		const siblingEdit = beforeSource.replace("outside</span>", "changed</span>");

		for (const [afterSource, expected] of [
			[insideEdit, true],
			[siblingEdit, false],
		] as const) {
			const jsxConfig = config({ include: ["src/**/*.ts", "src/**/*.tsx"] });
			const violations = compareBiomePolicy(jsxConfig, jsxConfig, [
				{ status: "modified", afterPath: "src/a.tsx", beforeSource, afterSource },
			]);
			expect(
				violations.some(
					(violation) => violation.message === "Code changed under an existing Biome suppression",
				),
			).toBe(expected);
		}
	});
});

describe("Biome reviewed dependency and compound policy", () => {
	it("covers every branch of a compound statement suppression", () => {
		const beforeSource = [
			"// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: legacy",
			"if (enabled) {",
			'\tlog("enabled");',
			"} else {",
			'\tlog("disabled");',
			"}",
			"const outside = 1;",
		].join("\n");
		const afterSource = beforeSource.replace('log("disabled");', 'log("changed");');

		expect(
			compareBiomePolicy(config(), config(), [
				{ status: "modified", afterPath: "src/a.ts", beforeSource, afterSource },
			]),
		).toContainEqual({
			kind: "suppression",
			message: "Code changed under an existing Biome suppression",
			path: "src/a.ts",
		});
	});

	it("requires review when dependency inputs select a different Biome binary", () => {
		for (const [changedPath, beforeSource, afterSource] of [
			[
				"pnpm-workspace.yaml",
				'catalog:\n  "@biomejs/biome": ^2.5.11\n',
				'catalog:\n  "@biomejs/biome": ^2.6.0\n',
			],
			[
				"package.json",
				'{"devDependencies":{"@biomejs/biome":"catalog:"}}',
				'{"devDependencies":{"@biomejs/biome":"2.6.0"}}',
			],
		] as const) {
			expect(
				compareBiomePolicy(config(), config(), [
					{
						status: "modified",
						beforePath: changedPath,
						afterPath: changedPath,
						beforeSource,
						afterSource,
					},
				]),
			).toContainEqual({
				kind: "coverage",
				message: expect.stringContaining("Pinned Biome tool changed"),
				path: changedPath,
			});
		}
	});
});

describe("Biome indirect policy controls", () => {
	it("requires review for changed language-level lint controls", () => {
		const baseConfig = JSON.stringify({ javascript: { formatter: { quoteStyle: "double" } } });
		const headConfig = JSON.stringify({
			javascript: { formatter: { quoteStyle: "single" }, globals: ["hiddenGlobal"] },
		});

		expect(compareBiomePolicy(baseConfig, headConfig, [])).toContainEqual({
			kind: "coverage",
			message: "Biome language or top-level controls changed; explicit policy review required",
		});
	});

	it("requires review when an inherited Biome policy file changes", () => {
		const configWithExtends = JSON.stringify({ extends: ["./config/biome-base.jsonc"] });
		const inheritedChange = {
			status: "modified" as const,
			beforePath: "config/biome-base.jsonc",
			afterPath: "config/biome-base.jsonc",
			beforeSource: '{ "linter": { "rules": { "preset": "recommended" } } }',
			afterSource: '{ "linter": { "rules": { "preset": "none" } } }',
		};

		expect(
			compareBiomePolicy(configWithExtends, configWithExtends, [inheritedChange]),
		).toContainEqual({
			kind: "coverage",
			message: "Inherited Biome policy changed; explicit policy review required",
			path: "config/biome-base.jsonc",
		});
	});

	it("requires review for language-only changes behind transitive inheritance", () => {
		const configWithExtends = JSON.stringify({ extends: ["./config/biome-base.jsonc"] });

		expect(
			compareBiomePolicy(configWithExtends, configWithExtends, [
				{
					status: "modified",
					beforePath: "config/globals.json",
					afterPath: "config/globals.json",
					beforeSource: '{ "javascript": { "globals": [] } }',
					afterSource: '{ "javascript": { "globals": ["hiddenGlobal"] } }',
				},
			]),
		).toContainEqual({
			kind: "coverage",
			message: "Inherited Biome policy changed; explicit policy review required",
			path: "config/globals.json",
		});
	});
});

describe("Biome policy fail-closed controls", () => {
	it("allows appended error-only overrides", () => {
		const base = JSON.parse(config());
		base.overrides = [{ includes: ["src/**"], formatter: { enabled: false } }];
		const head = {
			...base,
			overrides: [
				...base.overrides,
				{
					includes: ["packages/opencode-plugin/**"],
					linter: { rules: { style: { noNestedTernary: "error" } } },
				},
			],
		};

		expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(head), [])).toEqual([]);
	});

	it("requires review when an existing override changes", () => {
		const base = JSON.parse(config());
		base.overrides = [
			{
				includes: ["src/**"],
				linter: { rules: { style: { noNestedTernary: "error" } } },
			},
		];
		const head = structuredClone(base);
		head.overrides[0].includes = ["packages/**"];

		expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(head), [])).toContainEqual({
			kind: "rule-level",
			message: "Biome lint overrides changed; explicit policy review required",
		});
	});

	it("fails closed when lint overrides weaken policy or linting is disabled", () => {
		const base = JSON.parse(config());
		const disabled = { ...base, linter: { ...base.linter, enabled: false } };

		for (const override of [
			{ includes: ["src/**"], linter: { enabled: false } },
			{ includes: ["src/**"], linter: { rules: { style: { noNestedTernary: "warn" } } } },
			{ includes: ["!src/**"], linter: { rules: { style: { noNestedTernary: "error" } } } },
		]) {
			expect(
				compareBiomePolicy(
					JSON.stringify(base),
					JSON.stringify({ ...base, overrides: [override] }),
					[],
				),
			).toMatchObject([{ kind: "rule-level" }]);
		}
		expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(disabled), [])).toMatchObject([
			{ kind: "rule-level", message: "Biome linter disabled" },
		]);
	});

	it("fails closed when language controls change inside an override", () => {
		const base = JSON.parse(config());
		const head = {
			...base,
			overrides: [{ includes: ["src/**"], javascript: { globals: ["hiddenGlobal"] } }],
		};

		expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(head), [])).toContainEqual({
			kind: "rule-level",
			message: "Biome lint overrides changed; explicit policy review required",
		});
	});

	it("requires explicit coverage review for changed ignore policy", () => {
		for (const ignorePath of [".gitignore", ".ignore"]) {
			expect(
				compareBiomePolicy(config(), config(), [
					{
						status: "modified",
						beforePath: ignorePath,
						afterPath: ignorePath,
						beforeSource: "dist/\n",
						afterSource: "dist/\nsrc/generated/\n",
					},
				]),
			).toMatchObject([{ kind: "coverage", path: ignorePath }]);
		}
		expect(
			compareBiomePolicy(config(), config(), [
				{
					status: "renamed",
					beforePath: ".gitignore",
					afterPath: ".gitignore.disabled",
					beforeSource: "dist/\n",
					afterSource: "dist/\n",
				},
			]),
		).toContainEqual({
			kind: "coverage",
			message: "Git ignore policy changed; explicit coverage review required",
			path: ".gitignore",
		});
	});

	it("fails closed when other Biome coverage controls change", () => {
		const base = JSON.parse(config());
		for (const head of [
			{ ...base, vcs: { enabled: false, useIgnoreFile: false } },
			{ ...base, files: { ...base.files, maxSize: 1 } },
			{ ...base, linter: { ...base.linter, includes: ["src/a.ts"] } },
		]) {
			expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(head), [])).not.toEqual([]);
		}
		const noPreset = structuredClone(base);
		noPreset.linter.rules.preset = "none";
		expect(compareBiomePolicy(JSON.stringify(base), JSON.stringify(noPreset), [])).toMatchObject([
			{ kind: "rule-level" },
		]);
		const nestedPreset = structuredClone(base);
		nestedPreset.linter.rules.complexity.preset = "none";
		expect(
			compareBiomePolicy(JSON.stringify(base), JSON.stringify(nestedPreset), []),
		).toMatchObject([{ kind: "rule-level" }]);
	});
});

describe("Biome root tool resolution", () => {
	it("resolves the Biome binary from the workspace root", () => {
		const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-resolution-test-"));
		temporaryDirectories.push(root);
		const packageRoot = path.join(root, "node_modules/@biomejs/biome");
		const nestedPackageRoot = path.join(root, "packages/tool/node_modules/@biomejs/biome");
		for (const directory of [packageRoot, nestedPackageRoot]) {
			mkdirSync(path.join(directory, "bin"), { recursive: true });
			writeFileSync(path.join(directory, "package.json"), '{"name":"@biomejs/biome"}');
			writeFileSync(path.join(directory, "bin/biome"), "");
		}
		writeFileSync(path.join(root, "package.json"), '{"private":true}');

		expect(resolveRootBiomeEntrypoint(root)).toBe(
			realpathSync(path.join(packageRoot, "bin/biome")),
		);
		expect(
			createRequire(path.join(root, "packages/tool/package.json")).resolve(
				"@biomejs/biome/bin/biome",
			),
		).toBe(realpathSync(path.join(nestedPackageRoot, "bin/biome")));
	});
});

describe("Biome ratchet CLI", () => {
	it("requires an explicit base and parses committed or working-tree mode", () => {
		expect(() => parseArguments([])).toThrow("--base is required");
		expect(parseArguments(["--", "--base", "main", "--json"])).toEqual({
			base: "main",
			json: true,
			githubAnnotations: false,
		});
		expect(parseArguments(["--base", "main", "--head", "HEAD", "--github-annotations"])).toEqual({
			base: "main",
			head: "HEAD",
			json: false,
			githubAnnotations: true,
		});
		expect(parseArguments(["--base", "main", "--staged"])).toEqual({
			base: "main",
			json: false,
			githubAnnotations: false,
			staged: true,
		});
		expect(() => parseArguments(["--base", "main", "--head", "HEAD", "--staged"])).toThrow(
			"--staged cannot be combined with --head",
		);
	});

	it("emits bounded escaped GitHub annotations while retaining the full result", () => {
		const regressions = Array.from({ length: 12 }, (_, index) => ({
			...diagnostic("src/a.ts", index + 1, 16, `function ${index}`),
			description: `Regression ${index}%\nnext`,
		}));
		const annotations = formatGithubAnnotations({
			mode: "refs",
			base: "base",
			head: "head",
			changedFiles: 1,
			regressions,
			policyViolations: [{ kind: "coverage", message: "Policy changed", path: "biome.json" }],
			baseDiagnosticCount: 0,
			headDiagnosticCount: regressions.length,
		});

		expect(annotations.match(/::error /g)).toHaveLength(10);
		expect(annotations).toContain("file=src/a.ts,line=1");
		expect(annotations).toContain("Regression 0%25%0Anext");
		expect(annotations).toContain("4 additional Biome findings");
	});

	it("parses rename, addition, modification, and deletion status", () => {
		expect(parseNameStatus("R100\0old.ts\0new.ts\0A\0add.ts\0M\0same.ts\0D\0gone.ts\0")).toEqual([
			{ status: "renamed", beforePath: "old.ts", afterPath: "new.ts" },
			{ status: "added", afterPath: "add.ts" },
			{ status: "modified", beforePath: "same.ts", afterPath: "same.ts" },
			{ status: "deleted", beforePath: "gone.ts" },
		]);
	});

	it("caps human output without dropping JSON regressions", () => {
		const regressions = Array.from({ length: 12 }, (_, index) =>
			diagnostic("src/a.ts", index + 1, 16, `function ${index}`),
		);
		const result = {
			mode: "refs" as const,
			base: "a".repeat(40),
			head: "b".repeat(40),
			changedFiles: 1,
			regressions,
			policyViolations: [],
			baseDiagnosticCount: 0,
			headDiagnosticCount: 12,
		};

		expect(formatHumanResult(result)).toContain("…and 2 more regressions");
		expect(JSON.parse(JSON.stringify(result)).regressions).toHaveLength(12);
	});
});

describe("Biome ratchet CLI execution", () => {
	beforeEach(isolateFixtureGitConfig);
	afterEach(() => vi.unstubAllEnvs());

	it("finds a renamed remote's default branch and falls back to HEAD", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-ratchet-base-test-"));
		temporaryDirectories.push(root);
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
		execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
		writeFileSync(path.join(root, "base.ts"), "export const base = 1;\n");
		execFileSync("git", ["add", "."], { cwd: root });
		execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

		expect(await resolveAutomaticBaseReference(root)).toBe("HEAD");

		execFileSync("git", ["update-ref", "refs/remotes/upstream/main", head], { cwd: root });
		execFileSync(
			"git",
			["symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main"],
			{ cwd: root },
		);
		writeFileSync(path.join(root, "feature.ts"), "export const feature = 1;\n");
		execFileSync("git", ["add", "."], { cwd: root });
		execFileSync("git", ["commit", "-qm", "feature"], { cwd: root });

		expect(await resolveAutomaticBaseReference(root)).toBe(head);
	});

	it("checks the staged snapshot without including unstaged or untracked changes", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-ratchet-staged-test-"));
		temporaryDirectories.push(root);
		mkdirSync(path.join(root, "src"));
		writeFileSync(path.join(root, "biome.json"), config());
		writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
		writeFileSync(path.join(root, "src/staged.ts"), "export const staged = 1;\n");
		writeFileSync(path.join(root, "src/unstaged.ts"), "export const unstaged = 1;\n");
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
		execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
		execFileSync("git", ["add", "."], { cwd: root });
		execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
		writeFileSync(
			path.join(root, "src/staged.ts"),
			"export function staged() {\n  let value = 0;\n  value += 1;\n  value += 2;\n  value += 3;\n  value += 4;\n  value += 5;\n  return value;\n}\n",
		);
		execFileSync("git", ["add", "src/staged.ts"], { cwd: root });
		writeFileSync(path.join(root, "src/unstaged.ts"), "const unstaged: any = 1;\n");
		writeFileSync(path.join(root, "src/untracked.ts"), "const untracked: any = 1;\n");

		const result = await runRatchet(
			{ base: "auto", json: true, staged: true },
			{
				cwd: root,
				biomeEntrypoint: createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome"),
			},
		);

		expect(result.mode).toBe("staged");
		expect(result.changedFiles).toBe(1);
		expect(result.regressions).toHaveLength(1);
		expect(result.regressions[0]?.path).toBe("src/staged.ts");

		vi.stubEnv("GIT_INDEX_FILE", ".git/index");
		const fromCommitHook = await runRatchet(
			{ base: "auto", json: true, staged: true },
			{
				cwd: root,
				biomeEntrypoint: createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome"),
			},
		);
		expect(fromCommitHook.regressions[0]?.path).toBe("src/staged.ts");
	});

	it("includes an untracked maintained file and fails closed on missing refs or tool failure", async () => {
		const root = mkdtempSync(path.join(tmpdir(), "codemem-biome-ratchet-test-"));
		temporaryDirectories.push(root);
		mkdirSync(path.join(root, "src"));
		writeFileSync(path.join(root, "biome.json"), config());
		writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
		writeFileSync(path.join(root, "src/base.ts"), "export const base = 1;\n");
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.email", "fixture@example.test"], { cwd: root });
		execFileSync("git", ["config", "user.name", "Fixture"], { cwd: root });
		execFileSync("git", ["add", "biome.json", ".gitignore", "src/base.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
		writeFileSync(
			path.join(root, "src/untracked.ts"),
			"export function untracked() {\n  let value = 0;\n  value += 1;\n  value += 2;\n  value += 3;\n  value += 4;\n  value += 5;\n  return value;\n}\n",
		);
		const indexBefore = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
			cwd: root,
			encoding: "utf8",
		});
		const entrypoint = createRequire(import.meta.url).resolve("@biomejs/biome/bin/biome");

		const result = await runRatchet(
			{ base: "HEAD", json: true },
			{
				cwd: root,
				biomeEntrypoint: entrypoint,
				afterSnapshot: () => {
					writeFileSync(path.join(root, "src/late.ts"), "const late: any = 1;\n");
				},
			},
		);
		expect(result.changedFiles).toBe(1);
		expect(result.regressions).toHaveLength(1);
		expect(result.regressions[0]?.path).toBe("src/untracked.ts");
		expect(result.regressions.some((item) => item.path === "src/late.ts")).toBe(false);
		expect(
			execFileSync("git", ["diff", "--cached", "--name-only", "-z"], {
				cwd: root,
				encoding: "utf8",
			}),
		).toBe(indexBefore);
		await expect(runRatchet({ base: "missing", json: true }, { cwd: root })).rejects.toThrow();
		await expect(
			runRatchet(
				{ base: "HEAD", json: true },
				{ cwd: root, biomeEntrypoint: path.join(root, "missing-biome.js") },
			),
		).rejects.toThrow();
		expect(readFileSync(path.join(root, "src/untracked.ts"), "utf8")).toContain("untracked");
	});

	it("keeps the shared CLI and diagnostic modules free of OpenCode SDK imports", () => {
		for (const file of ["biome-ratchet.ts", "biome-ratchet-cli.ts", "lint-diagnostics.ts"]) {
			expect(readFileSync(path.join(import.meta.dirname, file), "utf8")).not.toContain("@opencode");
		}
	});
});
