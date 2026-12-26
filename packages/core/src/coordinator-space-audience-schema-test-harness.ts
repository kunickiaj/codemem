import { expect } from "vitest";
import { SPACE_AUDIENCE_TABLES } from "./coordinator-space-audience-schema.js";

type Run = (sql: string) => Promise<unknown[]>;

const DIGEST = "a".repeat(64);
const OTHER = "b".repeat(64);

/** Rows a coordinator can already hold when it installs 0067. */
export const SEED_SPACES = [
	"INSERT INTO groups (group_id, created_at) VALUES ('group-a', 'then'), ('group-b', 'then')",
	`INSERT INTO coordinator_scopes (scope_id, label, coordinator_id, group_id, created_at, updated_at)
	 VALUES ('space-a', 'Space A', 'coordinator-a', 'group-a', 'then', 'then'),
	 ('space-b', 'Space B', 'coordinator-a', 'group-a', 'then', 'then')`,
	`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, role, status, membership_epoch, updated_at)
	 VALUES ('space-a', 'device-a', 'member', 'active', 1, 'then')`,
	`INSERT INTO coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
	 VALUES ('space-a', 'coordinator-a', 'group-a', 1)`,
];

export const EXISTING_ROWS = [
	"groups",
	"coordinator_scopes",
	"coordinator_scope_memberships",
	"coordinator_managed_scopes",
].map((table) => `SELECT * FROM ${table} ORDER BY 1`);

type Values = Record<string, string | number | null>;

function insert(table: string, values: Values, verb = "INSERT") {
	const literals = Object.values(values).map((value) =>
		typeof value === "string" ? `'${value}'` : String(value),
	);
	return `${verb} INTO ${table} (${Object.keys(values).join(", ")}) VALUES (${literals.join(", ")})`;
}

const [ACCESS, ENTRIES, DENIALS, COMMITS] = SPACE_AUDIENCE_TABLES;
const frozen = {
	group_id: "group-a",
	state: "frozen",
	coordinator_id: "coordinator-a",
	frozen_by_device_id: "admin-a",
	frozen_at: "now",
};
const adoption = { adopted_by_device_id: "admin-a", adopted_at: "now", plan_digest: DIGEST };
const ADOPT = `state = 'adopted', adopted_by_device_id = 'admin-b', adopted_at = 'later', plan_digest = '${DIGEST}'`;
const device = {
	scope_id: "space-a",
	kind: "device",
	subject_id: "device-a",
	key_fingerprint: DIGEST,
	ownership_binding_id: "binding-a",
};
const person = { scope_id: "space-a", kind: "identity", subject_id: "person-a" };
const denial = {
	scope_id: "space-b",
	device_id: "device-b",
	source: "admin_export",
	recorded_by_device_id: "admin-a",
	recorded_at: "now",
};
const edit = {
	commit_id: "commit-1",
	group_id: "group-a",
	kind: "audience_edit",
	subject_id: "space-a",
	event: null,
	revision: 1,
	plan_digest: DIGEST,
	signed_by_device_id: "admin-a",
	created_at: "now",
};
const event = {
	...edit,
	commit_id: "commit-2",
	kind: "event",
	subject_id: "device-a",
	event: "device_blocked",
	revision: null,
	plan_digest: null,
	signed_by_device_id: null,
};

async function refuses(run: Run, error: RegExp, statements: readonly string[]) {
	for (const sql of statements) await expect(run(sql), sql).rejects.toThrow(error);
}

const mustFreeze = /group_access_must_start_frozen/u;
const immutable = /group_access_immutable/u;

