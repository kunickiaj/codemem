import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { TEAM_MEMBER_REMOVAL_OBJECTS } from "./coordinator-team-member-removals.js";
import { TEAM_MEMBER_REMOVAL_CLOCK_MS } from "./coordinator-team-member-removals-test-harness.js";

const dropStorage = (db: Database.Database) => {
	for (const { type, name } of TEAM_MEMBER_REMOVAL_OBJECTS.toReversed())
		db.exec(`DROP ${type.toUpperCase()} IF EXISTS ${name}`);
};

let directory: string;
let path: string;
beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "team-member-removal-routes-"));
	path = join(directory, "coordinator.sqlite");
	const store = new BetterSqliteCoordinatorStore(path);
	await store.createGroup("group-a");
	await store.close();
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const runtime = { adminSecret: () => "test-secret", now: () => "2026-11-25T12:00:00Z" };
const app = (
	open = () =>
		new BetterSqliteCoordinatorStore(path, { authClock: () => TEAM_MEMBER_REMOVAL_CLOCK_MS }),
) => createCoordinatorApp({ storeFactory: open, runtime, requestVerifier: async () => false });
const admin = { "X-Codemem-Coordinator-Admin": "test-secret" };
const post = (body: unknown, headers: Record<string, string> = admin, target = app()) =>
	target.request("/v1/admin/team-member-removals", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
const list = (query: string, headers: Record<string, string> = admin) =>
	app().request(`/v1/admin/team-member-removals${query}`, { headers });
const body = {
	group_id: "group-a",
	team_id: "team-a",
	identity_id: "identity:a",
	removed_by_device_id: "device-admin",
};
const removal = {
	removal_seq: 1,
	group_id: "group-a",
	team_id: "team-a",
	identity_id: "identity:a",
	removed_by_device_id: "device-admin",
	removed_at: new Date(TEAM_MEMBER_REMOVAL_CLOCK_MS).toISOString(),
};

describe("recording a Team member removal", () => {
	it("refuses both routes without the admin secret", async () => {
		const wrong = { "X-Codemem-Coordinator-Admin": "wrong" };

		expect((await post(body, {})).status).toBe(401);
		expect((await post(body, wrong)).status).toBe(401);
		expect((await list("?group_id=group-a", wrong)).status).toBe(401);
		expect(await (await list("?group_id=group-a")).json()).toEqual({
			version: 1,
			items: [],
			next_after_seq: null,
		});
	});

	it("records a removal once and then answers with the same record", async () => {
		const created = await post(body);
		expect(created.status).toBe(201);
		expect(await created.json()).toEqual({ version: 1, status: "created", removal });

		const again = await post({ ...body, removed_by_device_id: "device-other" });
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({ version: 1, status: "existing", removal });
	});

	it.each([
		["malformed JSON", "{"],
		["an unknown field", { ...body, role: "member" }],
		["a missing identity", { group_id: "group-a", team_id: "team-a" }],
		["a padded Team", { ...body, team_id: " team-a" }],
		["a numeric device", { ...body, removed_by_device_id: 7 }],
		["a short digest", { ...body, digest: "abc" }],
		["a digest that is null", { ...body, digest: null }],
	])("refuses a body with %s", async (_name, invalid) => {
		const response = await post(invalid);

		expect(response.status).toBe(400);
		expect(await (await list("?group_id=group-a")).json()).toMatchObject({ items: [] });
	});

	it("answers 404 for an unknown group", async () => {
		const response = await post({ ...body, group_id: "group-missing" });

		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "group_not_found" });
	});

	it("answers 503 while the database has no removal storage", async () => {
		// Opening the SQLite store installs missing storage, so drop it after each open.
		const withoutStorage = app(() => {
			const store = new BetterSqliteCoordinatorStore(path);
			dropStorage(store.db);
			return store;
		});

		const response = await post(body, admin, withoutStorage);

		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "team_member_removal_unavailable" });
	});
});

