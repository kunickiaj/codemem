/* Which tools give out the columns that a pack's token leaves out, and that those tools still notice. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
	writeBeforeLock,
} from "../../core/src/space-denial-test-fixtures.js";
import { callCodememToolLocally } from "./local-call.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-released-columns-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PROJECT", "mixed-domain-fixture");
	fixture = await openDeniableStore(dir);
	fixture.store.db.exec(
		"UPDATE memory_items SET dedup_key = 'planted-' || id, updated_at = '2031-01-02T03:04:05.678Z'",
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const query = () => ({ query: fixture.spaces.query });
const id = () => fixture.spaces.unauthorizedId;
const call = async (tool: string, args: Record<string, unknown>) =>
	JSON.stringify(await callCodememToolLocally(fixture.store, tool as never, args));

it.each([
	["memory_search", query],
	["memory_search_index", query],
	["memory_explain", query],
	["memory_pack", () => ({ context: fixture.spaces.query })],
	["memory_pack", () => ({ context: fixture.spaces.query, compact: true })],
	["memory_get_observations", () => ({ ids: [id()], compact: true })],
	["memory_distill_candidates", () => ({ min_recurrence: 1, include_documented: true })],
])("%s gives out neither column", async (tool, args) => {
	const text = await call(tool, args());
	expect(text).toContain("mixed-domain fixture memory");
	expect(text).not.toMatch(/planted-|2031-01-02|dedup_key|updated_at/);
});

it.each([
	["memory_recent", () => ({})],
	["memory_get", () => ({ memory_id: id() })],
	["memory_get_observations", () => ({ ids: [id()] })],
	["memory_timeline", () => ({ memory_id: id() })],
	["memory_expand", () => ({ ids: [id()] })],
])("%s shows when a memory was updated, and notices a change of it", async (tool, args) => {
	const { store, dbPath, spaces } = fixture;
	const text = await call(tool, args());
	expect(text).toContain("2031-01-02");
	const changed = writeBeforeLock(store.db, dbPath, (db) =>
		db.exec("UPDATE memory_items SET updated_at = '2032-01-01'"),
	);
	expect(await call(tool, args())).not.toContain(spaces.unauthorizedTitle);
	expect(changed()).toBe(true);
});
