/* What the Viewer shows of a session once one of its memories isn't readable any more. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	addPiConversation,
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { memoryRoutes } from "./memory.js";
import { memoryToolRoutes } from "./memory-tools.js";
import { rawEventsRoutes } from "./raw-events.js";

const SESSION_WORDS = /mixed-domain-fixture"|Prompt text|Artifact text|Artifact path/;

let dir: string;
let fixture: DeniableStore;
let app: ReturnType<typeof memoryRoutes>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-viewer-sessions-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
	app = memoryRoutes(() => fixture.store);
	const { store, spaces } = fixture;
	store.db
		.prepare(`INSERT INTO user_prompts(session_id, project, prompt_text, created_at, created_at_epoch)
			VALUES (?, 'mixed-domain-fixture', 'Prompt text', '2026-04-01', 1)`)
		.run(spaces.sessionId);
	addArtifact(store.db, "Artifact text");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function addArtifact(db: Pick<DeniableStore["store"]["db"], "prepare">, text: string): void {
	db.prepare(`INSERT INTO artifacts(session_id, kind, path, content_text, content_hash, created_at)
		VALUES (?, 'note', 'Artifact path', ?, ?, '2026-04-01')`).run(
		fixture.spaces.sessionId,
		text,
		text,
	);
}

async function get(path: string) {
	const response = await app.request(path);
	return { status: response.status, body: await response.json() };
}

const artifactsPath = () => `/api/artifacts?session_id=${fixture.spaces.sessionId}`;
const everyPath = () => [
	"/api/sessions",
	"/api/projects",
	artifactsPath(),
	"/api/observations",
	"/api/memory",
];

it("shows the whole session while every memory is readable", async () => {
	for (const path of everyPath())
		expect(JSON.stringify((await get(path)).body), path).toMatch(SESSION_WORDS);
	expect((await get("/api/session")).body).toMatchObject({ prompts: 1, artifacts: 1, memories: 3 });
});

it.each([1, 0])(
	"shows only the ID and the readable memories afterwards (unreadable memory active: %s)",
	async (active) => {
		const { store, spaces, deny } = fixture;
		store.db
			.prepare("UPDATE memory_items SET active = ? WHERE id = ?")
			.run(active, spaces.unauthorizedId);
		deny();
		for (const path of everyPath())
			expect(JSON.stringify((await get(path)).body), path).not.toMatch(SESSION_WORDS);
		expect((await get("/api/sessions")).body).toEqual({ items: [{ id: spaces.sessionId }] });
		expect((await get(artifactsPath())).status).toBe(404);
		expect((await get("/api/session")).body).toMatchObject({
			prompts: 0,
			artifacts: 0,
			memories: 2,
		});
		const { items } = (await get("/api/observations")).body;
		expect(items.map((item: { id: number }) => item.id).sort()).toEqual([
			spaces.personalId,
			spaces.authorizedId,
		]);
	},
);

it("lists a Project that a readable memory of a withheld session names itself", async () => {
	const { store, spaces, deny } = fixture;
	const setProject = store.db.prepare("UPDATE memory_items SET project = ? WHERE id = ?");
	setProject.run("/work/readable", spaces.personalId);
	setProject.run("/work/hidden", spaces.unauthorizedId);
	deny();
	expect((await get("/api/projects")).body).toEqual({ projects: ["readable"] });
});

it.each([
	["/api/sessions", "SELECT sessions.* FROM sessions"],
	["/api/projects", "SELECT candidates.project"],
	["/api/observations", 'from "sessions"'],
	["/api/memory", 'from "sessions"'],
	["artifacts", 'from "artifacts"'],
])("shows nothing written after access ended, in %s", async (name, query) => {
	const written = writeBefore(query, fixture.dbPath, (db) => {
		fixture.deny(undefined, db);
		db.exec("UPDATE sessions SET cwd = '/later-text', project = 'later-text'");
		addArtifact(db, "later-text");
	});
	const path = name === "artifacts" ? artifactsPath() : name;
	const shown = JSON.stringify((await get(path)).body);
	expect(written()).toBe(true);
	expect(shown).not.toContain("later-text");
});

it.each([
	["/api/session", "SELECT COUNT(*) AS memories"],
	["/api/sessions", "SELECT sessions.* FROM sessions"],
])("answers from the state in which it began to read, in %s", async (path, query) => {
	const before = (await get(path)).body;
	const written = writeBefore(query, fixture.dbPath, (db) => fixture.deny(undefined, db));
	expect((await get(path)).body).toEqual(before);
	expect(written()).toBe(true);
	expect((await get(path)).body).not.toEqual(before);
});

it("matches a withheld session only by its memories' own label", async () => {
	const { store, spaces, deny } = fixture;
	store.db.prepare("UPDATE sessions SET project = 'hidden-project'").run();
	const setProject = store.db.prepare("UPDATE memory_items SET project = ? WHERE id = ?");
	setProject.run("own-label", spaces.personalId);
	setProject.run(null, spaces.authorizedId);
	setProject.run(null, spaces.unauthorizedId);
	const ids = async (path: string) =>
		(await get(path)).body.items.map((item: { id: number }) => item.id).sort();
	const total = async (project: string) => (await get(`/api/session?project=${project}`)).body;

	expect(await ids("/api/observations?project=hidden-project")).toEqual(spaces.allIds);
	expect(await ids("/api/observations?q=hidden-proj")).toEqual(spaces.allIds.slice(1));
	expect(await total("hidden-project")).toMatchObject({ memories: 3, artifacts: 1 });
	deny();
	for (const query of ["project=hidden-project", "q=hidden-proj"])
		expect(await ids(`/api/observations?${query}`), query).toEqual([]);
	expect(await total("hidden-project")).toMatchObject({ total: 0 });
	for (const query of ["project=own-label", "q=own-label"])
		expect(await ids(`/api/observations?${query}`), query).toEqual([spaces.personalId]);
	expect(await total("own-label")).toMatchObject({ total: 1 });
});

/** A second session, whose only memory is in Local only. */
function addReadableSession(startedAt: string): number {
	const { db } = fixture.store;
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'readable')")
		.run(startedAt);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
			updated_at, metadata_json, scope_id, import_key)
		SELECT ?, kind, 'Readable', body_text, 1, created_at, updated_at, '{}', scope_id, 'readable'
		FROM memory_items WHERE id = ?`).run(session.lastInsertRowid, fixture.spaces.personalId);
	return Number(session.lastInsertRowid);
}

it("doesn't count a prompt that an unreadable memory of another session names", async () => {
	const { store, spaces, deny } = fixture;
	const sessionId = addReadableSession("2026-04-01T00:00:00.000Z");
	const addPrompt = store.db.prepare(`INSERT INTO user_prompts(session_id, project, prompt_text,
		created_at, created_at_epoch) VALUES (?, 'readable', ?, '2026-04-01', 1)`);
	addPrompt.run(sessionId, "Prompt of this session");
	const { lastInsertRowid } = addPrompt.run(sessionId, "Prompt behind the hidden memory");
	store.db
		.prepare("UPDATE memory_items SET user_prompt_id = ? WHERE id = ?")
		.run(lastInsertRowid, spaces.unauthorizedId);
	deny();
	for (const path of ["/api/session", "/api/session?project=readable"])
		expect((await get(path)).body, path).toMatchObject({ prompts: 1 });
});

it("orders a withheld session by its readable memories, never by its own start", async () => {
	const { store, spaces, deny } = fixture;
	const newer = addReadableSession("2026-04-20T00:00:00.000Z");
	const older = addReadableSession("2026-04-01T00:00:00.000Z");
	const setCreated = store.db.prepare(
		"UPDATE memory_items SET created_at = ? WHERE session_id = ?",
	);
	setCreated.run("2026-04-10T00:00:00.000Z", spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
		.run(spaces.unauthorizedId);
	const ids = async (limit: number) =>
		(await get(`/api/sessions?limit=${limit}`)).body.items.map((item: { id: number }) => item.id);
	deny();
	for (const start of ["2026-01-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]) {
		store.db
			.prepare("UPDATE sessions SET started_at = ? WHERE id = ?")
			.run(start, spaces.sessionId);
		expect(await ids(9)).toEqual([newer, spaces.sessionId, older]);
		expect(await ids(1)).toEqual([newer]);
		expect(await ids(2)).toEqual([newer, spaces.sessionId]);
		expect(await ids(-1)).toEqual([newer, spaces.sessionId, older]);
	}
});

it("has no artifacts for session 0, which the memory filter takes as no session", async () => {
	const { db } = fixture.store;
	db.prepare("INSERT INTO sessions(id, started_at) VALUES (0, '2026-04-01')").run();
	db.prepare(`INSERT INTO artifacts(session_id, kind, content_text, content_hash, created_at)
		VALUES (0, 'note', 'Text', 'hash', '2026-04-01')`).run();
	expect((await get("/api/artifacts?session_id=0")).status).toBe(404);
});

it("tells neither the folder nor the Project of a withheld session's captured events", async () => {
	const { store, spaces, deny } = fixture;
	store.db.exec(`INSERT INTO raw_event_sessions(source, stream_id, opencode_session_id, cwd, project,
			updated_at)
		VALUES ('opencode', 'stream', 'stream', '/hidden/folder', 'hidden-project', '2026-04-01')`);
	store.db.exec(`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id,
			created_at)
		VALUES ('opencode', 'stream', 'stream', ${spaces.sessionId}, '2026-04-01')`);
	const events = rawEventsRoutes(() => store);
	const shown = async () =>
		(await (await events.request("/api/raw-events/status")).json()).items[0];
	expect(await shown()).toMatchObject({ cwd: "/hidden/folder", project: "hidden-project" });
	deny();
	expect(await shown()).toMatchObject({ stream_id: "stream", cwd: null, project: null });
});

it("finds a readable Pi session by its Project when the store has its own keys folder", async () => {
	addPiConversation(fixture, "Where is the gateway?");
	vi.stubEnv("CODEMEM_KEYS_DIR", join(dir, "no-keys"));
	const routes = memoryToolRoutes(() => fixture.store);
	const search = async () =>
		(await routes.request("/api/pi/sessions/search?query=gateway&project=atlas")).text();
	expect(await search()).toContain("Where is the gateway?");
	fixture.deny();
	expect(await search()).not.toContain("Where is the gateway?");
});
