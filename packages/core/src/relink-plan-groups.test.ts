/* A relink plan names the groups that applying it would change, also with an unreadable memory. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	applyRawEventRelinkPlan,
	getRawEventRelinkPlan,
	getRawEventRelinkReport,
} from "./maintenance.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

let dir: string;
let fixture: DeniableStore;
let shownId: number;

/** Puts a session into the conversation "shared". */
function link(id: number, project: string): void {
	const context = { flusher: "raw_events", streamId: "shared" };
	fixture.store.db
		.prepare("UPDATE sessions SET project = ?, metadata_json = ? WHERE id = ?")
		.run(project, JSON.stringify({ session_context: context }), id);
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-relink-"));
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	shownId = insertTestSession(store.db);
	link(shownId, "atlas");
	link(spaces.sessionId, "atlas");
	store.db
		.prepare(`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id,
			created_at) VALUES ('opencode', 'shared', 'shared', ?, '2026-04-01')`)
		.run(spaces.sessionId);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

it("plans for a Project what applying the same options does", () => {
	const { dbPath, spaces, deny } = fixture;
	deny();
	const plan = getRawEventRelinkPlan(dbPath, { project: "atlas" });
	const applied = applyRawEventRelinkPlan(dbPath, { project: "atlas" });
	expect(applied.totals).toMatchObject({ bridge_creations: 0, session_compactions: 1 });
	expect(plan.totals).toMatchObject({ bridge_creations: 0, session_compactions: 1 });
	expect(plan.actions.at(-1)).toMatchObject({
		canonical_session_id: spaces.sessionId,
		session_ids: [shownId],
	});
});

it("tells no more about a group by its Project than the report on all Projects", () => {
	const { dbPath, deny } = fixture;
	deny();
	const [byProject] = getRawEventRelinkReport(dbPath, { project: "atlas" }).groups;
	const [all] = getRawEventRelinkReport(dbPath, { allProjects: true }).groups;
	expect(byProject).toEqual(all);
	expect(all).toMatchObject({ project: null, local_sessions: 2, blockers: [] });
});

it("doesn't find a group by a Project that only an unreadable session has", () => {
	const { dbPath, spaces, deny } = fixture;
	link(spaces.sessionId, "hidden-project");
	deny();
	const { groups, totals } = getRawEventRelinkReport(dbPath, { project: "hidden-project" });
	expect(groups).toEqual([]);
	expect(totals).toMatchObject({ recoverable_sessions: 0, distinct_stable_ids: 0 });
	expect(getRawEventRelinkReport(dbPath, { project: "atlas" }).groups[0]).toMatchObject({
		all_session_ids: [shownId],
		project: "atlas",
	});
});
