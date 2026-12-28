import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

/*
 * A transfer window records the Space's membership number and not the two devices'. Before
 * anything writes a window or turns the permission route on, record both devices' numbers in it,
 * and compare them when the window is read and when a permit is acquired: an approval must stop
 * counting once either device has been turned off and on. Then update the lists below.
 */

const packages = join(import.meta.dirname, "../..");
const isTest = (path: string) => /(\.test\.|test-(harness|fixtures?|schema)|harness)/.test(path);

function sources() {
	return readdirSync(packages).flatMap((name) =>
		["src", "migrations"].flatMap((folder) => {
			const root = join(packages, name, folder);
			let files: string[];
			try {
				files = readdirSync(root, { recursive: true, encoding: "utf8" });
			} catch {
				return [];
			}
			return files
				.filter((file) => /\.(tsx?|sql)$/.test(file) && !isTest(file))
				.map((file) => join(root, file))
				.map((path) => ({ path: relative(packages, path), text: readFileSync(path, "utf8") }));
		}),
	);
}

function countByFile(pattern: RegExp) {
	const found: Record<string, number> = {};
	for (const { path, text } of sources()) {
		const count = [...text.matchAll(pattern)].length;
		if (count > 0) found[path] = count;
	}
	return found;
}

const WINDOW_WRITE =
	/\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE)\s+(?:main\.)?["`]?coordinator_managed_transfer_windows\b/giu;

it("has no code that writes a transfer window", () => {
	expect(countByFile(WINDOW_WRITE)).toEqual({});
});

it("only passes the permission route's option along, so nothing turns the route on", () => {
	const route = /\bmanagedTransfers\b|\bregisterManagedTransferPermissionRoute\b/gu;

	expect(countByFile(route)).toEqual({
		"core/src/better-sqlite-coordinator-runtime.ts": 4,
		"core/src/coordinator-api.ts": 4,
		"core/src/coordinator-managed-transfer-permission.ts": 1,
		"core/src/d1-coordinator-runtime.ts": 4,
	});
});
