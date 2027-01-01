import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../../core/src/coordinator-first-time-invitation-plan-test-harness.js";
import { staged } from "../../core/src/coordinator-first-time-invitation-review-test-harness.js";
import { INVITATION_SPACE_MIGRATION } from "../../core/src/coordinator-invitation-space-destinations.js";
import { invitationSpacesPresent } from "../../core/src/coordinator-invitation-space-migration.js";
import { registerInvitationSpaceStorageTests } from "../../core/src/coordinator-invitation-space-migration-test-harness.js";
import type { Setup } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

const db = env.COORDINATOR_DB;
const rows = async (sql: string) => (await db.prepare(sql).all()).results;

describe("native D1 storage for a Space invitation's approval", () => {
	const current = [...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	let reset: () => Promise<void>;
	beforeAll(async () => {
		reset = await coordinatorDatabaseReset(db);
	});
	registerInvitationSpaceStorageTests(async (test: (setup: Setup) => Promise<void>) => {
		await reset();
		await test({
			storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
			query: rows,
		});
	});

	const migrate = (named: string) => {
		const found = env.TEST_MIGRATIONS.find(({ name }) => name === named);
		if (!found) throw new Error("The migration is missing");
		return db.batch(found.queries.map((query) => db.prepare(query)));
	};

	it("lets 0072 to 0074 run again, each alone, keeping the schema and the rows", async () => {
		await reset();
		const keys = { inviteTokenKeys: { current } };
		const setup = { storeFactory: () => new D1CoordinatorStore(db, keys), query: rows };
		const context = await prepare(setup);
		await staged(context);
		const state = async () => [
			await rows("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name"),
			await rows("SELECT * FROM coordinator_invitation_link_reviews"),
			await rows("SELECT * FROM coordinator_invitation_team_names"),
		];
		const before = await state();
		expect(before[1]).toHaveLength(1);
		for (const name of [
			"0072_add_invitation_link_reviews.sql",
			"0073_add_invitation_team_names.sql",
			INVITATION_SPACE_MIGRATION,
		]) {
			await migrate(name);
			expect(await state()).toEqual(before);
		}
	});

	it("is installed by the migrations, and runs again without changing anything", async () => {
		await reset();
		const schema = () =>
			rows("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name");
		const present = () => rows(`SELECT ${invitationSpacesPresent(false)} AS present`);
		const shipped = await schema();
		expect(await present()).toEqual([{ present: 1 }]);
		await migrate(INVITATION_SPACE_MIGRATION);
		expect(await schema()).toEqual(shipped);
	});
});
