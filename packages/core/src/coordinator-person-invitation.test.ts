import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { checkExpiryWithoutHistory } from "./coordinator-person-invitation-expiry-test-harness.js";
import { checkPersonInvitations } from "./coordinator-person-invitation-test-harness.js";

it("creates, copies and cancels person invitations on SQLite, apart from older invitations", async () => {
	const directory = mkdtempSync(join(tmpdir(), "person-invitation-"));
	const path = join(directory, "coordinator.sqlite");
	const inviteTokenKeys = { current: randomBytes(32).toString("hex") };
	const storeFactory = (keys = inviteTokenKeys) =>
		new BetterSqliteCoordinatorStore(path, { inviteTokenKeys: keys });
	const setup = storeFactory();
	try {
		await checkPersonInvitations({
			storeFactory,
			query: async (sql) => {
				const statement = setup.db.prepare(sql);
				if (statement.reader) return statement.all() as Record<string, unknown>[];
				statement.run();
				return [];
			},
		});
		setup.db.exec("DROP TRIGGER coordinator_person_invitations_forward_only");
		setup.db.exec(
			"CREATE TRIGGER coordinator_person_invitations_forward_only BEFORE UPDATE ON coordinator_person_invitations BEGIN SELECT 1; END",
		);
		const refused = await setup.personInvitations.list("adopted");
		expect(refused).toEqual({ kind: "refused", reason: "person_invitations_unavailable" });
	} finally {
		await setup.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("ends expired person invitations on SQLite even when the history can't be used", async () => {
	const directory = mkdtempSync(join(tmpdir(), "person-invitation-expiry-"));
	const store = new BetterSqliteCoordinatorStore(join(directory, "coordinator.sqlite"), {
		inviteTokenKeys: { current: randomBytes(32).toString("hex") },
	});
	try {
		await checkExpiryWithoutHistory({
			store,
			query: async (sql) => {
				const statement = store.db.prepare(sql);
				if (statement.reader) return statement.all() as Record<string, unknown>[];
				statement.run();
				return [];
			},
		});
	} finally {
		await store.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
