import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import setup, { TEST_TEMP_ROOT } from "./test-temp-root.js";

afterEach(() => vi.unstubAllEnvs());

describe("the temporary directory of a test run", () => {
	it("holds what this run makes", () => {
		expect(tmpdir()).toBe(process.env[TEST_TEMP_ROOT]);
	});

	it("is removed with everything a test left in it, and TMPDIR is restored", () => {
		const outer = tmpdir();
		vi.stubEnv(TEST_TEMP_ROOT, "");
		const teardown = setup();
		const root = tmpdir();
		const left = mkdtempSync(join(root, "left-"));
		writeFileSync(join(left, "file"), "kept until the run ends");

		teardown?.();

		expect(existsSync(root)).toBe(false);
		expect(tmpdir()).toBe(outer);
	});

	it("is shared by the further projects of a run", () => {
		expect(setup()).toBeUndefined();
	});
});
