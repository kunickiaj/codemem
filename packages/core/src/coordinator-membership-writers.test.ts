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
			.filter((file) => file.endsWith(".ts") && !isTest(file))
			.map((file) => join(src, file))
			.map((path) => ({ path: relative(packages, path), text: readFileSync(path, "utf8") }));
	});
}

function matches(pattern: RegExp) {
	const found: Record<string, string[]> = {};
	for (const { path, text } of productionSources()) {
		const verbs = [...text.matchAll(pattern)].map(([, verb = ""]) => verb.replace(/\s+/g, " "));
		if (verbs.length > 0) found[path] = verbs;
	}
	return found;
}

/**
 * Each of these decides who can read a Space. Before adding one, make sure that it respects a
 * managed Space, and that only an admin who names the device makes a revoked membership active again.
 */
it("lists every statement that writes a Space membership", () => {
	const writes =
		/\b(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["`]?coordinator_scope_memberships\b/gi;
	expect(matches(writes)).toEqual({
		"core/src/better-sqlite-coordinator-store.ts": ["UPDATE"],
		"core/src/coordinator-device-removal-dependents.ts": ["UPDATE"],
		// Raises the epoch of active memberships, and changes nobody's access.
		"core/src/coordinator-legacy-device-ownership.ts": ["UPDATE"],
		"core/src/coordinator-membership-enrollment.ts": ["INSERT INTO"],
		"core/src/coordinator-project-move-commit.ts": ["INSERT INTO"],
		// Sets only the coordinator ID. It refuses a managed or frozen group, and a member who would become current.
		"core/src/coordinator-space-coordinator-id.ts": ["UPDATE"],
		// Makes an ended membership active again. Only the first UPDATE of the next file does that too.
		// The first UPDATE is for the devices that an admin's save names. The second ends memberships.
		"core/src/coordinator-space-membership-write.ts": ["UPDATE", "UPDATE", "INSERT INTO"],
		"core/src/d1-coordinator-store.ts": ["UPDATE"],
	});
});

/**
 * An admin may later give a Space back after an exclusion or a missing review was undone, so every
 * ending has to say why it happened. Before adding a statement, say here what it stores:
 * - audience and roster edits, and the removal of a person from a Team: `reasons`, one for each
 *   entry that still names the device. The list is empty when none does
 * - a block: `reasons` too, which are all `device_refused`, and `blockedDeviceId`
 * - an adoption: `adoptionReason` and the Teams that gave it. It has no `reasons`, so nothing takes it
 *   for an ending that can be undone
 * - the removal of a device, and a direct revoke by an admin: the `actorType` of the request. A
 *   direct revoke of a membership that has already ended is stored too
 */
it("lists every statement that records why a membership ended", () => {
	const writes = /\b(INSERT\s+INTO)\s+(?:main\.)?coordinator_scope_membership_effect_receipts\b/gi;
	expect(matches(writes)).toEqual({
		"core/src/better-sqlite-coordinator-store.ts": ["INSERT INTO"],
		"core/src/coordinator-device-block-access.ts": ["INSERT INTO"],
		"core/src/coordinator-device-removal-dependents.ts": ["INSERT INTO"],
		"core/src/coordinator-group-adoption-write.ts": ["INSERT INTO"],
		// Records only that a membership is active again.
		"core/src/coordinator-space-membership-write.ts": ["INSERT INTO"],
		"core/src/coordinator-team-member-removal-access.ts": ["INSERT INTO"],
		"core/src/d1-coordinator-store.ts": ["INSERT INTO", "INSERT INTO", "INSERT INTO"],
	});
});

/** A roster decides who gets every Space that names the Team, so only a reviewed edit writes one. */
it("lists every statement that writes a Team roster", () => {
	const writes =
		/\b(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["`]?coordinator_team(?:s|_members|_device_choices)\b/gi;
	expect(matches(writes)).toEqual({
		"core/src/coordinator-group-adoption-write.ts": ["INSERT INTO", "INSERT INTO", "INSERT INTO"],
		"core/src/coordinator-team-roster-commit.ts": [
			"INSERT INTO",
			"DELETE FROM",
			"DELETE FROM",
			"INSERT INTO",
			"INSERT INTO",
		],
	});
});

/**
 * An edit that takes a Team out of a Space stores a denial for each device the Team denies. A new
 * statement that ends an entry, a Team or its group binding has to do the same.
 */
it("lists every statement that can take a Team out of a Space", () => {
	const verbs = String.raw`(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)`;
	const on = (tables: string, verb = verbs) =>
		new RegExp(String.raw`\b${verb}\s+(?:main\.)?["\`]?(?:${tables})\b`, "gi");
	expect(
		matches(on("coordinator_space_audience_entries|coordinator_space_device_denials")),
	).toEqual({
		"core/src/coordinator-group-adoption-write.ts": ["INSERT INTO", "INSERT INTO"],
		"core/src/coordinator-space-audience-commit.ts": ["INSERT INTO", "DELETE FROM", "INSERT INTO"],
	});
	const ended = "coordinator_teams|coordinator_team_group_bindings|coordinator_managed_scopes";
	expect(matches(on(ended, String.raw`(DELETE\s+FROM|REPLACE\s+INTO)`))).toEqual({});
});

/**
 * A Team that takes reviewed devices only starts to refuse a device when the device gets a person
 * on its roster. No edit runs then, so a removal of that person has to expect the membership.
 *
 * A Team can also start to admit the device. So whoever writes an ownership record calls
 * `grantAccessAfterEvent` once it is stored. A person on the enrollment alone admits nothing.
 *
 * The completion of a first-time Team invitation doesn't call it. Its person is new, so only the
 * invited Team can admit the device, and it writes what the admin reviewed for that Team.
 */
it("lists every statement that gives an enrolled device a person", () => {
	const owns = /\b(INSERT\s+INTO)\s+(?:main\.)?coordinator_device_ownership_bindings\b/gi;
	const labels =
		/\b(UPDATE)\s+(?:main\.)?enrolled_devices\s+SET\s(?:(?!\bWHERE\b)[^`;])*?\bidentity_id\s*=/gi;
	expect(matches(owns)).toEqual({
		"core/src/coordinator-device-claim-binding-reuse.ts": ["INSERT INTO"],
		"core/src/coordinator-device-claim-binding-sql.ts": ["INSERT INTO", "INSERT INTO"],
		"core/src/coordinator-device-rebind-commit.ts": ["INSERT INTO"],
		"core/src/coordinator-first-time-invitation-completion-writes.ts": ["INSERT INTO"],
		"core/src/coordinator-owner-enrollment-commit.ts": ["INSERT INTO"],
	});
	expect(matches(labels)).toEqual({
		"core/src/better-sqlite-coordinator-store.ts": ["UPDATE", "UPDATE", "UPDATE"],
		"core/src/coordinator-device-claim-binding-reuse.ts": ["UPDATE"],
		"core/src/coordinator-device-claim-binding-sql.ts": ["UPDATE"],
		"core/src/coordinator-device-rebind-commit.ts": ["UPDATE"],
		"core/src/coordinator-first-time-invitation-completion-writes.ts": ["UPDATE"],
		"core/src/coordinator-legacy-device-ownership.ts": ["UPDATE", "UPDATE"],
		"core/src/d1-coordinator-store.ts": ["UPDATE", "UPDATE", "UPDATE", "UPDATE"],
	});
});

/** An event that can make a Team admit a device. It adds nothing in the event's own write. */
it("lists every call that adds access after an event", () => {
	expect(matches(/\b(await grantAccessAfterEvent)\(/g)).toEqual({
		// Turning a device on.
		"core/src/better-sqlite-coordinator-store.ts": ["await grantAccessAfterEvent"],
		"core/src/d1-coordinator-store.ts": ["await grantAccessAfterEvent"],
		// The first ownership record, with the first account link or during device setup.
		"core/src/coordinator-auth-link.ts": ["await grantAccessAfterEvent"],
		"core/src/coordinator-device-claim-binding.ts": ["await grantAccessAfterEvent"],
		"core/src/coordinator-device-rebind-commit.ts": ["await grantAccessAfterEvent"],
		"core/src/coordinator-device-rejoin-finalize.ts": ["await grantAccessAfterEvent"],
		"core/src/coordinator-owner-enrollment-commit.ts": ["await grantAccessAfterEvent"],
	});
});

it("leaves the managed transfer route off in every production coordinator", () => {
	expect(matches(/\b(managedTransfers)\s*:\s*\{/g)).toEqual({});
});
