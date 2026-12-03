import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { resolveHookProject } from "./claude-hooks.js";

it("infers a hook's project from Git origin before the payload label", () => {
	const dir = mkdtempSync(join(tmpdir(), "codemem-hook-project-"));
	try {
		vi.stubEnv("CODEMEM_PROJECT", undefined);
		const repo = join(dir, "main");
		mkdirSync(join(repo, ".git"), { recursive: true });
		writeFileSync(
			join(repo, ".git", "config"),
			'[remote "origin"]\n\turl = git@example.test:acme/remote-project.git\n',
		);
		expect(resolveHookProject(repo, "payload-project")).toBe("remote-project");
	} finally {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	}
});
