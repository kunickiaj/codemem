import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { expect, it } from "vitest";
import { connectCoordinator } from "./better-sqlite-coordinator-store.js";
import { MANAGED_MEMBER_APPROVAL_SCHEMA } from "./coordinator-managed-member-approval-schema.js";
import {
	MANAGED_TRANSFER_DRAIN_MIGRATION,
	MANAGED_TRANSFER_DRAIN_PRESENT_SQL,
	MANAGED_TRANSFER_DRAIN_SCHEMA_SQL,
} from "./coordinator-managed-transfer-drain-schema.js";
import {
	APPROVAL_ROWS,
	DRAIN_DEFINITIONS_SQL,
	DRAIN_EMPTY_TABLE_QUERIES,
	DRAIN_PRIOR_SEED,
	DRAIN_PRIOR_SNAPSHOT,
	SEED_APPROVAL,
} from "./coordinator-managed-transfer-drain-schema-test-harness.js";

const read = (db: Database.Database, queries: readonly string[]) =>
	queries.map((sql) => db.prepare(sql).all());

it("ships only shared, additive drain DDL in 0065 and in the fresh Worker schema", () => {
	const worker = new URL("../../cloudflare-coordinator-worker/", import.meta.url);
	const migration = readFileSync(
		new URL(`migrations/${MANAGED_TRANSFER_DRAIN_MIGRATION}`, worker),
		"utf8",
	);
	expect(migration).toBe(MANAGED_TRANSFER_DRAIN_SCHEMA_SQL);
	const pristine = readFileSync(new URL("schema.sql", worker), "utf8");
	expect(pristine).toContain(`-- migration ${MANAGED_TRANSFER_DRAIN_MIGRATION}\n${migration}`);
	const statements = migration.trim().split(";").filter(Boolean);
	expect(statements).toHaveLength(3);
	for (const stmt of statements)
		expect(stmt.trim()).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS /u);
});

it("installs approval then drain storage in SQLite without changing prior rows", () => {
	const directory = mkdtempSync(join(tmpdir(), "managed-drain-schema-"));
	const path = join(directory, "coordinator.sqlite");
	const predecessor = connectCoordinator(path);
	const fresh = connectCoordinator(":memory:");
	let reopened: Database.Database | undefined;
	try {
		predecessor.exec(
			`DROP TABLE coordinator_managed_transfer_permits;
			 DROP TABLE coordinator_managed_transfer_drains;
			 DROP TABLE coordinator_managed_member_revocation_approvals;`,
		);
		predecessor.exec(DRAIN_PRIOR_SEED.join(";\n"));
		const before = read(predecessor, DRAIN_PRIOR_SNAPSHOT);
		predecessor.exec(MANAGED_MEMBER_APPROVAL_SCHEMA);
		expect(read(predecessor, [APPROVAL_ROWS, ...DRAIN_PRIOR_SNAPSHOT])).toEqual([[], ...before]);
		predecessor.exec(SEED_APPROVAL);
		const approvals = read(predecessor, [APPROVAL_ROWS]);
		const priorDefinitions = read(predecessor, [DRAIN_DEFINITIONS_SQL]);
		predecessor.close();

		reopened = connectCoordinator(path, { existingOnly: true });
		expect(read(reopened, [MANAGED_TRANSFER_DRAIN_PRESENT_SQL, DRAIN_DEFINITIONS_SQL])).toEqual([
			[{ present: 0 }],
			priorDefinitions[0],
		]);
		expect(read(reopened, DRAIN_PRIOR_SNAPSHOT)).toEqual(before);
		reopened.close();

		reopened = connectCoordinator(path);
		const [ready, definitions] = read(reopened, [
			MANAGED_TRANSFER_DRAIN_PRESENT_SQL,
			DRAIN_DEFINITIONS_SQL,
		]);
		expect(ready).toEqual([{ present: 1 }]);
		expect(definitions).toHaveLength(4);
		expect([definitions]).toEqual(read(fresh, [DRAIN_DEFINITIONS_SQL]));
		expect(read(fresh, [APPROVAL_ROWS])).toEqual([[]]);
		expect(read(fresh, DRAIN_EMPTY_TABLE_QUERIES)).toEqual([[], []]);
		expect(read(reopened, DRAIN_EMPTY_TABLE_QUERIES)).toEqual([[], []]);
		expect(read(reopened, DRAIN_PRIOR_SNAPSHOT)).toEqual(before);
		expect(read(reopened, [APPROVAL_ROWS])).toEqual(approvals);
	} finally {
		if (predecessor.open) predecessor.close();
		if (reopened?.open) reopened.close();
		fresh.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
