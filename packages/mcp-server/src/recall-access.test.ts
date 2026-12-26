/* A tool gives no memories when access to one of them ends while their use is recorded. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
	writeAfterCommit,
	writeBeforeLock,
} from "../../core/src/space-denial-test-fixtures.js";
import { callCodememToolLocally } from "./local-call.js";
import { withMcpRetrieval } from "./mcp-retrieval-ledger.js";
import type { ToolRegistrationContext } from "./tool-context.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-recall-access-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PROJECT", "mixed-domain-fixture");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const attempts = () =>
	fixture.store.db
		.prepare(`SELECT retrieval_status, delivery_status, selected_count FROM retrieval_attempts
			ORDER BY rowid`)
		.all();

const TOOLS = [
	["memory_search", () => ({ query: fixture.spaces.query })],
	["memory_recent", () => ({})],
	["memory_get", () => ({ memory_id: fixture.spaces.unauthorizedId })],
	["memory_pack", () => ({ context: fixture.spaces.query })],
] as const;

it.each(TOOLS)("%s gives nothing and records no handoff", async (tool, args) => {
	const { store, spaces, dbPath, deny } = fixture;
	const call = async () => JSON.stringify(await callCodememToolLocally(store, tool, args()));
	expect(await call()).toContain(spaces.unauthorizedTitle);
	expect(attempts()).toMatchObject([{ delivery_status: "handed_off" }]);
	const denied = writeBeforeLock(store.db, dbPath, (db) => deny(undefined, db));
	expect(await call()).not.toContain(spaces.unauthorizedTitle);
	expect(denied()).toBe(true);
	expect(attempts().at(-1)).toEqual({
		retrieval_status: "failed",
		delivery_status: "not_attempted",
		selected_count: 0,
	});
});

it.each(TOOLS)("%s takes the handoff back when access ends right after", async (tool, args) => {
	const { store, spaces, dbPath, deny } = fixture;
	const call = async () => JSON.stringify(await callCodememToolLocally(store, tool, args()));
	const denied = writeAfterCommit(store.db, dbPath, (db) => deny(undefined, db));
	expect(await call()).not.toContain(spaces.unauthorizedTitle);
	expect(denied()).toBe(true);
	// The use stays recorded, and nothing claims that the text was handed over.
	expect(attempts()).toEqual([
		{
			retrieval_status: "succeeded",
			delivery_status: "failed",
			selected_count: expect.any(Number),
		},
	]);
	const handoffs = store.db.prepare("SELECT DISTINCT handoff_status FROM retrieval_exposures");
	expect(handoffs.pluck().all()).toEqual(["failed"]);
	store.db.exec("DELETE FROM space_read_denials");
	expect(await call()).toContain(spaces.unauthorizedTitle);
	expect(attempts().at(-1)).toMatchObject({ delivery_status: "handed_off" });
});

describe("a retrieval of one memory", () => {
	const contextWith = (more: Partial<ToolRegistrationContext>) =>
		({
			store: fixture.store,
			callIdentity: () => undefined,
			captureRetrievalLedger: true,
			retrievalLedgerScopeId: "talk",
			retrievalLedgerRequestId: "call-1",
			retrievalLedgerIdentityMode: "stateless",
			...more,
		}) as ToolRegistrationContext;
	const retrieve = (context = contextWith({})) => {
		const { store, spaces } = fixture;
		const id = spaces.unauthorizedId;
		return withMcpRetrieval(
			context,
			{ surface: "mcp_get", toolName: "memory_get", toolArguments: { memory_id: id } },
			() => ({ value: { title: store.get(id)?.title }, memoryIds: [id] }),
		);
	};

	it("keeps the handoff of an earlier call when a repeated one gives nothing", async () => {
		const { store, spaces, dbPath, deny } = fixture;
		expect(JSON.stringify(await retrieve())).toContain(spaces.unauthorizedTitle);
		const denied = writeAfterCommit(store.db, dbPath, (db) => deny(undefined, db));
		expect(JSON.stringify(await retrieve())).not.toContain(spaces.unauthorizedTitle);
		expect(denied()).toBe(true);
		expect(attempts()).toMatchObject([{ delivery_status: "handed_off" }]);
	});

	it.each(["session", "stateless"] as const)(
		"gets a record of its own when it's repeated after a withdrawal (%s)",
		async (mode) => {
			const { store, spaces, dbPath, deny } = fixture;
			const context = contextWith({ retrievalLedgerIdentityMode: mode });
			const call = () => retrieve(context);
			writeAfterCommit(store.db, dbPath, (db) => deny(undefined, db));
			await call();
			store.db.exec("DELETE FROM space_read_denials");
			expect(JSON.stringify(await call())).toContain(spaces.unauthorizedTitle);
			expect(attempts()).toMatchObject([
				{ delivery_status: "failed" },
				{ delivery_status: "handed_off" },
			]);
		},
	);

	it("records what a repeated call gives out when it finds other memories", async () => {
		const { store, spaces, dbPath, deny } = fixture;
		let ids = [spaces.authorizedId];
		const call = () =>
			withMcpRetrieval(
				contextWith({}),
				{ surface: "mcp_recent", toolName: "memory_recent", toolArguments: {} },
				() => ({ value: { titles: ids.map((id) => store.get(id)?.title) }, memoryIds: ids }),
			);
		await call();
		ids = [spaces.unauthorizedId];
		expect(JSON.stringify(await call())).toContain(spaces.unauthorizedTitle);
		const used = store.db.prepare("SELECT memory_id FROM retrieval_exposures ORDER BY rowid");
		expect(used.pluck().all()).toEqual([spaces.authorizedId, spaces.unauthorizedId]);
		// Only the record that a call stored itself is taken back.
		writeAfterCommit(store.db, dbPath, (db) => deny(undefined, db));
		expect(JSON.stringify(await call())).not.toContain(spaces.unauthorizedTitle);
		expect(
			attempts().map((attempt) => (attempt as { delivery_status: string }).delivery_status),
		).toEqual(["handed_off", "handed_off", "failed"]);
	});

	it("doesn't wait for another writer when nothing is recorded", async () => {
		const { store, spaces, dbPath, deny } = fixture;
		const locked = writeBeforeLock(store.db, dbPath, () => {});
		const give = async () =>
			JSON.stringify(await retrieve(contextWith({ captureRetrievalLedger: false })));
		expect(await give()).toContain(spaces.unauthorizedTitle);
		expect(locked()).toBe(false);
		const { sourceTokens } = store;
		vi.spyOn(store, "sourceTokens").mockImplementationOnce((ids) => {
			const tokens = sourceTokens.call(store, ids);
			deny();
			return tokens;
		});
		expect(await give()).not.toContain(spaces.unauthorizedTitle);
	});
});

it.each(TOOLS)("%s gives no text of an earlier version", async (tool, args) => {
	const { store, spaces, dbPath } = fixture;
	const call = async () => JSON.stringify(await callCodememToolLocally(store, tool, args()));
	const tokens = store.sourceTokens.bind(store);
	const made = vi.spyOn(store, "sourceTokens").mockImplementation((ids) => {
		const other = connect(dbPath);
		other
			.prepare("UPDATE memory_items SET title = 'Edited' WHERE id = ?")
			.run(spaces.unauthorizedId);
		other.close();
		return tokens(ids);
	});
	const answer = await call();
	// A pack holds its memories itself, while it is built.
	expect(made).toHaveBeenCalledTimes(tool === "memory_pack" ? 0 : 1);
	if (tool !== "memory_pack") expect(answer).not.toContain(spaces.unauthorizedTitle);
});

it("memory_pack gives nothing when access to a duplicate that it only names ended", async () => {
	const { store, spaces, dbPath, deny } = fixture;
	store.db
		.prepare(`UPDATE memory_items SET (title, body_text, kind) =
			(SELECT title, body_text, kind FROM memory_items WHERE id = ?) WHERE id = ?`)
		.run(spaces.authorizedId, spaces.unauthorizedId);
	const call = async () =>
		JSON.stringify(await callCodememToolLocally(store, "memory_pack", { context: spaces.query }));
	const { items, item_ids } = await store.buildMemoryPackAsync(spaces.query);
	expect(item_ids).not.toContain(spaces.unauthorizedId);
	expect(items.flatMap((item) => item.duplicate_ids ?? [])).toContain(spaces.unauthorizedId);
	const title = store.get(spaces.authorizedId)?.title ?? "";
	expect(await call()).toContain(title);
	const denied = writeBeforeLock(store.db, dbPath, (db) => deny(undefined, db));
	expect(await call()).not.toContain(title);
	expect(denied()).toBe(true);
});

it("gives the result when it can't be recorded", async () => {
	const { store, spaces } = fixture;
	const transaction = store.db.transaction.bind(store.db);
	const immediate = () => {
		throw new Error("database is locked");
	};
	vi.spyOn(store.db, "transaction").mockImplementation(((work: () => unknown) =>
		Object.assign(() => transaction(work)(), { immediate })) as never);
	const call = async () => JSON.stringify(await callCodememToolLocally(store, "memory_recent", {}));
	expect(await call()).toContain(spaces.unauthorizedTitle);
	expect(attempts()).toEqual([]);
});
