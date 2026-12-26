/* Where a used memory was between its use and now doesn't withhold the conversation. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { recordRetrievalSurface } from "./retrieval-surface-ledger.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import { isSessionWithheld } from "./withheld-sessions.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-withheld-moves-"));
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function use(memoryId: number, streamId: string) {
	const at = new Date().toISOString();
	const outcome = recordRetrievalSurface(fixture.store.db, {
		attemptId: randomUUID(),
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [memoryId],
		recorderVersion: "test",
		source: "opencode",
		streamId,
	});
	expect(outcome).toMatchObject({ ok: true });
}

const withheld = (streamId: string) =>
	isSessionWithheld(fixture.store, { source: "opencode", streamId });

const move = (memoryId: number, scopeId: string) =>
	fixture.store.db
		.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?")
		.run(scopeId, memoryId);

it("goes by the Space of the use and that of now, also for text written in between", () => {
	const { store, spaces, deny } = fixture;
	const id = spaces.personalId;
	const readable = store.get(id)?.scope_id as string;
	use(id, "before");
	move(id, spaces.unauthorizedScopeId);
	store.db.prepare("UPDATE memory_items SET title = 'Written there' WHERE id = ?").run(id);
	use(id, "during");
	deny();
	expect(["before", "during"].map(withheld)).toEqual([true, true]);
	expect(store.get(id)).toBeNull();

	move(id, readable);
	expect(store.get(id)?.title).toBe("Written there");
	use(id, "after");
	expect(["before", "during", "after"].map(withheld)).toEqual([false, true, false]);
});

it("goes by another copy with the same key when the used one was deleted in a refused Space", () => {
	const { store, spaces, deny } = fixture;
	const { personalId, authorizedId, unauthorizedScopeId } = spaces;
	const key = store.db.prepare("UPDATE memory_items SET import_key = 'same' WHERE id = ?");
	key.run(personalId);
	use(personalId, "before");
	deny();
	move(personalId, unauthorizedScopeId);
	key.run(authorizedId);
	expect(withheld("before")).toBe(true);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(personalId);
	expect(withheld("before")).toBe(false);
	move(authorizedId, unauthorizedScopeId);
	expect(withheld("before")).toBe(true);
});
