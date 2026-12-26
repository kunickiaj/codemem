import { describe, expect, it } from "vitest";
import {
	type AudienceFixture,
	audienceRun,
	snapshot,
} from "./coordinator-audience-derivation-test-harness.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import {
	block,
	blockOf,
	registerBlockAccessTests,
} from "./coordinator-device-block-access-test-harness.js";
import { editorRun } from "./coordinator-space-audience-commit-test-harness.js";
import { adoptSpace, storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import {
	loseAudienceTables,
	withAudienceDatabase,
} from "./coordinator-space-audience-sqlite-test-fixture.js";
import { activeIn } from "./coordinator-team-member-removal-access-test-harness.js";

const run = editorRun(
	audienceRun((use) => withAudienceDatabase((fixture) => use(fixture)), 220_000),
);

describe("SQLite access that a block ends", () => {
	registerBlockAccessTests((use) => withAudienceDatabase((fixture) => use(fixture)));
});

it.each([
	["receipt", "INSERT ON coordinator_scope_membership_effect_receipts"],
	["audit row", "INSERT ON coordinator_scope_membership_audit_log"],
	["membership change", "UPDATE ON coordinator_scope_memberships"],
])("records the block alone, and reports a failure, when a trigger drops the %s", (_name, event) =>
	run(async (editor) => {
		const { db } = editor;
		const target = await editor.device("target", { membership: true });
		await db.query(`CREATE TRIGGER drops BEFORE ${event} BEGIN SELECT RAISE(IGNORE); END`);
		const before = await snapshot(db);
		await expect(block(db, target)).rejects.toThrow("device_revocation_incomplete");
		const after = await snapshot(db);
		const changed = after.records.filter(
			(rows, index) => JSON.stringify(rows) !== JSON.stringify(before.records[index]),
		);
		expect(changed).toEqual([[expect.anything(), expect.anything()]]);
		expect(changed[0]).toEqual(await db.query("SELECT * FROM coordinator_device_revocations"));

		await db.query("DROP TRIGGER drops");
		expect(await block(db, target)).toMatchObject({ kind: "revoked" });
		expect(await activeIn(editor)).toEqual([]);
	}),
);

it.each([
	["another reason", "replace(request_json, 'device_refused', 'device_excluded')"],
	["no blocked device", "json_remove(request_json, '$.blockedDeviceId')"],
	["no reasons", "json_remove(request_json, '$.reasons')"],
])("records the block alone when a trigger leaves %s in the receipt", (_name, change) =>
	run(async (editor) => {
		const { db } = editor;
		const target = await editor.device("target", { membership: true });
		await storeEntry(editor, target.entry);
		await db.query(
			`CREATE TRIGGER changes AFTER INSERT ON coordinator_scope_membership_effect_receipts
			 BEGIN UPDATE coordinator_scope_membership_effect_receipts SET request_json = ${change}
			  WHERE effect_id = NEW.effect_id; END`,
		);
		await expect(block(db, target)).rejects.toThrow("device_revocation_incomplete");
		expect(await db.query("SELECT 1 FROM coordinator_device_revocations")).toHaveLength(2);
		expect(await activeIn(editor)).toEqual([target.deviceId]);
	}),
);

it.each(["'elsewhere'", "NULL"])("records the block alone when the receipt names commit %s", (id) =>
	run(async (editor) => {
		const { db } = editor;
		const target = await editor.device("target", { membership: true });
		await db.query(
			`CREATE TRIGGER changes AFTER UPDATE ON coordinator_scope_memberships
			 BEGIN UPDATE coordinator_scope_membership_effect_receipts
			  SET request_json = json_set(request_json, '$.commitId', ${id}); END`,
		);
		await expect(block(db, target)).rejects.toThrow("device_revocation_incomplete");
		expect(await db.query("SELECT 1 FROM coordinator_device_revocations")).toHaveLength(2);
		expect(await activeIn(editor)).toEqual([target.deviceId]);
	}),
);

it("reports a failure when the audience tables are installed during the request", () =>
	run(async (editor) => {
		const { db } = editor;
		const target = await editor.device("target", { membership: true });
		const restore = await loseAudienceTables(db);
		let restored = false;
		const batch: AudienceFixture["batch"] = async (statements) => {
			if (!restored && statements.length > 1) {
				restored = true;
				await restore();
			}
			return db.batch(statements);
		};
		await expect(block({ batch }, target)).rejects.toThrow("device_revocation_incomplete");
		expect(await db.query("SELECT 1 FROM coordinator_device_revocations")).toHaveLength(2);
		expect(await block(db, target)).toMatchObject({ kind: "revoked" });
		expect(await activeIn(editor)).toEqual([]);
	}));

it("ends the access when repeated, after the first group was adopted during the request", () =>
	audienceRun(
		(use) => withAudienceDatabase((fixture) => use(fixture)),
		215_000,
	)(async (context) => {
		const { db } = context;
		const target = await context.device("target", { membership: true });
		let adopted = false;
		const batch: AudienceFixture["batch"] = async (statements) => {
			if (!adopted && statements.length > 1) {
				adopted = true;
				await adoptSpace(context);
			}
			return db.batch(statements);
		};
		await expect(block({ batch }, target)).rejects.toThrow("device_revocation_incomplete");
		expect(await db.query("SELECT 1 FROM coordinator_device_revocations")).toHaveLength(2);
		expect(await activeIn(context)).toEqual([target.deviceId]);
		expect(await block(db, target)).toMatchObject({ kind: "revoked" });
		expect(await activeIn(context)).toEqual([]);
	}));

/** Uses the store's own database, so that a test can call the store itself. */
const fixtureOf = ({ db }: ReturnType<typeof setupStore>): AudienceFixture => {
	const execute = (sql: string, values: readonly unknown[]) => {
		const statement = db.prepare(sql);
		if (statement.reader) return { results: statement.all(...values), meta: { changes: 0 } };
		return { results: [], meta: { changes: statement.run(...values).changes } };
	};
	return {
		prefix: "store",
		query: async (sql, ...values) => execute(sql, values).results,
		batch: async (statements) =>
			db.transaction(() => statements.map(({ sql, values }) => execute(sql, values)))(),
	};
};

it.each(["SQLite", "D1"] as const)("ends the access through the %s store", (backend) => {
	const stored = setupStore(backend);
	return editorRun(audienceRun((use) => use(fixtureOf(stored)), 230_000))(async (editor) => {
		const target = await editor.device("target", { membership: true });
		expect(await stored.store.createDeviceRevocation(blockOf(target))).toMatchObject({
			kind: "revoked",
		});
		expect(await activeIn(editor)).toEqual([]);
	}).finally(() => stored.store.close());
});

it("records the block when a temporary table hides the audience storage", () => {
	const stored = setupStore("SQLite");
	return editorRun(audienceRun((use) => use(fixtureOf(stored)), 240_000))(async (editor) => {
		const target = await editor.device("target", { membership: true });
		stored.db.exec("CREATE TEMP TABLE coordinator_group_access (group_id TEXT)");
		await expect(stored.store.createDeviceRevocation(blockOf(target))).rejects.toThrow(
			"device_revocation_incomplete",
		);
		expect(await stored.store.listDeviceRevocations({ deviceId: target.deviceId })).toHaveLength(1);
		expect(await activeIn(editor)).toEqual([target.deviceId]);
	}).finally(() => stored.store.close());
});

it("records the block in the database itself when a temporary table hides the blocks", () => {
	const stored = setupStore("SQLite");
	return editorRun(audienceRun((use) => use(fixtureOf(stored)), 250_000))(async (editor) => {
		const target = await editor.device("target", { membership: true });
		stored.db.exec(
			`CREATE TEMP TABLE coordinator_device_revocations AS
			 SELECT * FROM main.coordinator_device_revocations;
			 CREATE UNIQUE INDEX temp.one ON coordinator_device_revocations (subject_kind, subject_value)`,
		);
		expect(await stored.store.createDeviceRevocation(blockOf(target))).toMatchObject({
			kind: "revoked",
		});
		const blocks = stored.db.prepare("SELECT 1 FROM main.coordinator_device_revocations").all();
		expect(blocks).toHaveLength(2);
		expect(await activeIn(editor)).toEqual([]);
	}).finally(() => stored.store.close());
});
