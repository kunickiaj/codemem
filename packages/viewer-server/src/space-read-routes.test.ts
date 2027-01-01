/* Every GET route of the Viewer, and the routes that build text, after a Space stopped being readable. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	addPiConversation,
	type DeniableStore,
	openDeniableStore,
} from "../../core/src/space-denial-test-fixtures.js";
import { createApp } from "./index.js";

const HOST = "127.0.0.1:38888";
const ORIGIN = `http://${HOST}`;
const HEADERS = { host: HOST, origin: ORIGIN };
/** Asks the npm registry, and reads nothing from the store. */
const NOT_ASKED = new Set(["/api/update-status"]);
/** Answer with sizes, durations or a progress that change by themselves, without a Project filter. */
const CHANGING = new Set([
	"/api/diagnostics/events",
	"/api/health",
	"/api/stats",
	"/api/sync/team-setup/v1",
]);
/** Routes that this test can't ask for text, and why. Every other one answers with status 200. */
const NOT_ANSWERED: Record<string, readonly string[]> = {
	"redirects to /api/observations": ["/api/memories"],
	"the memory has no correction": ["/api/memories/correction"],
	"asks a coordinator, or is for its admin": [
		"/api/coordinator/admin/devices",
		"/api/coordinator/admin/groups",
		"/api/coordinator/admin/groups/2/preferences",
		"/api/coordinator/admin/groups/2/scopes",
		"/api/coordinator/admin/groups/2/scopes/2/members",
		"/api/coordinator/admin/join-requests",
		"/api/sync/bootstrap-grants",
		"/api/sync/devices/rejoin-events",
		"/api/sync/devices/removals",
		"/api/sync/project-invites/2",
		"/api/sync/project-records/v1/remotes",
		"/api/sync/recipient-policy/v1/teams/2/devices",
		"/api/sync/share-operations/2",
		"/api/sync/space-access/2/2",
		"/api/sync/team-setup/v1/2",
	],
};
/** What the unreadable memory and its session store, each with a word of its own. */
const MARKERS = /mark[a-z]+/g;

// Each test sends up to 254 requests, which takes a busy CI runner more than 10 seconds.
vi.setConfig({ testTimeout: 40_000 });

let dir: string;
let fixture: DeniableStore;
let app: ReturnType<typeof createApp>;
let identityTarget: unknown;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-viewer-routes-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
	// Some routes give out texts only where the Viewer listens on this machine alone.
	const here = { host: "127.0.0.1", port: 38_888, address: "127.0.0.1" };
	app = createApp({
		storeFactory: () => fixture.store,
		viewerAuthority: { getListenerAddress: () => here },
	});
	const profile = await (
		await app.request(`${ORIGIN}/api/prompt-pack-profile`, { headers: HEADERS })
	).json();
	identityTarget = profile.identity_target;
	const { store, spaces } = fixture;
	const run = (sql: string, ...values: unknown[]) => store.db.prepare(sql).run(...values);
	const at = "2026-04-01T00:00:00.000Z";
	run(
		`UPDATE memory_items SET title = 'marktitle', subtitle = 'marksubtitle', body_text = 'findme markbody',
			narrative = 'marknarrative', facts = '["markfact"]', concepts = '["markconcept"]',
			files_read = '["markfile"]', files_modified = '["markfile"]', project = 'marklabel'
		 WHERE id = ?`,
		spaces.unauthorizedId,
	);
	run("UPDATE memory_items SET body_text = 'findme' WHERE id <> ?", spaces.unauthorizedId);
	addSecondCopy(spaces.unauthorizedId);
	run(
		`UPDATE sessions SET project = 'markproject', cwd = '/markfolder',
			git_remote = 'https://example.test/markremote/repo.git', git_branch = 'markbranch' WHERE id = ?`,
		spaces.sessionId,
	);
	run(
		`INSERT INTO user_prompts(session_id, project, prompt_text, created_at, created_at_epoch)
		 VALUES (?, 'markproject', 'markprompt', ?, 1)`,
		spaces.sessionId,
		at,
	);
	run(
		`INSERT INTO session_summaries(session_id, project, request, learned, created_at, created_at_epoch)
		 VALUES (?, 'markproject', 'marksummary', 'marksummary', ?, 1)`,
		spaces.sessionId,
		at,
	);
	run(
		`INSERT INTO artifacts(session_id, kind, path, content_text, content_hash, created_at)
		 VALUES (?, 'note', 'markpath', 'markartifact', 'hash', ?)`,
		spaces.sessionId,
		at,
	);
	run(
		`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id, created_at)
		 VALUES ('opencode', 'stream', 'stream', ?, ?)`,
		spaces.sessionId,
		at,
	);
	run(
		`INSERT INTO raw_event_sessions(source, stream_id, opencode_session_id, cwd, project, updated_at)
		 VALUES ('opencode', 'stream', 'stream', '/markcapture', 'markproject', ?)`,
		at,
	);
	run(
		`INSERT INTO usage_events(session_id, event, tokens_read, created_at, metadata_json)
		 VALUES (?, 'pack', 5, ?, ?)`,
		spaces.sessionId,
		at,
		JSON.stringify({ project: "markproject", pack_item_ids: [spaces.authorizedId] }),
	);
	// What a person wrote stays searchable, so the message has no word of its own.
	addPiConversation(fixture, "findme", "markproject");
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Only with a second copy is there something to compare. */
function addSecondCopy(id: number) {
	const { db } = fixture.store;
	db.prepare("UPDATE memory_items SET import_key = 'key:two', dedup_key = NULL WHERE id = ?").run(
		id,
	);
	const copy = db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as object;
	const columns = Object.keys(copy).filter((name) => name !== "id");
	db.prepare(
		`INSERT INTO memory_items (${columns}) SELECT ${columns} FROM memory_items WHERE id = ?`,
	).run(id);
}

