import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { team } from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import {
	ENDINGS,
	editTeam,
	hasAccess,
	type KeptAccessContext,
	keepLaptop,
	keptAccessRun,
} from "./coordinator-kept-access-test-harness.js";
import { storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import { fixtureOf } from "./coordinator-space-audience-sqlite-test-fixture.js";

/** Set while the database holds every cleanup that starts. */
const held = vi.hoisted(() => ({ cleanup: null as null | (() => Promise<void>) }));

vi.mock("./coordinator-kept-access.js", async (load) => {
	const actual = await load<typeof import("./coordinator-kept-access.js")>();
	const keptAccessOperations: typeof actual.keptAccessOperations = (backend, ...rest) =>
		actual.keptAccessOperations(
			{
				...backend,
				batch: async (statements) => {
					await held.cleanup?.();
					return backend.batch(statements);
				},
			},
			...rest,
		);
	return { ...actual, keptAccessOperations };
});

/** Holds the cleanups from now on. `started` resolves once one waits. */
function holdCleanups() {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	held.cleanup = () => {
		started.resolve();
		return gate.promise;
	};
	return { started: started.promise, finish: gate.resolve, fail: gate.reject };
}

/** Lets everything run that waits for a promise or for another turn of the event loop. */
async function settle(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** Ends the access while the cleanup is held, and checks that the answer comes after 2 seconds. */
async function endWhileHeld(
	context: KeptAccessContext,
	end: (context: KeptAccessContext) => Promise<unknown>,
) {
	await keepLaptop(context);
	const cleanup = holdCleanups();
	let answered = false;
	const ending = end(context).then(() => {
		answered = true;
	});
	await Promise.race([cleanup.started, ending]);
	await vi.advanceTimersByTimeAsync(1_999);
	await settle();
	expect(answered).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	await settle();
	expect(answered).toBe(true);
	return cleanup;
}

/** The rows that a removal or block takes away, and that the device has again after it returned. */
async function enrollmentOf({ db, laptop }: KeptAccessContext) {
	const tables = ["enrolled_devices", "coordinator_device_ownership_bindings"];
	const read = (table: string) =>
		db.query(`SELECT * FROM ${table} WHERE device_id = ?`, laptop.deviceId);
	const rows = await Promise.all(tables.map(read));
	return async () => {
		await db.query(
			`UPDATE coordinator_device_removals SET lifted_at = 'later', lifted_by_attempt_id = 'attempt'
			 WHERE lifted_at IS NULL`,
		);
		await db.query("DELETE FROM coordinator_device_revocations");
		for (const [index, table] of tables.entries()) {
			if ((await read(table)).length) continue;
			const values = Object.values(rows[index]?.[0] ?? {}) as string[];
			await db.query(
				`INSERT INTO ${table} VALUES (${values.map(() => "?").join(", ")})`,
				...values,
			);
		}
	};
}

const PATHS = ENDINGS.filter(([what]) => what !== "a save of the Space");

describe.each(["SQLite", "D1"] as const)("a slow cleanup of kept access in %s", (backend) => {
	const run = keptAccessRun(async (use) => {
		const fixture = setupStore(backend);
		try {
			await use(fixtureOf(fixture), fixture.store);
		} finally {
			fixture.db.close();
		}
	}, 95_000);
	const unhandled = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		process.on("unhandledRejection", unhandled);
	});
	afterEach(() => {
		held.cleanup = null;
		vi.useRealTimers();
		process.off("unhandledRejection", unhandled);
		unhandled.mockReset();
	});

	it.each(PATHS)("%s is answered in time, and its row doesn't count", (_what, end) =>
		run(async (context) => {
			const cleanup = await endWhileHeld(context, end);
			expect(await hasAccess(context)).toBe(false);
			expect(await context.rows()).toBe(1);
			expect(await context.kept()).toEqual([]);

			cleanup.finish();
			await settle();
			expect(await context.rows()).toBe(0);
		}),
	);

	it.each(PATHS)("after %s, the row doesn't count for a device that returns", (_what, end) =>
		run(async (context) => {
			const { laptop, save, review, kept } = context;
			const returns = await enrollmentOf(context);
			const cleanup = await endWhileHeld(context, end);
			await returns();
			await save([laptop.entry], [laptop.deviceId]);
			expect(await hasAccess(context)).toBe(true);
			expect((await review()).entries).toMatchObject([{ deviceId: laptop.deviceId }]);
			expect(await kept()).toEqual([]);

			cleanup.finish();
			await settle();
			expect(await kept()).toEqual([]);
		}),
	);

	it("after a Team edit, the row doesn't count when another edit gives the access back", () =>
		run(async (context) => {
			const { laptop, review, kept, rows } = context;
			const teamId = await context.team(laptop, "reviewed_allowlist");
			await storeEntry(context, team(teamId));
			const before = (await review()).entries[0]?.audienceRevision;
			await endWhileHeld(context, () => editTeam(context, teamId, "excluded"));
			held.cleanup = async () => {
				throw new Error("The database is gone.");
			};
			await editTeam(context, teamId, "included");

			// Neither the row nor the Space's revision has changed.
			expect(await rows()).toBe(1);
			expect((await review()).entries).toMatchObject([
				{ deviceId: laptop.deviceId, audienceRevision: before },
			]);
			expect(await kept()).toEqual([]);
		}));

	it.each(PATHS)("a cleanup that fails after the answer to %s raises nothing", (_what, end) =>
		run(async (context) => {
			const cleanup = await endWhileHeld(context, end);
			cleanup.fail(new Error("The database is gone."));
			await settle();
			expect(unhandled).not.toHaveBeenCalled();
			expect(await context.kept()).toEqual([]);
		}),
	);

	it("a cleanup that goes on after the store is closed raises nothing", async () => {
		let cleanup: ReturnType<typeof holdCleanups> | undefined;
		await run(async (context) => {
			const [, end] = PATHS[0] ?? [];
			if (end) cleanup = await endWhileHeld(context, end);
		});
		cleanup?.finish();
		await settle();
		expect(cleanup).toBeDefined();
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("passes the error of the change on, and cleans nothing up", () =>
		run(async (context) => {
			const { store, rows } = context;
			await keepLaptop(context);
			const cleanup = vi.fn(async () => {});
			held.cleanup = cleanup;
			const failed = Promise.reject(new Error("The change failed."));
			await expect(store.keptAccess?.forgetAfter(failed)).rejects.toThrow("The change failed.");
			expect(cleanup).not.toHaveBeenCalled();
			expect(await rows()).toBe(1);
		}));

	it("waits for the change itself however long it takes", () =>
		run(async ({ store }) => {
			const change = Promise.withResolvers<string>();
			let answer: string | undefined;
			const answered = store.keptAccess?.forgetAfter(change.promise).then((value) => {
				answer = value;
			});
			await vi.advanceTimersByTimeAsync(60_000);
			await settle();
			expect(answer).toBeUndefined();
			change.resolve("done");
			await answered;
			expect(answer).toBe("done");
		}));

	it("leaves no timer behind when the cleanup is quick", () =>
		run(async (context) => {
			await keepLaptop(context);
			await PATHS[0]?.[1](context);
			expect(await context.rows()).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		}));
});
