import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { buildFilterClauses } from "./filters.js";
import { resolveProjectRecallFilter } from "./project.js";

it("recalls the former folder label only with matching repository evidence", () => {
	const repo = mkdtempSync(join(tmpdir(), "project-recall-"));
	const db = new Database(":memory:");
	try {
		const identity = "git@example.test:acme/widget.git";
		mkdirSync(join(repo, ".git"));
		writeFileSync(join(repo, ".git", "config"), `[remote "origin"]\nurl = ${identity}\n`);
		db.exec(`CREATE TABLE sessions(id INTEGER, project TEXT, git_remote TEXT, metadata_json TEXT);
			CREATE TABLE memory_items(session_id INTEGER, project TEXT);`);
		const oldLabel = repo.split(/[/\\]/u).at(-1);
		const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)");
		const recorded = (repo: string) => JSON.stringify({ codemem_repository_identity: repo });
		const other = "git@example.test:other/widget.git";
		insert.run(1, "widget", identity, null);
		insert.run(2, oldLabel, null, recorded(identity));
		insert.run(3, oldLabel, null, recorded(other));
		insert.run(4, oldLabel, null, null);
		insert.run(5, oldLabel, identity, recorded(other));
		db.exec("INSERT INTO memory_items SELECT id, project FROM sessions;");

		const matching = (override?: string) => {
			const { clauses, params } = buildFilterClauses(resolveProjectRecallFilter(repo, override));
			return db
				.prepare(`SELECT sessions.id FROM memory_items JOIN sessions
				 ON sessions.id=memory_items.session_id WHERE ${clauses.join(" AND ")} ORDER BY sessions.id`)
				.pluck()
				.all(...params);
		};
		expect(matching()).toEqual([1, 2]);
		expect(matching("widget")).toEqual([1]);
	} finally {
		db.close();
		rmSync(repo, { recursive: true, force: true });
	}
});
