import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseCopy, MemoryStore, previewCopyChoice } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncCommand } from "./sync.js";

const LISTED =
	"Copies you don't use on this device: 1. To see them, run `codemem sync duplicates --set-aside`.";
let dir: string;
let dbPath: string;

/** Two copies of a memory from another device. */
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-doctor-set-aside-"));
	dbPath = join(dir, "mem.sqlite");
	writeFileSync(join(dir, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	inStore((store) => {
		const session = store.startSession({ project: "garden", cwd: "/work/garden" });
		const add = store.db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text,
			created_at, updated_at, import_key, scope_id, visibility)
			VALUES (?, 'discovery', ?, 'text', 'now', '2026-12-30T10:00:00Z', 'key:two', 'local-default',
				'shared')`);
		add.run(session, "one");
		add.run(session, "two");
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function inStore(change: (store: MemoryStore) => void): void {
	const store = new MemoryStore(dbPath);
	try {
		change(store);
	} finally {
		store.close();
	}
}

const useFirstCopy = () =>
	inStore((store) => {
		const preview = previewCopyChoice(store, 1);
		if (preview.status !== "choice") throw new Error(preview.status);
		const { shown } = preview.choice;
		const result = chooseCopy(store, { keepId: 1, shown, now: "2026-12-31T10:00:00Z" });
		expect(result.status).toBe("chosen");
	});

async function doctor(...extra: string[]): Promise<string[]> {
	const lines: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
	const config = join(dir, "config.json");
	await syncCommand.parseAsync(["doctor", "--db-path", dbPath, "--config", config, ...extra], {
		from: "user",
	});
	return lines;
}

const aboutCopies = (lines: string[]) =>
	lines.filter((line) => /copies you don't use|copy in use/i.test(line));

it("says nothing about copies without a choice", async () => {
	expect(aboutCopies(await doctor())).toEqual([]);
	expect(JSON.parse((await doctor("--json"))[0] ?? "")).not.toHaveProperty("set_aside_copies");
});

it("counts the copies that aren't used, and doesn't call them a problem", async () => {
	const { issues } = JSON.parse((await doctor("--json"))[0] ?? "");
	useFirstCopy();
	expect(aboutCopies(await doctor())).toEqual([`- ${LISTED}`]);
	expect(JSON.parse((await doctor("--json"))[0] ?? "")).toMatchObject({
		set_aside_copies: 1,
		issues,
	});
});

it("says when one has a newer text, and when no copy is in use any more", async () => {
	useFirstCopy();
	inStore(({ db }) => db.exec("UPDATE memory_items SET rev = 9, body_text = 'new' WHERE id = 2"));
	expect(aboutCopies(await doctor())).toEqual([
		`- ${LISTED}`,
		"  With a newer text than the copy in use: 1.",
	]);
	inStore(({ db }) => db.exec("DELETE FROM memory_items WHERE id = 1"));
	expect(aboutCopies(await doctor())).toEqual([
		`- ${LISTED}`,
		"  With no other copy in use, so the memory isn't shown here: 1.",
	]);
});
