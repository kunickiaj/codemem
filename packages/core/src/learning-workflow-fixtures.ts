import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createWorkflowRepository(
	directory: string,
	job = "shards",
	initial = "true",
	advisory = "advisory",
) {
	const root = realpathSync(mkdtempSync(join(directory, "repo-")));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH,
				HOME: directory,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_NAME: "Fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.invalid",
				GIT_COMMITTER_NAME: "Fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.invalid",
			},
		}).trim();
	git("init", "--quiet", "--initial-branch=main");
	mkdirSync(join(root, ".github", "workflows"), { recursive: true });
	const file = ".github/workflows/ci.yml";
	function commit(value: string) {
		writeFileSync(
			join(root, file),
			`on: push
jobs:
  ${job}:
    runs-on: ubuntu-latest
    continue-on-error: ${value}
    steps: [{run: echo}]
  ${advisory}:
    runs-on: ubuntu-latest
    continue-on-error: true
    steps: [{run: echo}]
`,
		);
		git("add", file);
		git("commit", "-qm", "Update job setting");
	}
	commit(initial);
	return { root, git, commit };
}