describe("a Team member removal in a group that manages its Spaces", () => {
	const preview = (input: unknown, headers = admin) =>
		app().request("/v1/admin/team-member-removals/preview", {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(input),
		});
	const onDisk = <T>(use: (db: Database.Database) => T) => {
		const db = new Database(path);
		try {
			return use(db);
		} finally {
			db.close();
		}
	};
	const access = {
		ended: 1,
		lost_access: [
			{
				scope_id: "space",
				device_id: "device",
				entry_kind: "device",
				entry_id: "device",
				problem: "device_changed",
				permanent: true,
			},
		],
		truncated: false,
	};
	const invitations = { checked: true, cancelled: 0, spaces_open: 0 };

	async function adoptGroup() {
		const db = new Database(path);
		try {
			const exec = async (sql: string, ...values: string[]) => db.prepare(sql).run(...values);
			await closeGroup(exec, "group-a", "adopted");
			db.exec(`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
			  membership_epoch, created_at, updated_at)
			 VALUES ('space', 'Space', 'team', 'group-a', 'coordinator', 2, 'then', 'then');
			 INSERT INTO coordinator_managed_scopes VALUES ('space', 'coordinator', 'group-a', 1);
			 INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, identity_id,
			  created_at) VALUES ('group-a', 'device', 'key', 'print', 'identity:a', 'then');
			 INSERT INTO coordinator_scope_memberships (scope_id, device_id, membership_epoch, updated_at)
			 VALUES ('space', 'device', 2, 'then');
			 INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
			 VALUES ('team-a', 'group-a', 'then', 'admin');
			 INSERT INTO coordinator_teams VALUES ('team-a', 1, 'person_all_devices', 'admin', 'then');
			 INSERT INTO coordinator_space_audience_entries VALUES
			  ('space', 'team', 'team-a', NULL, NULL),
			  ('space', 'device', 'device', '${"f".repeat(64)}', NULL);`);
		} finally {
			db.close();
		}
	}
	const active = () =>
		onDisk((db) =>
			db
				.prepare("SELECT COUNT(*) FROM coordinator_scope_memberships WHERE status = 'active'")
				.pluck()
				.get(),
		);

	it("previews what the removal ends, and then says what it ended", async () => {
		await adoptGroup();
		const previewed = await preview(body);
		expect(previewed.status).toBe(200);
		const { digest, ...shown } = await previewed.json();
		expect(shown).toEqual({ version: 1, access, invitations });
		expect(digest).toMatch(/^[a-f0-9]{64}$/u);
		expect(active()).toBe(1);

		const stale = await post({ ...body, digest: "f".repeat(64) });
		expect([stale.status, await stale.json()]).toEqual([
			409,
			{ error: "team_member_removal_changed" },
		]);
		expect(await (await list("?group_id=group-a")).json()).toMatchObject({ items: [] });
		expect(active()).toBe(1);

		const created = await post({ ...body, digest });
		expect(created.status).toBe(201);
		expect(await created.json()).toEqual({
			version: 1,
			status: "created",
			removal,
			access,
			invitations,
		});
		expect(active()).toBe(0);
	});

	it("refuses a preview that it can't make", async () => {
		expect((await preview(body, { "X-Codemem-Coordinator-Admin": "wrong" })).status).toBe(401);
		const open = await preview(body);
		expect([open.status, await open.json()]).toEqual([409, { error: "group_not_adopted" }]);
		const unknown = await preview({ ...body, group_id: "group-missing" });
		expect([unknown.status, await unknown.json()]).toEqual([404, { error: "group_not_found" }]);
		expect((await preview({ ...body, role: "member" })).status).toBe(400);
		expect((await preview({ ...body, digest: "f".repeat(64) })).status).toBe(400);
	});

	it("answers 503 when it can't tell whether the group manages its Spaces", async () => {
		onDisk((db) =>
			db.exec(`CREATE TRIGGER extra AFTER INSERT ON coordinator_access_commits
			 BEGIN SELECT 1; END`),
		);
		for (const response of [await preview(body), await post(body)])
			expect([response.status, await response.json()]).toEqual([
				503,
				{ error: "scope_membership_authority_unavailable" },
			]);
		// The removal is on record all the same.
		expect(await (await list("?group_id=group-a")).json()).toMatchObject({ items: [removal] });
	});
});

describe("listing Team member removals", () => {
	it("lists removals by group and Team", async () => {
		await post(body);
		await post({ ...body, team_id: "team-b", identity_id: "identity:b" });

		const response = await list("?group_id=group-a&team_id=team-a");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			version: 1,
			items: [removal],
			next_after_seq: null,
		});
		expect(
			(await (await list("?group_id=group-a&after_seq=1")).json()).items.map(
				(item: { identity_id: string }) => item.identity_id,
			),
		).toEqual(["identity:b"]);
	});

	it("only reads: listing changes no row", async () => {
		await post(body);
		const changes = () => {
			const db = new Database(path, { readonly: true });
			try {
				return db
					.prepare(
						"SELECT (SELECT COUNT(*) FROM coordinator_team_member_removals) || ':' || (SELECT COUNT(*) FROM coordinator_invites)",
					)
					.pluck()
					.get();
			} finally {
				db.close();
			}
		};
		const before = changes();
		const store = new BetterSqliteCoordinatorStore(path);
		const run = vi.spyOn(store.db, "prepare");
		try {
			const response = await app(() => store).request(
				"/v1/admin/team-member-removals?group_id=group-a",
				{ headers: admin },
			);
			expect(response.status).toBe(200);
			const writes = run.mock.calls
				.map(([sql]) => String(sql).trim())
				.filter((sql) => !/^(SELECT|WITH)\b/iu.test(sql));
			expect(writes).toEqual([]);
		} finally {
			run.mockRestore();
		}
		expect(changes()).toBe(before);
	});

	it.each([
		["no group", ""],
		["an unknown parameter", "?group_id=group-a&identity_id=identity:a"],
		["a repeated parameter", "?group_id=group-a&group_id=group-b"],
		["a negative cursor", "?group_id=group-a&after_seq=-1"],
		["a fractional cursor", "?group_id=group-a&after_seq=1.5"],
	])("refuses a list query with %s", async (_name, query) => {
		const response = await list(query);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid_input" });
	});
});
