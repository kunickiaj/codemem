import { describe, expect, it } from "vitest";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { carryKeptAccess } from "./coordinator-kept-access.js";
import {
	ENDINGS,
	hasAccess,
	keepLaptop,
	keptAccessRun,
	registerKeptAccessTests,
} from "./coordinator-kept-access-test-harness.js";
import { commitBackend } from "./coordinator-space-audience-commit-test-harness.js";
import { spaceAudienceOperations } from "./coordinator-space-audience-operations.js";
import { fixtureOf } from "./coordinator-space-audience-sqlite-test-fixture.js";

describe.each(["SQLite", "D1"] as const)("kept access in %s", (backend) => {
	const withStore: Parameters<typeof registerKeptAccessTests>[0] = async (use) => {
		const fixture = setupStore(backend);
		try {
			await use(fixtureOf(fixture), fixture.store);
		} finally {
			fixture.db.close();
		}
	};
	registerKeptAccessTests(withStore);

	const run = keptAccessRun(withStore, 90_000);
	const DAMAGE: [string, string][] = [
		["is missing", "DROP TABLE coordinator_kept_access"],
		["differs", "ALTER TABLE coordinator_kept_access ADD COLUMN extra TEXT"],
		[
			"refuses every delete",
			`CREATE TRIGGER blocking BEFORE DELETE ON coordinator_kept_access
			 BEGIN SELECT RAISE(ABORT, 'blocked'); END`,
		],
	];
	describe.each(DAMAGE)("while the table %s", (_how, damage) => {
		it.each(ENDINGS)("%s still ends the access, and leaves the table alone", (_what, end) =>
			run(async (context) => {
				await keepLaptop(context);
				await context.db.query(damage);
				await end(context);
				expect(await hasAccess(context)).toBe(false);
				if (!damage.startsWith("DROP")) expect(await context.rows()).toBe(1);
			}),
		);

		it("says that it can't tell which entries were kept", () =>
			run(async ({ db, review, removeFrom, store, scope, laptop, admin }) => {
				const reviewed = await review();
				const removalSeq = await removeFrom("first");
				await db.query(damage);
				const refused = { kind: "refused", reason: "kept_access_unavailable" };
				expect(await store.keptAccess?.read(scope.groupId)).toEqual(refused);
				const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
				const { identityId } = laptop;
				const request = { ...reviewed, groupId: scope.groupId, identityId, removalSeq, signedBy };
				expect(await store.keptAccess?.keep(request)).toEqual(refused);
			}));
	});

	it("saves the Space when what was kept can't be carried on", () =>
		run(async (context) => {
			const { admin, db, kept, laptop, review, scope } = context;
			await keepLaptop(context);
			const revision = (await review()).entries[0]?.audienceRevision ?? 0;
			const backend = commitBackend(db);
			const audiences = spaceAudienceOperations({
				...backend,
				batch: async (statements) => {
					if (statements.some(({ sql }) => sql.includes("coordinator_kept_access")))
						throw new Error("no such table");
					return backend.batch(statements);
				},
			});
			const { groupId, scopeId } = scope;
			const edit = { groupId, scopeId, revision, entries: [laptop.entry, admin.entry] };
			const plan = await audiences.preview(edit);
			if (plan.kind === "refused") throw new Error(plan.reason);
			const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
			const reviewed = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };

			expect(await audiences.commit({ ...edit, ...reviewed })).toMatchObject({ kind: "committed" });

			expect(await kept()).toEqual([]);
		}));

	it("doesn't carry a row past another save", () =>
		run(async (context) => {
			const { admin, db, kept, laptop, save, scope } = context;
			await keepLaptop(context);
			const before = await db.query("SELECT * FROM coordinator_kept_access");
			await save([laptop.entry, admin.entry]);
			await save([laptop.entry]);
			// The first save gets to its rows only now.
			await db.query("DELETE FROM coordinator_kept_access");
			await db.query(
				`INSERT INTO coordinator_kept_access VALUES (${Array(11).fill("?").join(", ")})`,
				...(Object.values(before[0] ?? {}) as string[]),
			);
			const from = Number(before[0]?.audience_revision);
			const { scopeId } = scope;
			await carryKeptAccess(commitBackend(db), { scopeId, from, to: from + 1 }, {});
			expect(await kept()).toEqual([]);
			expect(await db.query("SELECT audience_revision FROM coordinator_kept_access")).toEqual([
				{ audience_revision: from },
			]);
		}));

	it("doesn't answer while the history of removals isn't as migrated", () =>
		run(async ({ db, scope, store }) => {
			await db.query("DROP TRIGGER coordinator_team_membership_events_from_removal");
			expect(await store.keptAccess?.read(scope.groupId)).toMatchObject({ kind: "refused" });
			await db.query("DROP TABLE coordinator_team_membership_events");
			expect(await store.keptAccess?.read(scope.groupId)).toMatchObject({ kind: "refused" });
		}));
});