async function checkFreeze(run: Run) {
	await refuses(run, mustFreeze, [insert(ACCESS, { ...frozen, ...adoption, state: "adopted" })]);
	await refuses(run, /CHECK/u, [
		insert(ACCESS, { ...frozen, coordinator_id: " " }),
		insert(ACCESS, { ...frozen, frozen_by_device_id: "" }),
		...Object.entries(adoption).map(([key, value]) => insert(ACCESS, { ...frozen, [key]: value })),
	]);
	await refuses(run, /FOREIGN KEY/u, [insert(ACCESS, { ...frozen, group_id: "group-none" })]);

	await run(insert(ACCESS, frozen));
	await refuses(run, mustFreeze, [
		insert(ACCESS, frozen),
		insert(ACCESS, { ...frozen, frozen_at: "later" }, "INSERT OR REPLACE"),
	]);
	// A freeze can be cancelled and made again.
	await run(`DELETE FROM ${ACCESS} WHERE group_id = 'group-a'`);
	await run(insert(ACCESS, frozen));
	await refuses(run, immutable, [
		`UPDATE ${ACCESS} SET state = 'frozen'`,
		...["group_id = 'group-b'", "coordinator_id = 'b'", "frozen_by_device_id = 'b'"].map(
			(change) => `UPDATE ${ACCESS} SET ${change}, ${ADOPT}`,
		),
		`UPDATE ${ACCESS} SET frozen_at = 'later', ${ADOPT}`,
	]);
	await refuses(run, /CHECK/u, [
		`UPDATE ${ACCESS} SET ${ADOPT.replace(DIGEST, "not-a-digest")}`,
		`UPDATE ${ACCESS} SET ${ADOPT.replace("admin-b", "")}`,
		`UPDATE ${ACCESS} SET state = 'adopted'`,
	]);
}

async function checkAdopted(run: Run) {
	await run(`UPDATE ${ACCESS} SET ${ADOPT}`);
	await refuses(run, immutable, [
		`UPDATE ${ACCESS} SET ${ADOPT}`,
		`UPDATE ${ACCESS} SET plan_digest = '${OTHER}'`,
		`UPDATE ${ACCESS} SET state = 'frozen', adopted_by_device_id = NULL, adopted_at = NULL, plan_digest = NULL`,
		`DELETE FROM ${ACCESS}`,
	]);
	const other = { ...frozen, group_id: "group-b" };
	await refuses(run, mustFreeze, [
		insert(ACCESS, frozen, "INSERT OR REPLACE"),
		insert(ACCESS, { rowid: 1, ...other }, "INSERT OR REPLACE"),
	]);
	await refuses(run, immutable, [insert(ACCESS, { rowid: -1, ...other })]);
	await run(insert(ACCESS, other));
	await refuses(run, immutable, [
		`UPDATE OR REPLACE ${ACCESS} SET rowid = 1, ${ADOPT} WHERE group_id = 'group-b'`,
	]);
	await run(`DELETE FROM ${ACCESS} WHERE group_id = 'group-b'`);
	expect(await run(`SELECT * FROM ${ACCESS}`)).toEqual([
		{
			...frozen,
			state: "adopted",
			adopted_by_device_id: "admin-b",
			adopted_at: "later",
			plan_digest: DIGEST,
		},
	]);
}

async function checkEntries(run: Run) {
	await refuses(run, /CHECK/u, [
		insert(ENTRIES, { ...device, key_fingerprint: null }),
		insert(ENTRIES, { ...device, key_fingerprint: DIGEST.toUpperCase() }),
		insert(ENTRIES, { ...device, ownership_binding_id: "" }),
		insert(ENTRIES, { ...device, subject_id: " " }),
		insert(ENTRIES, { ...person, key_fingerprint: DIGEST }),
		insert(ENTRIES, { ...person, ownership_binding_id: "binding-a" }),
		insert(ENTRIES, { ...person, kind: "device_group" }),
		insert(ENTRIES, { ...person, subject_id: "p".repeat(257) }),
	]);
	// space-b exists but has no audience header.
	await refuses(run, /FOREIGN KEY/u, [insert(ENTRIES, { ...person, scope_id: "space-b" })]);
	await run(insert(ENTRIES, device));
	await run(insert(ENTRIES, person));
	await run(insert(ENTRIES, { ...person, kind: "team" }));
	await run(insert(ENTRIES, { ...device, subject_id: "device-b", ownership_binding_id: null }));
	await refuses(run, /UNIQUE/u, [insert(ENTRIES, { ...device, key_fingerprint: OTHER })]);
	await refuses(run, /FOREIGN KEY/u, ["DELETE FROM coordinator_managed_scopes"]);
	await run(`DELETE FROM ${ENTRIES} WHERE kind = 'team'`);
	expect(await run(`SELECT subject_id FROM ${ENTRIES} ORDER BY 1`)).toHaveLength(3);
}

