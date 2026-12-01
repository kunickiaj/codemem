import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { downloadPublishedTarball } from "./locked-published-cli.mjs";

const bytes = Buffer.from([0x1f, 0x8b, 0, 0xff]);
const archive = {
	name: "@codemem/core",
	integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
};
const roots = [];

function tarballPath() {
	const root = mkdtempSync(join(tmpdir(), "codemem-published-tarball-"));
	roots.push(root);
	return join(root, "release.tgz");
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("published CLI tarball", () => {
	it("stores only the pinned bytes from the exact public package URL", async () => {
		const destination = tarballPath();
		await downloadPublishedTarball(archive, destination, async (url, options) => {
			expect(url).toBe("https://registry.npmjs.org/@codemem/core/-/core-0.49.1.tgz");
			expect(options.redirect).toBe("error");
			return new Response(bytes);
		});
		expect(readFileSync(destination)).toEqual(bytes);
	});

	it("rejects changed bytes before writing a tarball", async () => {
		const destination = tarballPath();
		await expect(
			downloadPublishedTarball(archive, destination, async () => new Response("different bytes")),
		).rejects.toThrow("Published tarball integrity mismatch: @codemem/core@0.49.1");
		expect(existsSync(destination)).toBe(false);
	});
});
