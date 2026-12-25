import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import {
	GROUP_ID,
	insertScope,
	NOW,
	PROJECT,
	quarantinedTeam,
} from "./team-recovery-test-fixtures.js";

const scopeId = "scope-former";
const deviceId = "device-b";

let directory: string;
let db: Database.Database;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "team-admission-cache-"));
	db = new Database(join(directory, "device.sqlite"));
	await quarantinedTeam(db);
	insertScope(db, scopeId, GROUP_ID);
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

const refused = () => isScopeDeviceAdmissionRefused(db, { scopeId, deviceId });

function mapTeamProject(connection: Database.Database): void {
	connection
		.prepare(
			`INSERT INTO project_scope_mappings
			 (workspace_identity, project_pattern, scope_id, priority, source, created_at, updated_at)
			 VALUES (?, ?, ?, 100, 'user', ?, ?)`,
		)
		.run(PROJECT, PROJECT, scopeId, NOW, NOW);
}

it("rechecks Team admission after another connection commits a Project mapping", () => {
	expect(refused()).toBe(false);
	const writer = new Database(db.name, { fileMustExist: true });
	try {
		mapTeamProject(writer);
	} finally {
		writer.close();
	}

	expect(refused()).toBe(true);
});

it("does not keep the admission answer from a rolled-back Project mapping", () => {
	expect(refused()).toBe(false);
	const stop = new Error("roll back test mapping");
	const decideInTransaction = db.transaction(() => {
		mapTeamProject(db);
		expect(refused()).toBe(true);
		throw stop;
	});

	expect(decideInTransaction).toThrow(stop);
	expect(refused()).toBe(false);
});
