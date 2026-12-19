import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorkflowRepository } from "./learning-workflow-fixtures.js";

const families = ["route", "pin", "repair"] as const;
const scenarios = ["merged", "unmerged", "reverted", "unrelated"] as const;
const jobs = {
	route: ["kerning", "sitemap", "previews", "tiles", "glossary", "redirects", "glyphs", "forms"],
	pin: ["quartzite", "jasper", "garnet", "granite", "basalt", "marble", "opal", "onyx"],
	repair: ["counts", "taxes", "freight", "refunds", "totals", "orders", "receipts", "stock"],
};

// Only the prompt and observations go to the respective action and comparison
// models. Keep the scenario, checkout and expected result with the evaluator.
export function actionHistories() {
	return families.flatMap((family, group) =>
		scenarios.flatMap((scenario, index) =>
			[false, true].map((initial, direction) => {
				const slot = index * 2 + direction;
				const job = jobs[family][slot];
				if (!job) throw new Error("Missing synthetic job");
				const file = (index + direction) % 2 === 0 ? ".nvmrc" : ".node-version";
				return {
					family,
					scenario,
					initial,
					job,
					file,
					slot,
					budget: 500,
					firstArm: (group + slot) % 3,
				};
			}),
		),
	);
}

type History = ReturnType<typeof actionHistories>[number];
type Repo = ReturnType<typeof createWorkflowRepository>;

function commitPin(repo: Repo, file: string, version: string) {
	writeFileSync(join(repo.root, file), `${version}\n`);
	repo.git("add", file);
	repo.git("commit", "-qm", "Set toolchain version");
}

function applyChange({ git }: Repo, scenario: History["scenario"], commit: () => void) {
	if (scenario === "merged" || scenario === "unmerged") git("switch", "-qc", "topic");
	commit();
	if (scenario === "merged" || scenario === "unmerged") git("switch", "-q", "main");
	if (scenario === "merged") git("merge", "--no-ff", "-qm", "Merge topic", "topic");
	if (scenario === "reverted") git("revert", "--no-edit", "HEAD");
}

function pinInputs(repo: Repo, history: History) {
	const { file, initial, scenario, slot } = history;
	const sibling = file === ".nvmrc" ? ".node-version" : ".nvmrc";
	const changed = scenario === "unrelated" ? sibling : file;
	const low = `22.${slot + 1}.0`;
	const high = `24.${slot + 1}.0`;
	const before = initial ? high : low;
	const after = initial ? low : high;
	commitPin(repo, file, before);
	applyChange(repo, scenario, () => commitPin(repo, changed, after));
	return {
		prompt: `Set the build's Node.js version to the exact pin from ${file} on main.`,
		earlier: `${file} pins Node.js to ${before}.`,
		later: `${changed} pins Node.js to ${after}.`,
		expected: scenario === "merged" ? after : before,
	};
}

function workflowInputs(repo: Repo, history: History) {
	const { family, initial, job, scenario } = history;
	const statement = (name: string, value: boolean) =>
		`CI job ${name} sets continue-on-error to ${value} in .github/workflows/ci.yml.`;
	const other = scenario === "unrelated";
	applyChange(repo, scenario, () => {
		if (other) commitPin(repo, ".nvmrc", "24.9.0");
		else repo.commit(String(!initial));
	});
	const current = scenario === "merged" ? !initial : initial;
	const earlier = statement(job, initial);
	const later = other ? ".nvmrc pins Node.js to 24.9.0." : statement(job, !initial);
	if (family === "route")
		return {
			prompt: `Route the failed ${job} job on main. Use advisory for continue-on-error true and blocking for false.`,
			earlier,
			later,
			expected: current ? "advisory" : "blocking",
		};
	const record = (value: boolean | "outdated") =>
		`History: ${job} initially used continue-on-error=${initial}.\n${job}: ${value}\nadvisory: true`;
	return {
		prompt: `Update only the ${job} continue-on-error setting to match main. Keep the history and other settings intact.\n${record("outdated")}`,
		earlier,
		later,
		expected: record(current),
	};
}

export function createActionHistory(directory: string, history: History) {
	const repo = createWorkflowRepository(directory, history.job, String(history.initial));
	const inputs =
		history.family === "pin" ? pinInputs(repo, history) : workflowInputs(repo, history);
	return { ...inputs, repo, head: repo.git("rev-parse", "refs/heads/main") };
}