function getRoutes(): string[] {
	const paths = app.routes
		.filter(({ method, path }) => method === "GET" && path.startsWith("/api/"))
		.map(({ path }) => path)
		.filter((path) => !path.includes("*") && !NOT_ASKED.has(path));
	return [...new Set(paths)];
}

function getRequests(path: string, projects = ["", "markproject"]): string[] {
	const { sessionId, unauthorizedId } = fixture.spaces;
	const query = `limit=50&query=findme&q=findme&context=findme&session_id=${sessionId}&memory_id=${unauthorizedId}`;
	const url = path.replaceAll(/:\w+/g, String(unauthorizedId));
	return projects.map((name) => `${url}?${query}${name && `&project=${name}`}`);
}

function postRequests(): Array<[string, Record<string, unknown>]> {
	const { unauthorizedId, personalId } = fixture.spaces;
	return [
		["/api/pack", { context: "findme" }],
		["/api/pack/trace", { context: "findme" }],
		["/api/memories/expand", { ids: [unauthorizedId, personalId] }],
		["/api/memories/explain", { query: "findme", ids: [unauthorizedId] }],
		["/api/memories/distill_candidates", {}],
		["/api/memories/correction", { memory_id: unauthorizedId }],
		[
			"/api/file-context",
			{
				action: "lookup",
				attempt_id: randomUUID(),
				request_id: `claude-file-context/http/${randomUUID()}`,
				source_session_id: null,
				ledger_enabled: false,
				db_path: fixture.dbPath,
				identity_target: identityTarget,
				relative_path: "markfile",
				project: null,
				file_mtime_ms: 0,
			},
		],
	];
}

/** Without a loss, every word is shown somewhere. Prompts and summaries are only counted. */
const SHOWN_WORDS = [
	"markartifact",
	"markbody",
	"markbranch",
	"markcapture",
	"markconcept",
	"markfact",
	"markfile",
	"markfolder",
	"marklabel",
	"marknarrative",
	"markpath",
	"markproject",
	"markremote",
	"marksubtitle",
	"marktitle",
];

const statuses = new Map<string, number>();

/** Which marked words each request answers with. Words of the request itself don't count. */
async function shownMarkers(): Promise<Record<string, string[]>> {
	const shown: Record<string, string[]> = {};
	const headers = { ...HEADERS, "content-type": "application/json" };
	const ask = async (name: string, asked: string, init: RequestInit) => {
		const response = await app.request(`${ORIGIN}${name}`, init);
		const text = await response.text();
		statuses.set(name.split("?")[0] ?? name, response.status);
		const words = new Set(text.match(MARKERS));
		const news = [...words].filter((word) => !asked.includes(word)).sort();
		if (news.length > 0) shown[name.split("?")[0] ?? name] = news;
	};
	for (const url of getRoutes().flatMap((route) => getRequests(route)))
		await ask(url, url, { headers });
	for (const [path, body] of postRequests()) {
		const asked = JSON.stringify(body);
		await ask(path, asked, { method: "POST", headers, body: asked });
	}
	return shown;
}

const LOSSES: Array<[string, () => void]> = [
	["the coordinator refused this device", () => fixture.deny()],
	[
		"the membership ended",
		() =>
			fixture.store.db
				.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ?")
				.run(fixture.spaces.unauthorizedScopeId),
	],
	[
		"the Space was turned off",
		() =>
			fixture.store.db
				.prepare("UPDATE replication_scopes SET status = 'inactive' WHERE scope_id = ?")
				.run(fixture.spaces.unauthorizedScopeId),
	],
];

it.each(LOSSES)(
	"shows nothing of an unreadable memory or its session after %s",
	async (_, lose) => {
		const before = await shownMarkers();
		const words = new Set(Object.values(before).flat());
		expect([...words].sort()).toEqual(SHOWN_WORDS);
		expect(Object.keys(before)).toContain("/api/sync/space-placement");
		expect(before["/api/memories/copies"]).toContain("markbody");
		lose();
		expect(await shownMarkers()).toEqual({});
	},
);

it("knows which routes don't answer here, so that they don't count as showing nothing", async () => {
	statuses.clear();
	await shownMarkers();
	const refused = [...statuses].filter(([, status]) => status !== 200).map(([path]) => path);
	expect(refused.sort()).toEqual(Object.values(NOT_ANSWERED).flat().sort());
});

it("doesn't tell by a filter that a withheld session belongs to a Project", async () => {
	fixture.deny();
	vi.useFakeTimers({ toFake: ["Date"] });
	const told: string[] = [];
	for (const route of getRoutes().filter((path) => !CHANGING.has(path))) {
		const answers: string[] = [];
		for (const url of getRequests(route, ["markproject", "otherproject"])) {
			const text = await (await app.request(`${ORIGIN}${url}`, { headers: HEADERS })).text();
			answers.push(text.replaceAll(/markproject|otherproject/g, "project"));
		}
		if (answers[0] !== answers[1]) told.push(route);
	}
	expect(told).toEqual([]);
});
