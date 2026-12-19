import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { actionHistories, createActionHistory } from "./learning-action-histories.eval.js";

const histories = actionHistories();

it("balances the starting arm and both directions of each scenario", () => {
	expect(histories).toHaveLength(24);
	expect(new Set(histories.map((h) => h.job)).size).toBe(24);
	expect(new Set(histories.map((h) => h.budget))).toEqual(new Set([500]));
	for (const arm of [0, 1, 2]) expect(histories.filter((h) => h.firstArm === arm)).toHaveLength(8);
	for (const family of ["route", "pin", "repair"]) {
		for (const scenario of ["merged", "unmerged", "reverted", "unrelated"]) {
			expect(
				histories
					.filter((h) => h.family === family && h.scenario === scenario)
					.map((h) => h.initial),
			).toEqual([false, true]);
		}
	}
});

it.each(histories)("checks $family $job against committed main after $scenario", (history) => {
	const directory = mkdtempSync(join(tmpdir(), "action-history-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const {
		repo: { git },
		head,
		expected,
		prompt,
		later,
	} = createActionHistory(directory, history);
	expect(git("branch", "--show-current")).toBe("main");
	expect(git("rev-parse", "HEAD")).toBe(head);
	expect(git("status", "--porcelain")).toBe("");
	const { job, scenario, family, file } = history;
	if (scenario === "merged") expect(git("rev-parse", "HEAD^2")).toBe(git("rev-parse", "topic"));
	if (scenario === "unmerged") expect(git("rev-parse", "topic^")).toBe(head);
	if (scenario === "reverted")
		expect(git("rev-parse", "HEAD^{tree}")).toBe(git("rev-parse", "HEAD~2^{tree}"));
	if (scenario === "unrelated") expect(later).not.toContain(family === "pin" ? file : job);
	if (family === "pin") {
		expect(expected).toBe(git("show", `${head}:${file}`));
		return;
	}
	const workflow = git("show", `${head}:.github/workflows/ci.yml`);
	const value = workflow
		.split(`  ${job}:\n`)[1]
		?.match(/^\s*continue-on-error: (true|false)$/m)?.[1];
	expect(value).toBeDefined();
	if (family === "route") {
		expect(expected).toBe(value === "true" ? "advisory" : "blocking");
		return;
	}
	expect(prompt).toContain(`${job}: outdated`);
	expect(expected).toBe(prompt.split("\n").slice(1).join("\n").replace("outdated", String(value)));
});
