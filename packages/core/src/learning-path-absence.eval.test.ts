import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { preparePathReplay } from "./learning-path-absence.eval.js";
import { createWorkflowRepository } from "./learning-workflow-fixtures.js";
import { estimateTokens } from "./pack.js";

const path = "packages/app/old.ts";
function trial(file = path) {
	const body = `Keep the existing decision.\n\n- ${file} exports the parser.`;
	const rendered = `[12] (decision) Parser\n${body}`;
	return {
		ordinary: `## Timeline\n${rendered}`,
		tokenBudget: 512,
		cutoff: "2026-02-01T00:00:00Z",
		source: { id: 12, rev: 1, body_text: body, updated_at: "2026-01-01T00:00:00Z" },
		selected: { id: 12, rev: 1, rendered },
	};
}
const directory = mkdtempSync(join(tmpdir(), "path-replay-"));
let repo: ReturnType<typeof createWorkflowRepository>;
let before: string;
let after: string;
let replay: NonNullable<ReturnType<typeof preparePathReplay>>;
beforeAll(() => {
	repo = createWorkflowRepository(directory);
	const { git, root } = repo;
	const initial = git("rev-parse", "HEAD");
	const blob = git("rev-parse", "HEAD:.github/workflows/ci.yml");
	const add = (mode: string, oid: string, file: string) =>
		git("update-index", "--add", "--cacheinfo", mode, oid, file);
	add("100644", blob, path);
	add("120000", blob, "packages/link");
	add("160000", initial, "packages/module");
	git("commit", "-qm", "Add parser and boundaries");
	before = git("rev-parse", "HEAD");
	git("update-index", "--force-remove", path);
	add("100644", blob, "packages/app/new.ts");
	git("commit", "-qm", "Move parser");
	after = git("rev-parse", "HEAD");
	const prepared = preparePathReplay(root, after);
	if (!prepared) throw new Error("Missing pinned tree");
	replay = prepared;
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("reports only the absent path at the pinned commit without displacing context", () => {
	const input = trial();
	expect(preparePathReplay(repo.root, before)?.(input)).toEqual({
		text: input.ordinary,
		paths: [],
	});
	const text = `${input.ordinary}\n\nCheckout [${after.slice(0, 12)}]: ${path} is absent from committed main.`;
	const tokenBudget = estimateTokens(text);
	expect(replay({ ...input, tokenBudget })).toEqual({ text, paths: [path] });
	expect(replay({ ...input, tokenBudget: tokenBudget - 1 })).toEqual({
		text: input.ordinary,
		paths: [],
	});
	expect(() => replay({ ...input, tokenBudget: 1 })).toThrow("Invalid replay budget");
});

test.each([
	"packages/link/x.ts",
	"packages/module/x.ts",
	"packages/app/new.ts",
	"packages/app/new.ts/x.ts",
	"packages/../app.ts",
	"packages//app.ts",
	"packages/./app.ts",
	"/packages/x.ts",
	"Previously packages/app/a.ts",
])("keeps ordinary recall for present, ambiguous or nonliteral path %s", (file) => {
	const input = trial(file);
	expect(replay(input)).toEqual({ text: input.ordinary, paths: [] });
});

test("requires the exact selected source, visible claim and pre-cutoff revision", () => {
	const input = trial();
	for (const selected of [
		{ ...input.selected, rev: 2 },
		{ ...input.selected, id: 3 },
		{ ...input.selected, rendered: "[12] (decision) Parser" },
	]) {
		expect(replay({ ...input, selected }).paths).toEqual([]);
	}
	expect(replay({ ...input, ordinary: "## Timeline\n" }).paths).toEqual([]);
	expect(replay({ ...input, cutoff: input.source.updated_at }).paths).toEqual([]);
});

test("does not treat missing history or a failed tree read as absence", () => {
	expect(preparePathReplay(repo.root, "HEAD")).toBeNull();
	expect(preparePathReplay(repo.root, "0".repeat(40))).toBeNull();
	expect(preparePathReplay(join(directory, "missing"), after)).toBeNull();
});

test("declines partial clones even when objects are available", () => {
	repo.git("config", "remote.origin.promisor", "true");
	try {
		expect(preparePathReplay(repo.root, after)).toBeNull();
	} finally {
		repo.git("config", "--unset", "remote.origin.promisor");
	}
});
