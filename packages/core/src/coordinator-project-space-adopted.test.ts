/* In an adopted group, only the write that checks each Space's access revision sets a Space. Open
 * groups take all three writes, and a deletion is allowed everywhere. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connectCoordinator,
} from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type SqliteD1Hooks, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

const GROUP = "group-a";
const SECRET = "test-secret";
const UPDATE = { status: 409, body: { error: "codemem_update_required" } };

let dir: string;
let closers: Array<() => void | Promise<void>>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-adopted-"));
	closers = [];
});

afterEach(async () => {
	for (const close of closers) await close();
	rmSync(dir, { recursive: true, force: true });
});

interface Opened {
	store: CoordinatorStore;
	db: InstanceType<typeof Database>;
	/** Runs `change` once, right before the next record write. */
	beforeWrite(change: () => void): void;
}

const once = (change: () => void) => {
	let pending = true;
	return () => {
		if (pending) change();
		pending = false;
	};
};

const openSqlite = (): Opened => {
	const store = new BetterSqliteCoordinatorStore(join(dir, "coordinator.sqlite"));
	closers.push(() => store.close());
	const beforeWrite = (change: () => void) => {
		const run = once(change);
		const transaction = store.db.transaction.bind(store.db);
		vi.spyOn(store.db, "transaction").mockImplementation((body) => {
			run();
			return transaction(body);
		});
	};
	return { store, db: store.db, beforeWrite };
};

const openD1 = (): Opened => {
	const db = connectCoordinator(join(dir, "d1.sqlite"));
	closers.push(() => db.close());
	const hooks: SqliteD1Hooks = {};
	const beforeWrite = (change: () => void) => {
		hooks.beforeBatch = once(change);
	};
	return { store: new D1CoordinatorStore(sqliteD1(db, hooks)), db, beforeWrite };
};

const stores: Array<[string, () => Opened]> = [
	["SQLite", openSqlite],
	["D1", openD1],
];

async function seed({ store }: Opened) {
	await store.createGroup(GROUP);
	await store.createScope({ scopeId: "space", label: "space", groupId: GROUP });
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		requestVerifier: async () => true,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	return async (path: string, body: Record<string, unknown>) => {
		const response = await app.request(`/v1/admin/groups/${GROUP}/${path}`, {
			method: "POST",
			headers: { "X-Codemem-Coordinator-Admin": SECRET },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	};
}

function adopt({ db }: Opened) {
	const run = async (sql: string, ...values: string[]) => db.prepare(sql).run(...values);
	// The statements run at once. Only the returned promise is left to settle.
	void closeGroup(run, GROUP, "frozen");
	db.prepare(
		`UPDATE coordinator_group_access SET state = 'adopted', adopted_by_device_id = 'admin',
		 adopted_at = 'then', plan_digest = ? WHERE group_id = ?`,
	).run("a".repeat(64), GROUP);
	db.prepare(
		"INSERT OR IGNORE INTO coordinator_managed_scopes VALUES ('space', 'coordinator', ?, 1)",
	).run(GROUP);
}

let effects = 0;
function body(scopeId: string | null, revision: number | null, lastChange: number | null) {
	effects += 1;
	return {
		project_name: "garden",
		scope_id: scopeId,
		approved_remotes: [],
		effect_id: `effect-${effects}`,
		expected_revision: lastChange,
		reviewed_last_change: lastChange,
		reviewed_audience: [],
		reviewed_access_revisions: [{ scope_id: "space", revision }],
	};
}

const PATHS = [
	["unreviewed", "project-spaces"],
	["reviewed", "project-spaces/reviewed"],
	["reviewed access", "project-spaces/reviewed-access"],
] as const;

describe.each(stores)("%s Project record writes by group state", (_name, open) => {
	it.each(PATHS)("sets a Space in an open group on the %s path", async (_label, path) => {
		const opened = open();
		const post = await seed(opened);

		expect(await post(path, body("space", null, null))).toMatchObject({ status: 201 });
	});

	it.each(PATHS)("sets a Space in an adopted group: %s path", async (label, path) => {
		const opened = open();
		const post = await seed(opened);
		adopt(opened);

		const answer = await post(path, body("space", 1, null));

		if (label === "reviewed access") expect(answer).toMatchObject({ status: 201 });
		else expect(answer).toEqual(UPDATE);
		const records = await opened.store.listProjectSpaces(GROUP);
		expect(records).toHaveLength(label === "reviewed access" ? 1 : 0);
	});

	it.each(
		PATHS.flatMap(([label, path]) => [
			[label, path, "open"],
			[label, path, "adopted"],
		]),
	)("deletes on the %s path (%s) in an %s group", async (_label, path, state) => {
		const opened = open();
		const post = await seed(opened);
		await post("project-spaces", body("space", null, null));
		if (state === "adopted") adopt(opened);

		const answer = await post(path, body(null, state === "adopted" ? 1 : null, 1));

		expect(answer).toMatchObject({ status: 201 });
		expect(await opened.store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it.each(PATHS.slice(0, 2))(
		"refuses on the %s path when the group is adopted right before the write",
		async (_label, path) => {
			const opened = open();
			const post = await seed(opened);
			opened.beforeWrite(() => adopt(opened));

			expect(await post(path, body("space", null, null))).toEqual(UPDATE);
			expect(await opened.store.listProjectSpaces(GROUP)).toEqual([]);
		},
	);
});
