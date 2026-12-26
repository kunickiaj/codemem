import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect } from "./db.js";
import { exportMemories, importMemories } from "./export-import.js";
import { importedOrRecoveredCopy } from "./imported-copy.js";
import { scanSecretsRetroactive } from "./maintenance/scan-secrets.js";
import {
	commitMemoryOwnershipRecovery,
	previewMemoryOwnershipRecovery,
} from "./memory-ownership-recovery.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

/**
 * Every place in the product that adds a row to `memory_items`. Sync without a coordinator
 * sends no content of an imported or recovered copy, so a new import or recovery path must store
 * a mark that `importedOrRecoveredCopy` reads, and a new path of any kind must be listed here.
 */
const MEMORY_WRITERS = {
	"core/src/export-import.ts": [1, "import, marked"],
	"core/src/memory-ownership-recovery.ts": [1, "recovery, marked"],
	"core/src/store.ts": [1, "capture, this device's own"],
	"core/src/sync-bootstrap.ts": [1, "received from a peer"],
	"core/src/sync-replication.ts": [1, "received from a peer"],
} as const;

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const INSERT = /insert\(\s*schema\.memoryItems\s*\)|INSERT\s+(OR\s+\w+\s+)?INTO\s+memory_items\b/gi;
const TEST_CODE = /(\.test|\.eval|\.test-helper|fixtures|harness)\.ts$|(^|\/)test-|harness\//;

function productSources(): string[] {
	return readdirSync(PACKAGES).flatMap((name) => {
		const source = join(PACKAGES, name, "src");
		let files: string[];
		try {
			files = readdirSync(source, { recursive: true, encoding: "utf8" });
		} catch {
			return [];
		}
		return files
			.filter((file) => file.endsWith(".ts") && !TEST_CODE.test(file))
			.map((file) => join(source, file));
	});
}

it("lists every path that adds a memory", () => {
	const writers = productSources().flatMap((file) => {
		const inserts = readFileSync(file, "utf8").match(INSERT)?.length ?? 0;
		return inserts > 0 ? [[relative(PACKAGES, file), inserts] as const] : [];
	});
	expect(Object.fromEntries(writers)).toEqual(
		Object.fromEntries(Object.entries(MEMORY_WRITERS).map(([file, [count]]) => [file, count])),
	);
});

describe("the mark an import or recovery path stores", () => {
	let directory = "";
	let store: MemoryStore;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-import-marks-"));
		vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
		vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
		const dbPath = join(directory, "store.sqlite");
		const db = connect(dbPath);
		initTestSchema(db);
		const keysDir = join(directory, "keys");
		ensureDeviceIdentity(db, { keysDir });
		db.close();
		store = new MemoryStore(dbPath, { keysDir });
		const session = store.startSession({ cwd: directory, project: "marks" });
		store.remember(session, "discovery", "native", "native body");
	});

	afterEach(() => {
		store.close();
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	function marked(): Record<string, boolean> {
		const rows = store.db
			.prepare("SELECT title, origin_source, metadata_json FROM memory_items")
			.all() as Array<{
			title: string;
			origin_source: string | null;
			metadata_json: string | null;
		}>;
		return Object.fromEntries(rows.map((row) => [row.title, importedOrRecoveredCopy(row)]));
	}

	it("marks an imported copy and leaves the capture unmarked", () => {
		const payload = exportMemories({ dbPath: store.dbPath, allProjects: true });
		for (const memory of payload.memory_items)
			Object.assign(memory, { title: "imported", import_key: "imported" });
		importMemories(payload, { dbPath: store.dbPath });
		expect(marked()).toEqual({ native: false, imported: true });
	});

	it("marks a recovered copy, which also has a creation record", () => {
		const preview = previewMemoryOwnershipRecovery(store, { version: 1, memoryIds: [1] });
		commitMemoryOwnershipRecovery(store, {
			...preview.request,
			reviewedDigest: preview.reviewedDigest,
			operationId: "fixture_recovery_operation",
			acknowledgeOriginalsRetained: true,
		});
		const rows = store.db
			.prepare("SELECT origin_source, metadata_json FROM memory_items WHERE id > 1")
			.all() as Array<{ origin_source: string | null; metadata_json: string | null }>;
		expect(rows.map(importedOrRecoveredCopy)).toEqual([true]);
	});

	it("keeps the import mark through a redaction rule that matches it", () => {
		const payload = exportMemories({ dbPath: store.dbPath, allProjects: true });
		for (const memory of payload.memory_items)
			Object.assign(memory, {
				title: "imported",
				import_key: "imported",
				metadata_json: { note: "exported" },
			});
		importMemories(payload, { dbPath: store.dbPath });
		const scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /export/g }] });
		scanSecretsRetroactive(store.db, { scanner });
		expect(marked()).toEqual({ native: false, imported: true });
		const stored = store.db
			.prepare("SELECT metadata_json FROM memory_items WHERE title = 'imported'")
			.pluck()
			.get() as string;
		expect(stored).toContain('"source":"export"');
		expect(stored).not.toContain('"note":"exported"');
	});

	it("keeps the recovery origin through a redaction rule that matches it", () => {
		store.db
			.prepare("UPDATE memory_items SET origin_source = 'manual_recovery', body_text = ?")
			.run("manual step");
		const scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /manual/g }] });
		scanSecretsRetroactive(store.db, { scanner });
		const row = store.db.prepare("SELECT origin_source, body_text FROM memory_items").get();
		expect(row).toMatchObject({ origin_source: "manual_recovery" });
		expect(row).not.toMatchObject({ body_text: "manual step" });
	});

	it("reads unreadable metadata without logging it", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		importedOrRecoveredCopy({ origin_source: null, metadata_json: "not json: fixture text" });
		expect(warn).not.toHaveBeenCalled();
		warn.mockRestore();
	});

	it.each([
		["an earlier claude-mem import", null, '{"source":"claude-mem"}', true],
		["a recovery without its metadata", "manual_recovery", "{}", true],
		["a recovered copy without its origin source", null, '{"recovered_copy":true}', true],
		["another source", "opencode", '{"source":"observer"}', false],
		["unreadable metadata", null, "not json", false],
	])("reads %s", (_name, originSource, metadata, expected) => {
		expect(importedOrRecoveredCopy({ origin_source: originSource, metadata_json: metadata })).toBe(
			expected,
		);
	});
});
