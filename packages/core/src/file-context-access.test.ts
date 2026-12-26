/* Context for a file isn't given out when access to one of its memories ends, or the text changes. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { createFileContextRunner, type FileContextRunnerOptions } from "./file-context.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeAfterCommit,
	writeBeforeLock,
} from "./space-denial-test-fixtures.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-file-access-"));
	fixture = await openDeniableStore(dir);
	fixture.store.db
		.prepare(
			"INSERT INTO memory_file_refs(memory_id, file_path, relation) VALUES (?, 'garden.ts', 'modified')",
		)
		.run(fixture.spaces.unauthorizedId);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function run(more: Partial<FileContextRunnerOptions> = {}): string {
	const attemptId = randomUUID();
	const runner = createFileContextRunner({
		getStore: () => fixture.store,
		sourceSessionId: "talk",
		createAttemptId: () => attemptId,
		...more,
	});
	return JSON.stringify(runner.run({ relativePath: "garden.ts", project: null, fileMtimeMs: 0 }));
}

const statuses = () =>
	fixture.store.db
		.prepare(`SELECT delivery_status, handoff_status FROM retrieval_attempts
			JOIN retrieval_exposures USING (attempt_id)
			WHERE disposition = 'selected' ORDER BY retrieval_attempts.rowid DESC LIMIT 1`)
		.get();

it("records no handoff when access ends before it", () => {
	const { store, spaces, dbPath, deny } = fixture;
	expect(run()).toContain(spaces.unauthorizedTitle);
	expect(statuses()).toEqual({ delivery_status: "handed_off", handoff_status: "handed_off" });
	const { db } = store;
	const prepare = db.prepare.bind(db);
	let denied = () => false;
	vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		// The selection is recorded first, and the handoff after that.
		if (sql.includes("INSERT INTO retrieval_exposures") && !denied())
			denied = writeBeforeLock(db, dbPath, (other) => deny(undefined, other));
		return prepare(sql);
	});
	expect(run()).toBe('{"continue":true}');
	expect(denied()).toBe(true);
	expect(statuses()).toEqual({ delivery_status: "failed", handoff_status: "failed" });
});

it("takes the handoff back when access ends right after it was recorded", () => {
	const { store, dbPath, deny } = fixture;
	const handedOff = { delivery_status: "handed_off", handoff_status: "handed_off" };
	const denied = writeAfterCommit(
		store.db,
		dbPath,
		(other) => deny(undefined, other),
		() => isDeepStrictEqual({ ...(statuses() as object) }, handedOff),
	);
	expect(run()).toBe('{"continue":true}');
	expect(denied()).toBe(true);
	expect(statuses()).toEqual({ delivery_status: "failed", handoff_status: "failed" });
});

it.each<[string, Partial<FileContextRunnerOptions>]>([
	["is recorded later", { deferDelivery: true }],
	["isn't recorded", { ledgerEnabled: () => false }],
])("doesn't wait for another writer when the handoff %s", (_name, options) => {
	const { store, spaces, dbPath, deny } = fixture;
	const recordAttempt = vi.fn();
	const locked = writeBeforeLock(store.db, dbPath, () => {});
	expect(run({ recordAttempt, ...options })).toContain(spaces.unauthorizedTitle);
	expect(locked()).toBe(false);
	deny();
	expect(run({ recordAttempt, ...options })).toBe('{"continue":true}');
});

it("gives no text of an earlier version", () => {
	const { store, spaces, dbPath } = fixture;
	const tokens = store.sourceTokens.bind(store);
	const made = vi.spyOn(store, "sourceTokens").mockImplementation((ids) => {
		const other = connect(dbPath);
		other
			.prepare("UPDATE memory_items SET title = 'Edited' WHERE id = ?")
			.run(spaces.unauthorizedId);
		other.close();
		return tokens(ids);
	});
	expect(run()).toBe('{"continue":true}');
	expect(made).toHaveBeenCalledOnce();
	made.mockRestore();
	expect(run()).toContain("Edited");
});
