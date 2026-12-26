import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const packages = join(import.meta.dirname, "../..");
const isTest = (path: string) => /(\.test\.|test-(harness|fixture|setup)|fixtures?\.)/.test(path);

/** Source files of every package, without tests and test support. */
function productionSources() {
	return readdirSync(packages).flatMap((name) => {
		const src = join(packages, name, "src");
		let files: string[];
		try {
			files = readdirSync(src, { recursive: true, encoding: "utf8" });
		} catch {
			return [];
		}
		return files
			.filter((file) => /\.[jt]sx?$/.test(file) && !isTest(file))
			.map((file) => join(src, file))
			.map((path) => ({ path: relative(packages, path), text: readFileSync(path, "utf8") }));
	});
}

const WRITE =
	/\b(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?)\s+(?:main\.)?["`]?enrolled_devices\b([^`]*)/gi;

/**
 * The statements that can leave an enrollment enabled: every insert, because `enabled`
 * defaults to 1, and every update that assigns the column.
 */
function enablingWrites() {
	const found: Record<string, string[]> = {};
	for (const { path, text } of productionSources()) {
		const writes = [...text.matchAll(WRITE)]
			.map(([, verb = "", rest = ""]) => ({ verb: verb.replace(/\s+/g, " "), rest }))
			.filter(
				({ verb, rest }) =>
					!/^UPDATE/i.test(verb) || /\benabled\s*=/i.test(rest.split(/\bWHERE\b/i)[0] ?? ""),
			);
		if (writes.length > 0) found[path] = writes.map(({ verb }) => verb).sort();
	}
	return found;
}

/**
 * Only the admin enable action, `setDeviceEnabled`, turns a device on. Before adding a
 * statement here, make sure that it refuses a device or a key that is turned off in the group.
 * Most carry `NOT` of `disabledEnrollment`. A rejoin leaves such a group out of its
 * destinations, and an owner enrollment refuses any device or key that is already enrolled.
 */
it("lists every statement that can write an enabled enrollment", () => {
	expect(enablingWrites()).toEqual({
		// The recipient invitation, and setDeviceEnabled when it turns a device off.
		"core/src/better-sqlite-coordinator-store.ts": ["INSERT INTO", "UPDATE", "UPDATE"],
		"core/src/coordinator-device-rejoin-finalize.ts": ["INSERT INTO"],
		// Direct enrollment, with its key text change, and the admin enable action.
		"core/src/coordinator-legacy-device-ownership.ts": [
			"INSERT INTO",
			"UPDATE",
			"UPDATE",
			"UPDATE",
		],
		"core/src/coordinator-owner-enrollment-commit.ts": ["INSERT INTO"],
		// Recipient and Project invitations, join approval, and setDeviceEnabled when it turns a
		// device off.
		"core/src/d1-coordinator-store.ts": [
			"INSERT INTO",
			"INSERT INTO",
			"INSERT INTO",
			"UPDATE",
			"UPDATE",
			"UPDATE",
			"UPDATE",
		],
	});
});
