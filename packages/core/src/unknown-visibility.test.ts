import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCorrection } from "./memory-correction.js";
import { MemoryStore } from "./store.js";
import { initTestSchema } from "./test-utils.js";

let directory: string;
let store: MemoryStore;
let sessionId: number;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-visibility-"));
	const path = join(directory, "test.sqlite");
	const raw = new Database(path);
	initTestSchema(raw);
	raw.close();
	store = new MemoryStore(path);
	sessionId = store.startSession({
		cwd: directory,
		project: "example",
		user: "user",
		toolVersion: "test",
		metadata: {},
	});
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
});

let saved = 0;

const save = (visibility?: string) => {
	saved += 1;
	return store.remember(sessionId, "discovery", `Title ${saved}`, `Body ${saved}`, 0.5, [], {
		visibility,
	});
};

const count = () => store.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get();

describe("a visibility other than private or shared", () => {
	it("is refused on save, with the allowed values", () => {
		for (const value of ["personal", "secret", "Private"]) {
			expect(() => save(value)).toThrow("visibility must be private or shared");
		}
		expect(count()).toBe(0);
	});

	it("leaves a save without a visibility as before", () => {
		for (const value of [undefined, "", "private", "shared"]) save(value);

		expect(count()).toBe(4);
	});

	it("shows as private wherever the memory is read, and is not rewritten", () => {
		const rows = [
			["personal", "{}"],
			["shared", '{"visibility":"secret"}'],
			["shared", '{"workspace_kind":"personal"}'],
			["shared", "{}"],
			[null, "{}"],
		] as const;
		const ids = rows.map(([column, metadata], index) => {
			const id = save(index % 2 ? "shared" : undefined);
			store.db
				.prepare(`UPDATE memory_items SET visibility = ?, metadata_json = ?, title = ?
					WHERE id = ?`)
				.run(column, metadata, `Row ${index}`, id);
			return id;
		});
		const shown = ["private", "private", "private", "shared", null];
		const byId = (items: { id: number; visibility?: string | null }[]) =>
			ids.map((id) => items.find((item) => item.id === id)?.visibility);

		expect(ids.map((id) => store.get(id)?.visibility)).toEqual(shown);
		expect(byId(store.recent(20))).toEqual(shown);
		expect(byId(store.timeline(null, ids[2], 5, 5))).toEqual(shown);
		// The correction dialog names who a correction reaches, and must name nobody here.
		expect(memoryCorrection(store, ids[1] as number)).toMatchObject({
			visibility: "private",
			audience: null,
		});
		expect(
			store.db.prepare("SELECT visibility FROM memory_items ORDER BY id").pluck().all(),
		).toEqual(rows.map(([column]) => column));
	});

	it("shows a value that can't be read as text as private", () => {
		const id = save("shared");
		store.db
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run('{"visibility":{"toString":null}}', id);

		expect(store.get(id)?.visibility).toBe("private");
	});

	it("can still be corrected when its column holds another value", () => {
		const id = save("shared");
		store.db.prepare("UPDATE memory_items SET visibility = 'personal' WHERE id = ?").run(id);

		expect(store.memoryCorrectionForUser(id)).toMatchObject({ visibility: "private" });
	});

	it("gates a correction by the stored visibility, not the one shown", () => {
		const id = save("shared");
		store.db
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run('{"visibility":"secret"}', id);
		const preview = store.memoryCorrectionForUser(id);
		const gate = vi.spyOn(store as never, "assertSharedMutationAllowed").mockImplementation(() => {
			throw new Error("sync needs attention");
		});

		expect(() =>
			store.memoryCorrectionForUser(id, {
				body: preview.body,
				revision: preview.revision,
				visibility: preview.visibility as "private",
				start: 0,
				end: 4,
				replacement: "Text",
			}),
		).toThrow("sync needs attention");
		expect(gate).toHaveBeenCalledWith("shared");
	});

	it("counts the same in the teammate review as where the memory is read", () => {
		const id = save("shared");
		store.db
			.prepare("UPDATE memory_items SET metadata_json = ? WHERE id = ?")
			.run('{"metadata_json":{"visibility":"secret"}}', id);
		store.db
			.prepare(`INSERT INTO sync_peers(peer_device_id, actor_id, created_at)
				VALUES ('peer', 'teammate', '2026-01-01')`)
			.run();

		expect(store.get(id)?.visibility).toBe("private");
		expect(store.sharingReviewSummary()).toMatchObject([{ private_count: 1, shareable_count: 0 }]);
	});
});
