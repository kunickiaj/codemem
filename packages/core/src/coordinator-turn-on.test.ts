import { describe, expect, it, vi } from "vitest";
import { coordinatorEnableDeviceAction } from "./coordinator-actions.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { AudienceFixture } from "./coordinator-audience-derivation-test-harness.js";
import { setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import {
	forgetEntries,
	type Racing,
	registerTurnOnTests,
	turnOff,
	turnOnRun,
} from "./coordinator-restored-access-test-harness.js";
import { fixtureOf } from "./coordinator-space-audience-sqlite-test-fixture.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { CoordinatorTurnOnRefusedError } from "./coordinator-turn-on.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

type Opened = ReturnType<typeof setupStore>;

it("says why without printing a control character from a label or a reason", () => {
	const refused = new CoordinatorTurnOnRefusedError([
		{ scopeId: "s", label: "a\u001b[2J\nb\u202e", reason: "other\r" },
	]);

	expect(refused.message).toContain(`"a [2J b " (the Space can't be checked: other )`);
	expect(refused.message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
});

it.each([
	["an empty list", [], "too large to check"],
	["a named Space", [{ scope_id: "s", label: "Docs", reason: "device_refused" }], '"Docs"'],
	["no list", undefined, null],
	["a list that names nothing readable", [{ label: "Docs" }], null],
])("reads a refusal back from an answer with %s", (_name, rows, said) => {
	const read = CoordinatorTurnOnRefusedError.fromAnswer(rows);

	if (said === null) expect(read).toBeNull();
	else expect(read?.message).toContain(said);
});

describe.each(["SQLite", "D1"] as const)("%s turning a device on in a managed group", (backend) => {
	let opened: Opened;
	const withStore = async (use: (db: AudienceFixture, store: Opened["store"]) => Promise<void>) => {
		opened = setupStore(backend);
		try {
			await use(fixtureOf(opened), opened.store);
		} finally {
			await opened.store.close();
			if (opened.db.open) opened.db.close();
		}
	};

	/** SQLite checks in the transaction that writes, so the change joins that transaction. */
	const racingSqlite: Racing = (_db, change) => {
		const { db, store } = opened;
		const prepare = db.prepare.bind(db);
		const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
			if (sql.startsWith("SELECT public_key, enabled FROM enrolled_devices")) {
				spy.mockRestore();
				// One statement, which has run by the time the call returns.
				void change();
			}
			return prepare(sql);
		});
		return store;
	};

	/** D1 reads, then writes in a batch of its own. */
	const racingD1: Racing = (_db, change) => {
		const d1 = sqliteD1(opened.db);
		let writing = false;
		return new D1CoordinatorStore({
			prepare: (sql) => {
				// Only a guard can abort a batch this way, and guards are prepared for the write.
				writing ||= sql.includes("auth_snapshot_changed");
				return d1.prepare(sql);
			},
			batch: async (statements) => {
				if (writing) await change();
				writing = false;
				if (!d1.batch) throw new Error("Fixture batch unavailable");
				return d1.batch(statements);
			},
		});
	};

	const racing = backend === "SQLite" ? racingSqlite : racingD1;
	registerTurnOnTests(withStore, racing);

	/** The admin client of a coordinator that serves `store`. */
	async function overHttp(store: unknown, device: { groupId: string; deviceId: string }) {
		const app = createCoordinatorApp({
			storeFactory: () => store as CoordinatorStore,
			runtime: { adminSecret: () => "fixture", now: () => "2026-12-20T00:00:00.000Z" },
			requestVerifier: async () => true,
		});
		vi.spyOn(store as CoordinatorStore, "close").mockResolvedValue();
		const fetching = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (url, init) => app.request(String(url), init));
		const remote = { remoteUrl: "http://127.0.0.1:9", adminSecret: "fixture" };
		try {
			return await coordinatorEnableDeviceAction({ ...device, ...remote, deviceDb: null });
		} finally {
			fetching.mockRestore();
			vi.mocked((store as CoordinatorStore).close).mockRestore();
		}
	}

	const run = turnOnRun(withStore, 500_000);
	it("names the Spaces over HTTP, and the admin client says why", () =>
		run(async (roster) => {
			await turnOff(roster);
			await forgetEntries(roster);
			const { store, scope, a } = roster;

			await expect(
				overHttp(store, { groupId: scope.groupId, deviceId: a.deviceId }),
			).rejects.toMatchObject({
				code: "scope_membership_managed",
				spaces: [{ scopeId: scope.scopeId, label: "Space", reason: "not_in_audience" }],
				message: expect.stringContaining(`"Space" (the Space doesn't list it`),
			});
		}));

	it("answers 409 over HTTP when the group changed during the turn-on", () =>
		run(async (roster) => {
			await turnOff(roster);
			const { db, scope, a } = roster;
			const store = racing(db, async () => {
				await forgetEntries(roster);
			});

			await expect(
				overHttp(store, { groupId: scope.groupId, deviceId: a.deviceId }),
			).rejects.toThrow("(409): scope_membership_changed");
		}));
});
