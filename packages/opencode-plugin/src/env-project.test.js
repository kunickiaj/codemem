import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { envProjectFor } from "../.opencode/lib/env-project.js";
import { addCallerToPooledMcpTools, CALLER_ARGUMENT } from "../.opencode/lib/pooled-mcp-caller.js";
import { __testUtils } from "../.opencode/lib/runtime.js";

const ROOT = "/work/greenhouse";
const env = { CODEMEM_PROJECT: "greenhouse" };

describe("envProjectFor", () => {
	it("applies CODEMEM_PROJECT in the folder the process started in", () => {
		expect(envProjectFor(ROOT, { env, root: ROOT })).toBe("greenhouse");
	});

	it("applies CODEMEM_PROJECT below that folder", () => {
		expect(envProjectFor(`${ROOT}/services/api`, { env, root: ROOT })).toBe("greenhouse");
	});

	it("ignores CODEMEM_PROJECT in a sibling folder", () => {
		expect(envProjectFor("/work/dotfiles", { env, root: ROOT })).toBeUndefined();
	});

	it("ignores CODEMEM_PROJECT in a folder whose name only starts with the start folder's", () => {
		expect(envProjectFor(`${ROOT}-docs`, { env, root: ROOT })).toBeUndefined();
	});

	it("ignores CODEMEM_PROJECT in a parent folder", () => {
		expect(envProjectFor("/work", { env, root: ROOT })).toBeUndefined();
	});

	it("applies CODEMEM_PROJECT to a session with no folder", () => {
		expect(envProjectFor(null, { env, root: ROOT })).toBe("greenhouse");
	});

	it("applies CODEMEM_PROJECT everywhere when the process started at the filesystem root", () => {
		expect(envProjectFor("/work/dotfiles", { env, root: "/" })).toBe("greenhouse");
	});
});

// OpenCode serves every folder from the process that started in one of them.
// direnv set CODEMEM_PROJECT for that one folder only.
describe("OpenCode sessions outside the folder OpenCode started in", () => {
	const folders = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
	});

	const checkoutOutsideStartFolder = (name) => {
		const parent = mkdtempSync(join(tmpdir(), "codemem-env-project-"));
		folders.push(parent);
		const folder = join(parent, name);
		mkdirSync(join(folder, ".git"), { recursive: true });
		return folder;
	};

	it("name the session after its own checkout", () => {
		vi.stubEnv("CODEMEM_PROJECT", "greenhouse");
		const folder = checkoutOutsideStartFolder("dotfiles");

		expect(__testUtils.resolveProjectName(null, folder)).toBe("dotfiles");
	});

	it("do not mark the name as chosen", () => {
		vi.stubEnv("CODEMEM_PROJECT", "greenhouse");
		const folder = checkoutOutsideStartFolder("dotfiles");

		expect(__testUtils.resolveProjectNameSource(folder)).toBeNull();
	});

	it("keep CODEMEM_PROJECT inside the start folder", () => {
		vi.stubEnv("CODEMEM_PROJECT", "greenhouse");

		expect(__testUtils.resolveProjectName(null, process.cwd())).toBe("greenhouse");
		expect(__testUtils.resolveProjectNameSource(process.cwd())).toBe("chosen");
	});

	it("do not send CODEMEM_PROJECT to a shared MCP server", async () => {
		vi.stubEnv("CODEMEM_PROJECT", "greenhouse");
		const folder = checkoutOutsideStartFolder("dotfiles");
		const tool = {
			id: "codemem_memory_remember",
			options: { namespace: "codemem" },
			input: { type: "object", properties: { [CALLER_ARGUMENT]: { type: "object" } } },
			execute: vi.fn(async (input) => input),
		};
		const original = tool.execute;
		const editor = { list: () => [tool], update: (_id, change) => change(tool) };

		addCallerToPooledMcpTools(editor, { directory: folder, nextSequence: () => "1" });
		await tool.execute({}, { sessionID: "s", id: "c" });

		expect(original.mock.calls[0][0][CALLER_ARGUMENT].env_project).toBeNull();
	});
});
