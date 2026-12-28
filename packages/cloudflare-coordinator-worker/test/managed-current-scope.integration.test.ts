import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { AuthLinkStatement } from "../../core/src/coordinator-auth-link.js";
import { checkCommittedWindow } from "../../core/src/coordinator-managed-transfer-window-test-fixture.js";
import {
	addHistory,
	addVeto,
	currentScopeInput,
	type ManagedCurrentScopeFixture,
	revokePeer,
	seedCurrentScope,
	UNEXPECTED_TRIGGER,
} from "../../core/src/coordinator-managed-current-scope-test-fixture.js";
import {
	D1CoordinatorStore,
	type D1PreparedStatementLike,
} from "../../core/src/d1-coordinator-store.js";

it("reads managed scope evidence in one native D1 batch, without follow-up queries or writes", async () => {
	const db = env.COORDINATOR_DB;
	let prepared: D1PreparedStatementLike[] = [];
	let batches = 0;
	const store = new D1CoordinatorStore({
		prepare(sql) {
			expect(sql).toMatch(/^SELECT\b/u);
			const statement = db.prepare(sql);
			return {
				bind(...values) {
					const bound = statement.bind(...values);
					prepared.push(bound);
					return bound;
				},
				first: () => { throw new Error("expected one native batch"); },
				all: () => { throw new Error("expected one native batch"); },
				raw: () => { throw new Error("expected one native batch"); },
				run: () => { throw new Error("expected one native batch"); },
			};
		},
		async batch(statements) {
			batches++;
			expect(statements).toEqual(prepared);
			prepared = [];
			const results = await db.batch(statements as D1PreparedStatement[]);
			for (const result of results) expect(result.meta.changes).toBe(0);
			return results;
		},
	});
	const fixture: ManagedCurrentScopeFixture = {
		run: async (sql, ...values) => {
			await db.prepare(sql).bind(...values).run();
		},
		read: (input) => store.readManagedCurrentScope(input),
	};
	const { sender, receiver } = await seedCurrentScope(fixture);
	const read = async (scopeId = "space") => {
		const before = batches;
		const result = await fixture.read({ ...currentScopeInput, scopeId });
		expect(batches).toBe(before + 1);
		expect(prepared).toHaveLength(0);
		return result;
	};
	expect(await read()).toEqual({
		kind: "current",
		scope: { coordinatorId: currentScopeInput.coordinatorId, groupId: "g", scopeId: "space" },
		authorityRevision: 7,
		membershipEpoch: 4,
		sender: sender.pin,
		receiver: receiver.pin,
	});
	await checkCommittedWindow(fixture, store, async <T>(statements: AuthLinkStatement[]) => {
		expect(statements).toHaveLength(7);
		const results = await db.batch<T>(statements.map(({ sql, values }) => db.prepare(sql).bind(...values)));
		for (const result of results) expect(result.meta.changes).toBe(0);
		return results.map(({ results }) => results);
	});
	await fixture.run("DELETE FROM coordinator_managed_transfer_windows WHERE scope_id=?", currentScopeInput.scopeId);

	await addHistory(fixture, "receiver");
	await addVeto(fixture, { deviceId: "receiver", scopeId: "other-space" });
	expect(await read()).toMatchObject({ kind: "current" });
	await addVeto(fixture, { deviceId: "receiver" });
	expect(await read()).toEqual({ kind: "denied", reason: "preserved_scope_veto" });

	await addHistory(fixture, "sender", "other-team");
	await addVeto(fixture, { deviceId: "sender", teamId: "other-team" });
	expect(await read()).toEqual({ kind: "unavailable" });
	expect(await read("other-space")).toEqual({ kind: "denied", reason: "preserved_scope_veto" });

	await fixture.run("DELETE FROM coordinator_preserved_scope_vetoes");
	await fixture.run("UPDATE coordinator_managed_scopes SET group_id = 'other-g' WHERE scope_id = 'space'");
	expect(await read()).toEqual({ kind: "unavailable" });
	await fixture.run("UPDATE coordinator_managed_scopes SET group_id = 'g' WHERE scope_id = 'space'");
	await fixture.run("UPDATE coordinator_scope_memberships SET membership_epoch = 5 WHERE scope_id = 'space'");
	expect(await read()).toMatchObject({ kind: "current", membershipEpoch: 4 });
	await fixture.run("UPDATE coordinator_scope_memberships SET membership_epoch = 3 WHERE scope_id = 'space'");
	expect(await read()).toEqual({ kind: "unavailable" });
	await fixture.run("UPDATE coordinator_scope_memberships SET membership_epoch = 4 WHERE scope_id = 'space'");

	await fixture.run(UNEXPECTED_TRIGGER);
	try {
		expect(await read()).toEqual({ kind: "unavailable" });
	} finally {
		await fixture.run("DROP TRIGGER managed_unexpected");
	}
	await revokePeer(fixture, "ed25519_key");
	expect(await read()).toEqual({ kind: "denied", reason: "device_revoked" });
});

it("requires native batch support and never falls back to individual D1 reads", async () => {
	const store = new D1CoordinatorStore({
		prepare() {
			throw new Error("unexpected individual read");
		},
	});
	expect(await store.readManagedCurrentScope(currentScopeInput)).toEqual({ kind: "unavailable" });
});
