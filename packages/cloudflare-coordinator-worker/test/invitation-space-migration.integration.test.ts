import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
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

	it("is installed by the migrations, and runs again without changing anything", async () => {
		await reset();
		const schema = () =>
			rows("SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE '_cf%' ORDER BY name");
		const present = () => rows(`SELECT ${invitationSpacesPresent(false)} AS present`);
		const shipped = await schema();
		expect(await present()).toEqual([{ present: 1 }]);
		const found = env.TEST_MIGRATIONS.find(({ name }) => name === INVITATION_SPACE_MIGRATION);
		if (!found) throw new Error("The migration is missing");
		await db.batch(found.queries.map((query) => db.prepare(query)));
		expect(await schema()).toEqual(shipped);
	});
});
