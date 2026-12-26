/* A pack's token leaves out two columns that background work fills in, because no pack shows them. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHeldDistillReport } from "./distill.js";
import { draftDistillRule } from "./distill-draft.js";
import { judgeDistillReport } from "./distill-judge.js";
import { createFileContextRunner } from "./file-context.js";
import { packSources } from "./held-pack.js";
import { assertMayAsk } from "./held-sources.js";
import type { IngestOptions } from "./ingest-pipeline.js";
import { aiBackfillStructuredContent } from "./maintenance/ai-structured.js";
import { backfillMemoryDedupKeys } from "./maintenance.js";
import { flushRawEvents } from "./raw-event-flush.js";
import { NOT_IN_PACKS, sourceTokens, type TokenCoverage } from "./source-tokens.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-pack-tokens-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const tokenOf = (id: number, covers: TokenCoverage) =>
	sourceTokens(fixture.store, [id], covers).get(id) as string;
const holds = (token: string) => fixture.store.stillReadable([token]).size === 1;
const columns = () =>
	fixture.store.db
		.prepare("SELECT name FROM pragma_table_info('memory_items') WHERE pk = 0")
		.pluck()
		.all() as string[];

/** The columns that can change without ending the token. */
function uncovered(covers: TokenCoverage): string[] {
	const { db } = fixture.store;
	const id = fixture.spaces.authorizedId;
	db.pragma("foreign_keys = OFF");
	return columns().filter((column) => {
		const token = tokenOf(id, covers);
		db.exec("SAVEPOINT change");
		db.prepare(`UPDATE memory_items SET ${column} = ? WHERE id = ?`).run("7", id);
		const held = holds(token);
		db.exec("ROLLBACK TO change; RELEASE change");
		return held;
	});
}

describe("what a source token covers", () => {
	it("is every column but two for a pack, and every column otherwise", () => {
		expect(uncovered("pack").sort()).toEqual(["dedup_key", "updated_at"]);
		expect([...NOT_IN_PACKS].sort()).toEqual(["dedup_key", "updated_at"]);
		expect(uncovered("row")).toEqual([]);
	});

	it("includes a column that is added later", () => {
		fixture.store.db.exec("ALTER TABLE memory_items ADD COLUMN added_later TEXT");
		expect(columns()).toContain("added_later");
		expect(uncovered("pack")).not.toContain("added_later");
	});

	it("isn't changed for a pack by the job that fills in dedup keys", () => {
		const { store, spaces } = fixture;
		store.db.exec("UPDATE memory_items SET dedup_key = NULL, updated_at = '2026-04-01'");
		const [pack, row] = [tokenOf(spaces.authorizedId, "pack"), tokenOf(spaces.authorizedId, "row")];
		expect(backfillMemoryDedupKeys(store.db).updated).toBeGreaterThan(0);
		expect(store.get(spaces.authorizedId)?.updated_at).not.toBe("2026-04-01");
		expect(holds(pack)).toBe(true);
		expect(holds(row)).toBe(false);
	});

	it("differs between a pack and a row, so that neither stands for the other", () => {
		const pack = tokenOf(fixture.spaces.authorizedId, "pack");
		expect(holds(pack.replace(".pack", ""))).toBe(false);
		expect(holds(tokenOf(fixture.spaces.authorizedId, "row").replace(".", ".pack."))).toBe(false);
	});
});

it("gives a plugin the tokens of merged memories too, and none for a memory that was left out", () => {
	const { store, spaces } = fixture;
	const [shown, merged, left] = [spaces.authorizedId, spaces.unauthorizedId, spaces.personalId];
	const tokens = [shown, merged, left].map((id) => tokenOf(id, "pack"));
	const pack = store.buildMemoryPack(spaces.query, 1);
	const item = { ...pack.items[0], id: shown, duplicate_ids: [merged] } as (typeof pack.items)[0];
	const metrics = { ...pack.metrics, pack_item_ids: [shown], added_ids: [], retained_ids: [] };
	const response = {
		...pack,
		items: [item],
		item_ids: [shown],
		rendered_items: [],
		metrics: { ...metrics, removed_ids: [left] },
	};
	expect(packSources(response, tokens).sort()).toEqual(tokens.slice(0, 2).sort());
	expect(() => packSources(response, tokens.slice(0, 1))).toThrow("no source token");
	expect(() => packSources({ ...response, more: 1 } as never, tokens)).toThrow("no source token");
});

it("checks tokens of both kinds against one state of the store", () => {
	const { store, spaces, dbPath, deny } = fixture;
	const id = spaces.unauthorizedId;
	const both = [tokenOf(id, "row"), tokenOf(id, "pack")];
	const transaction = store.db.transaction.bind(store.db);
	const prepare = vi.spyOn(store.db, "prepare");
	let written = false;
	// Another process writes after the first kind was read, and before the second is.
	const spy = vi.spyOn(store.db, "transaction").mockImplementation(((read: () => unknown) => {
		const started = prepare.mock.calls.some(([query]) => query.includes("FROM store_identity"));
		if (started && !written) {
			written = true;
			const other = new BetterSqlite3(dbPath);
			deny(spaces.unauthorizedScopeId, other);
			other.close();
		}
		return transaction(read);
	}) as never);
	expect(store.stillReadable(both)).toEqual(new Set(both));
	expect(written).toBe(true);
	spy.mockRestore();
	prepare.mockRestore();
	expect(store.stillReadable(both).size).toBe(0);
});