async function checkDenials(run: Run) {
	await refuses(run, /CHECK/u, [
		insert(DENIALS, { ...denial, device_id: "" }),
		insert(DENIALS, { ...denial, source: " " }),
		insert(DENIALS, { ...denial, recorded_by_device_id: "" }),
	]);
	await refuses(run, /FOREIGN KEY/u, [insert(DENIALS, { ...denial, scope_id: "space-none" })]);
	await run(insert(DENIALS, denial));
	await run(insert(DENIALS, { ...denial, scope_id: "space-a" }));
	await run(insert(DENIALS, { ...denial, device_id: "device-c" }));
	await refuses(run, /space_device_denial_immutable/u, [
		insert(DENIALS, denial),
		insert(DENIALS, { ...denial, source: "other" }, "INSERT OR REPLACE"),
		insert(DENIALS, { rowid: 1, ...denial, device_id: "device-d" }, "INSERT OR REPLACE"),
		insert(DENIALS, { rowid: -1, ...denial, device_id: "device-d" }),
		`UPDATE ${DENIALS} SET device_id = 'device-d' WHERE device_id = 'device-c'`,
		`DELETE FROM ${DENIALS}`,
	]);
	expect(await run(`SELECT DISTINCT source FROM ${DENIALS}`)).toEqual([{ source: "admin_export" }]);
}

async function checkCommits(run: Run) {
	const adopt = { ...edit, commit_id: "commit-3", kind: "adoption", subject_id: "group-a" };
	const freeze = { ...adopt, commit_id: "commit-4", kind: "freeze", plan_digest: null };
	await refuses(run, /CHECK/u, [
		insert(COMMITS, { ...edit, commit_id: "" }),
		insert(COMMITS, { ...edit, subject_id: "" }),
		insert(COMMITS, { ...edit, kind: "other", revision: null, plan_digest: null }),
		insert(COMMITS, { ...edit, revision: null }),
		insert(COMMITS, { ...edit, revision: -1 }),
		insert(COMMITS, { ...edit, plan_digest: null }),
		insert(COMMITS, { ...edit, plan_digest: "short" }),
		insert(COMMITS, { ...edit, signed_by_device_id: null }),
		insert(COMMITS, { ...edit, signed_by_device_id: "" }),
		insert(COMMITS, { ...edit, event: "device_blocked" }),
		insert(COMMITS, { ...event, event: null }),
		insert(COMMITS, { ...event, event: "" }),
		insert(COMMITS, { ...event, revision: 1 }),
		insert(COMMITS, { ...event, plan_digest: DIGEST }),
		insert(COMMITS, adopt),
		insert(COMMITS, { ...freeze, revision: null, signed_by_device_id: null }),
	]);
	await refuses(run, /FOREIGN KEY/u, [insert(COMMITS, { ...edit, group_id: "group-none" })]);
	await run(insert(COMMITS, edit));
	await run(insert(COMMITS, { ...edit, commit_id: "commit-5", revision: 2 }));
	await run(insert(COMMITS, event));
	// Two events about one device are two records.
	await run(insert(COMMITS, { ...event, commit_id: "commit-6" }));
	await run(insert(COMMITS, { ...adopt, revision: null }));
	await run(insert(COMMITS, { ...freeze, revision: null }));
	await run(
		insert(COMMITS, { ...freeze, commit_id: "commit-7", kind: "freeze_cancel", revision: null }),
	);
	await run(insert(COMMITS, { ...edit, commit_id: "commit-8", kind: "team_edit" }));
	await refuses(run, /access_commit_immutable/u, [
		insert(COMMITS, { ...edit, revision: 9 }, "INSERT OR REPLACE"),
		insert(COMMITS, { ...edit, commit_id: "commit-9" }, "INSERT OR REPLACE"),
		insert(COMMITS, { rowid: 1, ...event, commit_id: "commit-9" }, "INSERT OR REPLACE"),
		insert(COMMITS, { rowid: -1, ...event, commit_id: "commit-9" }),
		`UPDATE ${COMMITS} SET created_at = 'later'`,
		`DELETE FROM ${COMMITS} WHERE commit_id = 'commit-1'`,
	]);
	expect(await run(`SELECT commit_id FROM ${COMMITS}`)).toHaveLength(8);
}

/** What 0067's tables accept and refuse, the same in both stores. `run` needs SEED_SPACES. */
export async function checkSpaceAudienceRules(run: Run) {
	await checkFreeze(run);
	await checkAdopted(run);
	await checkEntries(run);
	await checkDenials(run);
	await checkCommits(run);
}
