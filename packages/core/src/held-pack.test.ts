/* A pack whose memories stop being readable, or change, while it is made isn't given out. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withheldSessionsSql } from "./filters.js";
import { holdPack } from "./held-pack.js";
import { SourcesUnavailableError } from "./held-sources.js";
import { assemblePackArtifacts } from "./pack.js";
import { sharingReads } from "./shared-reads.js";
import {
	type DeniableStore,
	onPrepare,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-held-pack-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await fixture.store.closeAsync();
	rmSync(dir, { recursive: true, force: true });
});

const build = (onSources?: (tokens: readonly string[]) => void) =>
	fixture.store.buildMemoryPackAsync(
		fixture.spaces.query,
		10,
		2000,
		undefined,
		undefined,
		undefined,
		{ onSources },
	);

it("is made again when access to a memory ended while it was assembled", async () => {
	const { spaces, dbPath, deny } = fixture;
	expect((await build()).item_ids).toContain(spaces.unauthorizedId);
	const denied = writeBefore("SELECT store_id FROM store_identity", dbPath, (db) =>
		deny(undefined, db),
	);
	const { item_ids, pack_text } = await build();
	expect(denied()).toBe(true);
	expect(item_ids).toContain(spaces.authorizedId);
	expect(item_ids).not.toContain(spaces.unauthorizedId);
	expect(pack_text).not.toContain(spaces.unauthorizedTitle);
});

it("isn't given out when a memory changes during each try", async () => {
	const { store, spaces } = fixture;
	let changes = 0;
	const prepare = store.db.prepare.bind(store.db);
	vi.spyOn(store.db, "prepare").mockImplementation((sql: string) => {
		if (sql.includes("SELECT store_id FROM store_identity")) {
			changes += 1;
			prepare("UPDATE memory_items SET title = ? WHERE id = ?").run(
				`Edited ${changes}`,
				spaces.authorizedId,
			);
		}
		return prepare(sql);
	});
	await expect(build()).rejects.toThrow(SourcesUnavailableError);
	expect(changes).toBe(4);
});

it("isn't given out when access ends while its use is recorded", async () => {
	const { deny } = fixture;
	const denied = onPrepare("INSERT INTO usage_events", (db) => deny(undefined, db));
	await expect(build()).rejects.toThrow(SourcesUnavailableError);
	expect(denied()).toBe(true);
});

it("has no tokens when one of its memories isn't readable", () => {
	const { store, spaces, deny } = fixture;
	const artifacts = store.buildMemoryPackWithTrace(spaces.query, 10, 2000);
	deny();
	expect(holdPack(store, () => artifacts).sources).toBeNull();
});

it("may name a memory that the last pack had and that isn't readable any more", () => {
	const { store, spaces, deny } = fixture;
	deny();
	const { response, trace } = store.buildMemoryPackWithTrace(spaces.query, 10, 2000);
	const metrics = { ...response.metrics, removed_ids: [spaces.unauthorizedId] };
	const held = holdPack(store, () => ({ response: { ...response, metrics }, trace }));
	expect(held.sources?.length).toBeGreaterThan(0);
});

it("gives a token for each memory in it", async () => {
	const { store, spaces, deny } = fixture;
	let tokens: readonly string[] = [];
	const { item_ids } = await build((made) => {
		tokens = made;
	});
	expect(tokens.map((token) => Number(token.split(".")[0])).sort()).toEqual([...item_ids].sort());
	expect(() => store.assertStillReadable(tokens)).not.toThrow();
	deny();
	expect(store.stillReadable(tokens).size).toBe(tokens.length - 1);
	expect(spaces.allIds.length).toBeGreaterThanOrEqual(tokens.length);
	expect(() => store.assertStillReadable(tokens)).toThrow(SourcesUnavailableError);
});

it("reads a last time after the waits of closing and before the store is closed", async () => {
	const { store } = fixture;
	const steps: string[] = [];
	vi.spyOn(store, "flushPendingVectorWrites").mockImplementation(async () => {
		steps.push("waited");
	});
	await store.closeAsync(() => {
		steps.push(store.db.open ? "read" : "closed");
	});
	expect(steps).toEqual(["waited", "read"]);
	expect(store.db.open).toBe(false);
});

it("closes the store when the last read fails", async () => {
	const { store } = fixture;
	const failed = store.closeAsync(() => {
		throw new SourcesUnavailableError();
	});
	await expect(failed).rejects.toThrow(SourcesUnavailableError);
	expect(store.db.open).toBe(false);
	// The cleanup closes it again, which returns the same promise.
	fixture = { ...fixture, store: { closeAsync: async () => undefined } as never };
});

it("looks the withheld sessions up once, with the same memories as separate lookups", () => {
	const { store, spaces, deny } = fixture;
	deny();
	store.db.prepare("UPDATE sessions SET project = 'atlas'").run();
	store.db.prepare("UPDATE memory_items SET project = 'atlas'").run();
	const assemble = () =>
		assemblePackArtifacts(store, {
			context: spaces.query,
			limit: 10,
			tokenBudget: 2000,
			filters: { project: "atlas" },
			semanticResults: [],
			compact: undefined,
			compactDetailCount: undefined,
			compressionMode: "balanced",
			automaticContext: undefined,
		});
	const separate = store.db.transaction(assemble)();
	const prepare = vi.spyOn(store.db, "prepare");
	const { artifacts } = holdPack(store, assemble);
	const lookups = prepare.mock.calls.filter(([sql]) => sql.includes("DISTINCT session_id"));
	const embedded = prepare.mock.calls.filter(
		([sql]) => sql.includes("sessions.id IN") && sql.includes("other_spaces"),
	);

	expect(lookups).toHaveLength(1);
	expect(embedded).toHaveLength(0);
	expect(artifacts.response.item_ids).toContain(spaces.authorizedId);
	expect(artifacts.response).toEqual(separate.response);
});

it("doesn't keep the withheld sessions for the next pack", () => {
	const { store, spaces, deny } = fixture;
	const withheld = () =>
		sharingReads(store.db, () => withheldSessionsSql(store.ownershipFilterContext())?.params);
	expect(() => withheld()).toThrow("shared_reads_transaction_required");
	expect(store.db.transaction(withheld)()).toBeUndefined();
	deny();
	expect(store.db.transaction(withheld)()).toEqual([JSON.stringify([spaces.sessionId])]);
});
