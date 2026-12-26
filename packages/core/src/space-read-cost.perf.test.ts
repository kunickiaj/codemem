/*
 * How long reads with a Project filter take on a large store. Run it here and on an earlier commit:
 * CODEMEM_READ_COST=/tmp/cost.txt pnpm exec vitest run packages/core/src/space-read-cost.perf.test.ts
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { unreadableMemoriesSql } from "./filters.js";
import { populateMemoryRefs } from "./ref-populate.js";
import { MemoryStore } from "./store.js";

const RESULT = process.env.CODEMEM_READ_COST;
const [MEMORIES, SESSIONS, PROJECTS, RUNS] = [100_000, 5_000, 40, 41];

function fill({ db }: MemoryStore): void {
	const session = db.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version,
			metadata_json) VALUES ('2026-01-01', ?, ?, 'user', 'test', '{}')`);
	for (let index = 0; index < SESSIONS; index++)
		session.run(`/work/p${index % PROJECTS}`, `p${index % PROJECTS}`);
	const memory = db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active,
			created_at, updated_at, metadata_json, scope_id, import_key, origin_device_id)
		VALUES (?, 'discovery', ?, ?, 1, ?, ?, '{}', 'local-default', ?, 'another-device')`);
	const body = "Some words that fill a page of the table. ".repeat(25);
	for (let index = 0; index < MEMORIES; index++) {
		const at = new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString();
		const title = `${index % 50 === 0 ? "needle" : "straw"} number ${index}`;
		const { lastInsertRowid } = memory.run(
			(index % SESSIONS) + 1,
			title,
			body,
			at,
			at,
			`key-${index}`,
		);
		if (index % 50 === 0) populateMemoryRefs(db, Number(lastInsertRowid), ["src/a.ts"], null, null);
	}
	db.exec("ANALYZE");
}

function median(read: () => unknown[]): string {
	expect(read().length).toBeGreaterThan(0);
	const times = Array.from({ length: RUNS }, () => {
		const start = performance.now();
		read();
		return performance.now() - start;
	}).sort((a, b) => a - b);
	return `${times[RUNS >> 1]?.toFixed(1)} ms`;
}

/** How SQLite looks up the sessions with unreadable memories. It must scan no table or index. */
function lookupPlan(store: MemoryStore): string {
	const lookup = unreadableMemoriesSql(store.ownershipFilterContext(), "session_id");
	if (!lookup) throw new Error("Expected a check on Spaces");
	const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${lookup.sql}`).all(...lookup.params);
	const steps = (plan as { detail: string }[]).map(({ detail }) => detail);
	const reads = steps.filter((detail) => /memory_items|later/.test(detail));
	for (const read of reads) expect(read).toMatch(/^SEARCH /);
	return reads.map((read) => `  ${read}\n`).join("");
}

it.skipIf(!RESULT)(
	"measures reads with a Project filter",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-read-cost-"));
		const store = new MemoryStore(join(dir, "mem.sqlite"));
		const measure = (stored: string) => {
			const project = { project: "p10" };
			const search = median(() => store.search("needle number", 10, project));
			const files = median(() => store.findByFile("src/a.ts", project));
			const times = `search ${search}, findByFile ${files}`;
			appendFileSync(RESULT ?? "", `${stored}: ${times}\n${lookupPlan(store)}`);
		};
		try {
			store.db.transaction(() => fill(store))();
			measure("all readable");
			// Nobody here is a member of this Space.
			store.db.exec("UPDATE memory_items SET scope_id = 'other-space' WHERE session_id > 4000");
			measure("20,000 unreadable");
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	},
	600_000,
);
