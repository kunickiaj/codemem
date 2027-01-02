/*
 * An import can leave an active memory that has a deletion time. It is deleted, so no read that
 * feeds a pack or a list may return it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { automaticSummarySession } from "./automatic-continuity.js";
import * as embeddings from "./embeddings.js";
import { buildMemoryPack, buildMemoryPackAsync, buildMemoryPackWithTrace } from "./pack.js";
import { findByConcept } from "./ref-queries.js";
import { search } from "./search.js";
import { MemoryStore } from "./store.js";
import { rankAllTextMatches } from "./text-ranking.js";
import * as vectors from "./vectors.js";

vi.mock("./embeddings.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./embeddings.js")>()),
	getEmbeddingClient: vi.fn(),
	embedTexts: vi.fn(),
	resolveEmbeddingClientVectorIdentityLabel: vi.fn(() => "synthetic-model"),
}));

const filters = { project: "garden" };
const vector = new Float32Array(384).fill(0.1);

let store: MemoryStore;
let live: number;
let deleted: number;
let deletedSummary: number;

function remember(session: number, kind: string, title: string) {
	const id = store.remember(
		session,
		kind,
		title,
		`${title} keeps the orchid beds watered. 한국어검색기능`,
		0.9,
	);
	const body = store.db.prepare("SELECT body_text FROM memory_items WHERE id = ?").get(id) as {
		body_text: string;
	};
	const chunk = `${title}\n${body.body_text}`;
	store.db
		.prepare(
			"INSERT INTO memory_vectors(embedding, memory_id, chunk_index, content_hash, model) VALUES (?, ?, 0, ?, 'synthetic-model')",
		)
		.run(embeddings.serializeFloat32(vector), BigInt(id), embeddings.hashText(chunk));
	return id;
}

beforeEach(async () => {
	vi.mocked(embeddings.getEmbeddingClient).mockResolvedValue(null);
	vi.mocked(embeddings.embedTexts).mockResolvedValue([vector]);
	store = new MemoryStore(":memory:");
	const session = store.getOrCreateSessionForOpencodeSession({
		opencodeSessionId: "synthetic-deleted",
		project: filters.project,
	});
	live = remember(session, "decision", "Orchid schedule");
	deleted = remember(session, "decision", "Orchid withdrawn schedule");
	deletedSummary = remember(session, "session_summary", "Withdrawn recap");
	await store.flushPendingVectorWrites();
	store.db
		.prepare(
			"INSERT OR IGNORE INTO memory_concept_refs(memory_id, concept) VALUES (?, 'orchid'), (?, 'orchid')",
		)
		.run(live, deleted);
	store.db
		.prepare("UPDATE memory_items SET deleted_at = ? WHERE id IN (?, ?)")
		.run("2026-01-01T00:00:00Z", deleted, deletedSummary);
});

afterEach(async () => {
	await store.flushPendingVectorWrites();
	store.close();
	vi.clearAllMocks();
});

const ids = (rows: ReadonlyArray<{ id: number }>) => rows.map((row) => row.id).sort();

describe("an active memory with a deletion time", () => {
	it.each([
		["text search", () => search(store, "orchid", 10, filters)],
		["substring search", () => search(store, "검색", 10, filters)],
		["the timeline around a search", () => store.timeline("orchid", null, 5, 5, filters)],
		["the timeline around a live one", () => store.timeline(null, live, 5, 5, filters)],
		["recent memories", () => store.recent(10, filters)],
		["recent memories of a kind", () => store.recentByKinds(["decision"], 10, filters)],
		["explain by ID", () => store.explain(null, [deleted, live], 10, filters).items],
	])("is left out of %s", (_name, read) => {
		const found = ids(read());

		expect(found).toContain(live);
		expect(found).not.toContain(deleted);
		expect(found).not.toContain(deletedSummary);
	});

	it("can't be the middle of a timeline", () => {
		expect(store.timeline(null, deleted, 5, 5, filters)).toEqual([]);
	});

	it("is left out of semantic search", async () => {
		vi.mocked(embeddings.getEmbeddingClient).mockResolvedValue({
			model: "synthetic-model",
			dimensions: 384,
			embed: vi.fn(async () => [vector]),
		} as never);

		const found = await vectors.semanticSearch(store.db, "orchid", 10, filters, {
			actorId: store.actorId,
			deviceId: store.deviceId,
		});

		expect(ids(found)).toEqual([live]);
	});

	it("is left out of a ranking of every text match", () => {
		const request = { match: "orchid", join: "", clauses: [], params: [], limit: 10 };

		const found = rankAllTextMatches(store.db, request) as Array<{ id: number }>;

		expect(ids(found)).toEqual([live]);
	});

	it("is left out of a lookup by concept", () => {
		const context = () => ({
			...{ actorId: store.actorId, deviceId: store.deviceId },
			...{ claimedDeviceIds: [], legacyActorIds: [], enforceScopeVisibility: false },
		});

		const found = findByConcept(store.db, "orchid", context as never);

		expect(ids(found)).toEqual([live]);
	});

	it("is left out of a pack when semantic ranking still names it", async () => {
		const row = store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(deleted) as object;
		vi.spyOn(vectors, "semanticSearch").mockResolvedValue([{ ...row, score: 1 } as never]);

		const pack = await buildMemoryPackAsync(store, "orchid", 10, null, filters);

		expect(pack.item_ids).toContain(live);
		expect(pack.item_ids).not.toContain(deleted);
	});

	it("doesn't count an earlier pack that named it", () => {
		store.db
			.prepare(
				`INSERT INTO usage_events(
					session_id, event, tokens_read, tokens_written, tokens_saved, created_at, metadata_json
				) VALUES (NULL, 'pack', 999, 0, 0, '2026-01-01T00:00:00.000Z', ?)`,
			)
			.run(JSON.stringify({ project: "garden", pack_item_ids: [deleted], pack_tokens: 999 }));

		expect(buildMemoryPack(store, "orchid", 10, null, filters).metrics.pack_delta_available).toBe(
			false,
		);
	});

	it.each(["orchid", "no match at all", "recall orchid", "list tasks for orchid"])(
		"is left out of a pack for %j",
		(query) => {
			const { response } = buildMemoryPackWithTrace(store, query, 10, null, filters);

			expect(response.item_ids).not.toContain(deleted);
			expect(response.item_ids).not.toContain(deletedSummary);
			expect(response.item_ids).toContain(live);
		},
	);
});

it("doesn't let a deleted summary decide which session an automatic pack continues", () => {
	const stream = (streamId: string) =>
		store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "synthetic-moved",
			streamId,
			project: filters.project,
		});
	const kept = stream("kept");
	const withdrawn = stream("withdrawn");
	store.remember(kept, "session_summary", "Kept recap", "Orchid beds watered.", 0.9);
	const newer = store.remember(
		withdrawn,
		"session_summary",
		"Newer recap",
		"Orchid beds withdrawn.",
		0.9,
	);
	store.db
		.prepare("UPDATE memory_items SET created_at = '2099-01-01T00:00:00Z' WHERE id = ?")
		.run(newer);
	store.db
		.prepare("UPDATE memory_items SET deleted_at = '2027-01-02T00:00:00Z' WHERE id = ?")
		.run(newer);

	const chosen = automaticSummarySession(
		store.db,
		{ source: "opencode", hostSessionId: "synthetic-moved" },
		filters.project,
	);

	expect(chosen).toBe(kept);
});

it("saves a new memory instead of returning one with a deletion time", () => {
	const again = (streamId: string) =>
		store.remember(
			store.getOrCreateSessionForOpencodeSession({
				opencodeSessionId: streamId,
				project: filters.project,
			}),
			"discovery",
			"Orchid feed schedule",
			"Feed on Fridays.",
			0.9,
		);
	const deleted = again("synthetic-first");
	store.db
		.prepare("UPDATE memory_items SET deleted_at = '2027-01-01T00:00:00Z' WHERE id = ?")
		.run(deleted);

	expect(again("synthetic-second")).not.toBe(deleted);
});
