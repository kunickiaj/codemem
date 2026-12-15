import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { AuthLinkStatement } from "../../core/src/coordinator-auth-link.js";
import { currentScopeInput, seedCurrentScope } from "../../core/src/coordinator-managed-current-scope-test-fixture.js";
import { checkPermitDrain, seedAllowedWindow } from "../../core/src/coordinator-managed-transfer-drain-test-fixture.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";

it("rechecks native D1 permit authority at admission and blocks revision advances until the drain finishes", async () => {
	const db = env.COORDINATOR_DB;
	const store = new D1CoordinatorStore(db);
	const run = async ({ sql, values }: AuthLinkStatement) =>
		(await db.prepare(sql).bind(...values).run()).meta.changes;
	const fixture = {
		run: async (sql: string, ...values: AuthLinkStatement["values"]) => { await run({ sql, values }); },
		read: (input: typeof currentScopeInput) => store.readManagedCurrentScope(input),
	};
	await seedCurrentScope(fixture);
	const context = await seedAllowedWindow(fixture);
	await checkPermitDrain({
		readBatch: async <T>(statements: AuthLinkStatement[]) => {
			const results = await db.batch<T>(statements.map(({ sql, values }) => db.prepare(sql).bind(...values)));
			return results.map(({ results }) => results);
		},
		run,
	}, context);
	expect(await fixture.read(currentScopeInput)).toMatchObject({
		kind: "current", authorityRevision: context.authorityRevision + 1,
	});
});
