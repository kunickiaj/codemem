import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { without0074 } from "../../core/src/coordinator-invitation-space-migration-test-harness.js";
import {
	INVITATION_TEAM_NAME_MIGRATION,
	INVITATION_TEAM_NAME_PRESENT_SQL,
	INVITATION_TEAM_NAME_TABLE as TABLE,
} from "../../core/src/coordinator-invitation-team-name.js";
import { registerInvitationTeamNameTests } from "../../core/src/coordinator-invitation-team-name-test-harness.js";
import type { Setup } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { createConfiguredCloudflareCoordinatorWorker } from "../src/index.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

const db = env.COORDINATOR_DB;
const rows = async (sql: string) => (await db.prepare(sql).all()).results;

/** The deployed Worker's own scheduled run, with browser sign-in turned off. */
async function scheduled() {
	const ctx = createExecutionContext();
	const worker = createConfiguredCloudflareCoordinatorWorker();
	const off = JSON.stringify({ enabled: false, coordinatorId: "coordinator" });
	const bindings = { COORDINATOR_DB: db, CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: off };
	worker.scheduled({} as ScheduledController, bindings as never, ctx);
	await waitOnExecutionContext(ctx);
}

describe("native D1 Team name of an invitation", () => {
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	let reset: () => Promise<void>;
	beforeAll(async () => {
		reset = await coordinatorDatabaseReset(db);
	});
	registerInvitationTeamNameTests(async (test: (setup: Setup) => Promise<void>) => {
		await reset();
		await test({
			storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
			query: rows,
		});
	}, scheduled);
});

describe("migration 0073 in native D1", () => {
	/** One transaction, as D1 applies a migration. */
	const migrate = () => {
		const found = env.TEST_MIGRATIONS.find(({ name }) => name === INVITATION_TEAM_NAME_MIGRATION);
		if (!found) throw new Error("The migration is missing");
		return db.batch(found.queries.map((query) => db.prepare(query)));
	};
	const schema = () =>
		rows("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name");
	const present = () => rows(INVITATION_TEAM_NAME_PRESENT_SQL);
	// 0073 is only ever applied before 0074, which changes its trigger.
	beforeAll(() => without0074(rows));

	it("runs again without changing anything", async () => {
		const shipped = await schema();
		expect(await present()).toEqual([{ present: 1 }]);
		await migrate();
		expect(await schema()).toEqual(shipped);
	});

	it.each([
		[
			"a table of another shape",
			[`DROP TABLE ${TABLE}`, `CREATE TABLE ${TABLE} (invitation_id TEXT)`],
			[`DROP TABLE ${TABLE}`],
		],
		[
			"a trigger that it doesn't own",
			[`CREATE TRIGGER extra BEFORE DELETE ON ${TABLE} BEGIN SELECT 1; END`],
			["DROP TRIGGER extra"],
		],
	])("fails beside %s, and writes nothing", async (_name, damage, undo) => {
		const shipped = await schema();
		for (const sql of damage) await rows(sql);
		const damaged = await schema();
		expect(await present()).toEqual([{ present: 0 }]);
		await expect(migrate()).rejects.toThrow();
		expect(await schema()).toEqual(damaged);
		for (const sql of undo) await rows(sql);
		await migrate();
		expect(await schema()).toEqual(shipped);
	});
});