describe("access to an unchanged memory", () => {
	it("is looked up at each check of a pack's token", () => {
		const { store, spaces, deny } = fixture;
		const token = tokenOf(spaces.unauthorizedId, "pack");
		const other = tokenOf(spaces.authorizedId, "pack");
		const row = store.get(spaces.unauthorizedId);
		deny();
		expect(store.stillReadable([token, other])).toEqual(new Set([other]));
		store.db.exec("DELETE FROM space_read_denials");
		expect(holds(token)).toBe(true);
		store.db
			.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ?")
			.run(spaces.unauthorizedScopeId);
		expect(store.stillReadable([token, other])).toEqual(new Set([other]));
		store.db
			.prepare("UPDATE scope_memberships SET status = 'active' WHERE scope_id = ?")
			.run(spaces.unauthorizedScopeId);
		expect(holds(token)).toBe(true);
		expect(store.get(spaces.unauthorizedId)).toEqual(row);
	});
});

/** What `render` gives out with one value in both columns, and with another. */
async function rendered(render: () => unknown): Promise<[string, string]> {
	const outputs: string[] = [];
	// A score that depends on a memory's age would change with the clock.
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-05-01") });
	for (const [key, at] of [
		["planted-one", "2031-01-02T03:04:05.678Z"],
		["planted-two", "2019-09-08T07:06:05.432Z"],
	]) {
		fixture.store.db.exec("SAVEPOINT render");
		fixture.store.db
			.prepare("UPDATE memory_items SET dedup_key = ? || id, updated_at = ?")
			.run(key, at);
		outputs.push(JSON.stringify(await render()));
		fixture.store.db.exec("ROLLBACK TO render; RELEASE render");
	}
	return outputs as [string, string];
}

const recorded: string[] = [];
const ask = async (system: string, user: string) => {
	recorded.push(system, user);
	return "LESSON: keep";
};
const distilled = () =>
	buildHeldDistillReport(fixture.store, { minRecurrence: 1, includeDocumented: true });

const RENDERERS: Record<string, () => unknown> = {
	"a pack": () => fixture.store.buildMemoryPackWithTrace(fixture.spaces.query, 10),
	"a compact pack": () =>
		fixture.store.buildMemoryPackWithTrace(fixture.spaces.query, 10, null, undefined, {
			compact: true,
			compactDetailCount: 1,
			compressionMode: "ids",
		}),
	"a pack trace": () => fixture.store.buildMemoryPackTrace(fixture.spaces.query, 10),
	"context for a file": () =>
		createFileContextRunner({
			getStore: () => fixture.store,
			sourceSessionId: "talk",
			ledgerEnabled: () => false,
		}).run({ relativePath: "garden.ts", project: null, fileMtimeMs: 0 }),
	"a distill report": async () => (await distilled()).report,
	"a distill judge's request": async () => {
		recorded.length = 0;
		const { report, sources } = await distilled();
		await judgeDistillReport(report, ask, { sources, concurrency: 1 });
		return [...recorded];
	},
	"a distill rule's request": async () => {
		recorded.length = 0;
		const { report, sources } = await distilled();
		const candidate = report.candidates[0];
		if (!candidate) throw new Error("no candidate");
		await draftDistillRule(candidate, ask, sources);
		return [...recorded];
	},
	"a request to restructure a memory": async () => {
		recorded.length = 0;
		const observer = {
			getStatus: () => ({ model: "fixture", provider: "fixture" }),
			observeStructuredJson: async (system: string, user: string) => {
				recorded.push(system, user);
				return { raw: "{}", parsed: { narrative: null, facts: [], concepts: [] } };
			},
		};
		await aiBackfillStructuredContent(fixture.store.db, {
			observer: observer as never,
			overwrite: true,
			dryRun: true,
		});
		return [...recorded];
	},
};

describe("neither of the two columns is given out", () => {
	beforeEach(() => {
		const { store, spaces } = fixture;
		store.db.exec("UPDATE memory_items SET kind = 'discovery', body_text = title || ' body'");
		store.db
			.prepare(`INSERT INTO memory_file_refs(memory_id, file_path, relation)
				VALUES (?, 'garden.ts', 'modified')`)
			.run(spaces.authorizedId);
	});

	it.each(Object.keys(RENDERERS))("by %s", async (name) => {
		const title = fixture.store.get(fixture.spaces.authorizedId)?.title;
		const [one, two] = await rendered(RENDERERS[name] as () => unknown);
		expect(one).toContain(title);
		expect(one).toBe(two);
		expect(one).not.toMatch(/planted-|2031-01-02|dedup_key|updated_at/);
	});

	it("by a request to extract memories from a conversation", async () => {
		const { store, spaces } = fixture;
		const sent: string[] = [];
		const observer = {
			observe: async (system: string, user: string) => {
				assertMayAsk();
				sent.push(system, user);
				return { raw: "", parsed: null, provider: "test", model: "test" };
			},
			getStatus: () => ({ provider: "test", model: "test", runtime: "api_http", auth: {} }),
		};
		store.db.exec(
			"UPDATE memory_items SET dedup_key = 'planted-' || id, updated_at = '2031-01-02'",
		);
		const text = `What about ${store.get(spaces.authorizedId)?.title}?`;
		store.recordRawEvent({
			opencodeSessionId: "talk",
			eventId: "one",
			eventType: "user_prompt",
			payload: { type: "user_prompt", prompt_text: text },
			tsWallMs: Date.now() - 1000,
		});
		store.updateRawEventSessionMeta({ opencodeSessionId: "talk", lastSeenTsWallMs: Date.now() });
		await flushRawEvents(store, { observer } as unknown as IngestOptions, {
			opencodeSessionId: "talk",
			maxEvents: 100,
		}).catch(() => undefined);
		expect(sent.join()).toContain(text);
		expect(sent.join()).not.toMatch(/planted-|2031-01-02/);
	});
});
