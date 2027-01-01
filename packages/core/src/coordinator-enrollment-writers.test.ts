import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const packages = join(import.meta.dirname, "../..");
const isTest = (path: string) => /(\.test\.|test-(harness|fixture|setup)|fixtures?\.)/.test(path);

/** Source files and SQL migrations of every package, without tests and test support. */
function productionSources() {
	return readdirSync(packages).flatMap((name) =>
		["src", "migrations", "schema.sql"]
			.flatMap((entry) => filesUnder(join(packages, name, entry)))
			.filter((path) => /\.([jt]sx?|sql)$/.test(path) && !isTest(path))
			.map((path) => ({ path: relative(packages, path), text: readFileSync(path, "utf8") })),
	);
}

function filesUnder(path: string): string[] {
	const stat = statSync(path, { throwIfNoEntry: false });
	if (!stat?.isDirectory()) return stat ? [path] : [];
	return readdirSync(path, { recursive: true, encoding: "utf8" }).map((file) => join(path, file));
}

// SQLite accepts a name bare, in brackets, or in any kind of quotes.
const quoted = (name: string) => String.raw`\\?["'\x60[]?${name}\b\\?["'\x60\]]?`;
const VERB = String.raw`INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?`;
// The rest of the statement ends at a semicolon or at the end of a template string.
const REST = "((?:\\\\`|[^`;])*)";
const WRITE = new RegExp(
	String.raw`\b(${VERB})\s+(?:${quoted("main")}\s*\.\s*)?${quoted("enrolled_devices")}${REST}`,
	"gi",
);

/** An UPDATE up to its own WHERE clause, past any WHERE inside parentheses. */
function assignments(rest: string) {
	let depth = 0;
	for (const { 0: token, index } of rest.matchAll(/[()]|\bWHERE\b/gi)) {
		if (token === "(") depth += 1;
		else if (token === ")") depth -= 1;
		else if (depth === 0) return rest.slice(0, index);
	}
	return rest;
}

/**
 * The statements that can leave an enrollment enabled: every insert, because `enabled`
 * defaults to 1, and every update that names the column before its WHERE clause.
 */
function enablingVerbs(text: string) {
	return [...text.matchAll(WRITE)]
		.filter(
			([, verb = "", rest = ""]) =>
				!/^UPDATE/i.test(verb) || /\benabled\b/i.test(assignments(rest)),
		)
		.map(([, verb = ""]) => verb.replace(/\s+/g, " "))
		.sort();
}

function enablingWrites() {
	return Object.fromEntries(
		productionSources()
			.map(({ path, text }) => [path, enablingVerbs(text)] as const)
			.filter(([, verbs]) => verbs.length > 0),
	);
}

it.each([
	"UPDATE enrolled_devices SET enabled = 1 WHERE device_id = ?",
	"UPDATE [enrolled_devices] SET enabled = 1",
	'UPDATE "main"."enrolled_devices" SET "enabled" = 1',
	"UPDATE \\`enrolled_devices\\` SET \\`enabled\\` = 1",
	"UPDATE main.enrolled_devices SET (key_id, enabled) = (?, 1)",
	"UPDATE enrolled_devices SET key_id = (SELECT k FROM t WHERE t.id = 1), enabled = 1 WHERE 1",
	"INSERT OR REPLACE INTO [enrolled_devices] VALUES (?)",
	"CREATE TRIGGER t AFTER INSERT ON groups BEGIN UPDATE enrolled_devices SET enabled = 1; END",
])("recognizes %s", (sql) => {
	expect(enablingVerbs(sql)).toHaveLength(1);
});

it("does not count an update that only reads the column", () => {
	expect(enablingVerbs("UPDATE enrolled_devices SET key_id = ? WHERE enabled = 1")).toEqual([]);
});

// A statement built from a table name in a variable would not be recognized above.
it("lists every file that holds the table name as a value", () => {
	const named = productionSources().filter(({ path, text }) => {
		return !path.endsWith(".sql") && /(["'`])(main\.)?enrolled_devices\1/.test(text);
	});
	expect(named.map(({ path }) => path)).toEqual([
		// Checks the table's layout.
		"core/src/coordinator-device-removal.ts",
		// Reads existing enrollments and key history when planning an invitation.
		"core/src/coordinator-first-time-invitation-checks.ts",
	]);
});

/**
 * Only the admin enable action, `setDeviceEnabled`, turns a device on. Before adding a
 * statement here, make sure that it refuses a device or a key that is turned off in the group.
 * Most carry `NOT` of `disabledEnrollment`. A rejoin leaves such a group out of its
 * destinations, and an owner enrollment refuses any device or key that is already enrolled.
 *
 * It must also ask `coordinator-restored-access.ts` in its own transaction or batch, so that it
 * can't bring access back in a frozen or adopted group. Add its action to `RESTORING_CHANGES`
 * in that file's test harness. Rejoin and owner enrollment have their own tests.
 *
 * In an adopted group a Team may admit the device, so the caller also calls
 * `grantAccessAfterEvent` once the write is stored. Owner enrollment, rejoin and
 * `setDeviceEnabled` do. The others need no call, because they refuse a device or a key with an
 * ownership record, and a Team admits no device without one:
 * - direct enrollment, also when it changes the text of the key
 * - every kind of invitation, and the approval of a join request
 *
 * The completion of a first-time Team invitation follows these rules through the guards of its
 * plan, in the same batch. They refuse a device or key that is turned off in the group, and any
 * membership that enrolling would bring back. It adds exactly the reviewed memberships itself.
 */
it("lists every statement that can write an enabled enrollment", () => {
	expect(enablingWrites()).toEqual({
		// The recipient invitation, and setDeviceEnabled when it turns a device off.
		"core/src/better-sqlite-coordinator-store.ts": ["INSERT INTO", "UPDATE", "UPDATE"],
		"core/src/coordinator-device-rejoin-finalize.ts": ["INSERT INTO"],
		"core/src/coordinator-first-time-invitation-completion-writes.ts": ["INSERT INTO"],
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
