/* What the maintenance reports and the duplicate cleanup show of memories that aren't readable. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureScannerFromConfig } from "./capture-secrets.js";
import { loadDistillVectorFeatures } from "./distill.js";
import { getSessionExtractionEval } from "./extraction-eval.js";
import { replayBatchExtraction } from "./extraction-replay.js";
import {
	dedupNearDuplicateMemories,
	getMemoryArtifactReport,
	getMemoryRoleReport,
	getRawEventRelinkReport,
	getRawEventStatus,
	scanSecretsRetroactive,
} from "./maintenance.js";
import type { ObserverClient } from "./observer-client.js";
import { buildRawEventEnvelopeFromPiEvent } from "./pi-hooks.js";
import { searchPiSessions } from "./pi-session-search.js";
import { ingestRawEvents } from "./raw-event-ingest.js";
import { shownProjects } from "./session-reads.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-space-reports-"));
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	store.db
		.prepare("UPDATE sessions SET project = 'hidden-project', ended_at = '2026-04-02' WHERE id = ?")
		.run(spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET project = 'own-label' WHERE id = ?")
		.run(spaces.personalId);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const HIDDEN_WORDS = /Hidden OSS|hidden oss|hidden-project/;

const reports: [string, (project?: string) => { totals: Record<string, number> }][] = [
	[
		"artifacts",
		(project) =>
			getMemoryArtifactReport(fixture.dbPath, {
				project,
				allProjects: !project,
				includeInactive: true,
				exampleLimit: 20,
			}),
	],
	[
		"roles",
		(project) =>
			getMemoryRoleReport(fixture.dbPath, {
				project,
				allProjects: !project,
				includeInactive: true,
			}),
	],
];

it.each(reports)(
	"counts every memory but shows only the readable ones, in the report on %s",
	(_, report) => {
		const { deny } = fixture;
		const before = report();
		expect(before.totals).toMatchObject({ memories: 3, active: 3, sessions: 1, unreadable: 0 });
		expect(JSON.stringify(before)).toMatch(HIDDEN_WORDS);
		deny();
		const after = report();
		expect(after.totals).toMatchObject({ memories: 3, active: 3, sessions: 1, unreadable: 1 });
		expect(JSON.stringify(after)).not.toMatch(HIDDEN_WORDS);
	},
);

it.each(reports)(
	"doesn't find a withheld session by its Project, in the report on %s",
	(_, report) => {
		const { deny } = fixture;
		expect(report("hidden-project").totals).toMatchObject({ memories: 3 });
		deny();
		expect(report("hidden-project").totals).toMatchObject({ memories: 0 });
		fixture.store.db
			.prepare("UPDATE memory_items SET project = 'hidden-label' WHERE id = ?")
			.run(fixture.spaces.unauthorizedId);
		expect(report("hidden-label").totals).toMatchObject({ memories: 0 });
		expect(report("own-label").totals).toMatchObject({ memories: 1, unreadable: 0 });
	},
);

it.each(reports)("shows nothing written after access ended, in the report on %s", (_, report) => {
	const written = writeBefore("AS readable", fixture.dbPath, (db) => {
		fixture.deny(undefined, db);
		db.exec("UPDATE memory_items SET kind = 'later-kind'");
	});
	expect(JSON.stringify(report())).not.toContain("later-kind");
	expect(written()).toBe(true);
	expect(report().totals).toMatchObject({ unreadable: 1 });
});

function linkPiSession(): void {
	fixture.store.db
		.prepare(`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id,
				created_at)
			VALUES ('pi', 'conversation', 'conversation', ?, '2026-04-01')`)
		.run(fixture.spaces.sessionId);
}

const linkToOpenCode = () =>
	fixture.store.db
		.prepare(`INSERT INTO opencode_sessions(source, stream_id, opencode_session_id, session_id,
				created_at)
			VALUES ('opencode', 'stream', 'stream', ?, '2026-04-01')`)
		.run(fixture.spaces.sessionId);

it("shows neither the length nor the outcome nor the source of a withheld session", () => {
	const { store, spaces, dbPath, deny } = fixture;
	store.db
		.prepare(`UPDATE sessions SET ended_at = datetime(started_at, '+30 seconds'), metadata_json = ?
			WHERE id = ?`)
		.run('{"post":{"session_class":"working","summary_disposition":"stored"}}', spaces.sessionId);
	store.db
		.prepare("UPDATE memory_items SET kind = 'session_summary' WHERE id = ?")
		.run(spaces.personalId);
	linkToOpenCode();
	const shown = () => {
		const roles = getMemoryRoleReport(dbPath, { allProjects: true });
		return {
			mapped: [roles.counts_by_mapping.mapped, roles.summary_mapping.mapped],
			lasted: Object.entries(roles.session_duration_buckets).filter(([, count]) => count > 0),
			classes: roles.session_class_buckets,
			outcomes: roles.summary_disposition_buckets,
			reasons: getMemoryArtifactReport(dbPath, { allProjects: true }).counts_by_reason,
		};
	};
	expect(shown()).toMatchObject({
		mapped: [3, 1],
		lasted: [["<1m", 1]],
		classes: { working: 1 },
		outcomes: { stored: 1 },
		reasons: { session_summary_micro: 1 },
	});
	deny();
	const after = shown();
	expect(after).toMatchObject({
		mapped: [0, 0],
		lasted: [["open", 1]],
		classes: { unknown: 1 },
		outcomes: { unknown: 1 },
	});
	expect(after.reasons).not.toHaveProperty("session_summary_micro");
});

it("doesn't evaluate the extraction of a withheld session", () => {
	const { spaces, dbPath, deny } = fixture;
	const evaluate = () =>
		getSessionExtractionEval(dbPath, {
			sessionId: spaces.sessionId,
			scenarioId: "rich-batch-shape",
		});
	expect(evaluate().session.project).toBe("hidden-project");
	deny();
	expect(evaluate).toThrow("memories that this device may not read");
});

it("doesn't evaluate a session that is withheld when it is read", () => {
	const { spaces, dbPath, deny } = fixture;
	deny();
	const written = writeBefore("SELECT DISTINCT session_id", dbPath, (db) => {
		db.prepare("DELETE FROM memory_items WHERE id = ?").run(spaces.unauthorizedId);
	});
	expect(() =>
		getSessionExtractionEval(dbPath, {
			sessionId: spaces.sessionId,
			scenarioId: "rich-batch-shape",
		}),
	).toThrow("memories that this device may not read");
	expect(written()).toBe(true);
});

it("doesn't replay the extraction of a withheld session", async () => {
	const { store, dbPath, deny } = fixture;
	linkToOpenCode();
	store.db.exec(`INSERT INTO raw_event_flush_batches(id, source, stream_id, opencode_session_id,
			start_event_seq, end_event_seq, extractor_version, status, created_at, updated_at)
		VALUES (7, 'opencode', 'stream', 'stream', 0, 1, 'v1', 'completed', '2026-04-01', '2026-04-02')`);
	store.db.exec(`INSERT INTO raw_events(source, stream_id, opencode_session_id, event_seq, event_type,
			ts_wall_ms, payload_json, created_at)
		VALUES ('opencode', 'stream', 'stream', 0, 'user_prompt', 1,
			'{"type":"user_prompt","prompt_text":"Explain how the garden is watered"}', '2026-04-01')`);
	const asked = vi.fn(() => {
		throw new Error("asked the model");
	});
	const observer = { maxChars: 12_000, observe: asked } as unknown as ObserverClient;
	const replay = () =>
		replayBatchExtraction(dbPath, observer, { batchId: 7, scenarioId: "simple-batch-shape" });
	await expect(replay()).rejects.toThrow("asked the model");
	expect(asked).toHaveBeenCalled();
	asked.mockClear();
	deny();
	await expect(replay()).rejects.toThrow("memories that this device may not read");
	// Access that returns after the events were read doesn't count for them.
	const written = writeBefore("FROM raw_events", dbPath, (db) => {
		db.exec("DELETE FROM space_read_denials");
	});
	await expect(replay()).rejects.toThrow("memories that this device may not read");
	expect(written()).toBe(true);
	expect(asked).not.toHaveBeenCalled();
});

it("doesn't read the memories of a batch before it checks them", () => {
	const { store, spaces, dbPath, deny } = fixture;
	linkToOpenCode();
	store.db.exec(`INSERT INTO raw_event_flush_batches(id, source, stream_id, opencode_session_id,
			start_event_seq, end_event_seq, extractor_version, status, created_at, updated_at)
		VALUES (7, 'opencode', 'stream', 'stream', 0, 1, 'v1', 'completed', '2026-04-01', '2026-04-02')`);
	store.db
		.prepare("UPDATE memory_items SET metadata_json = 'not JSON', active = 0 WHERE id = ?")
		.run(spaces.unauthorizedId);
	deny();
	expect(() =>
		getSessionExtractionEval(dbPath, {
			batchId: 7,
			scenarioId: "rich-batch-shape",
			includeInactive: true,
		}),
	).toThrow("memories that this device may not read");
});

/** A copy of a memory in a new session, better or worse than the original. */
function addDuplicate(of: number, options: { confidence: number; spaceId?: string }): number {
	const { db } = fixture.store;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, confidence, active,
				created_at, updated_at, metadata_json, scope_id, import_key)
			SELECT ?, kind, title, body_text, ?, 1, created_at, updated_at, '{}',
				COALESCE(?, scope_id), import_key || '-copy'
			FROM memory_items WHERE id = ?`)
		.run(insertTestSession(db), options.confidence, options.spaceId ?? null, of);
	return Number(lastInsertRowid);
}

const isActive = (id: number) =>
	fixture.store.db.prepare("SELECT active FROM memory_items WHERE id = ?").pluck().get(id) === 1;

it.each([true, false])(
	"doesn't hide the readable one of two duplicates for one that isn't (dry run: %s)",
	(dryRun) => {
		const { store, spaces, deny } = fixture;
		const better = addDuplicate(spaces.personalId, {
			confidence: 0.99,
			spaceId: spaces.unauthorizedScopeId,
		});
		expect(dedupNearDuplicateMemories(store.db, { dryRun: true })).toMatchObject({
			deactivated: 1,
			unreadable: 0,
			pairs: [{ kept_id: better, deactivated_id: spaces.personalId }],
		});
		deny();
		expect(dedupNearDuplicateMemories(store.db, { dryRun })).toEqual({
			checked: 1,
			deactivated: 0,
			skipped: 0,
			unreadable: 1,
			pairs: [],
		});
		expect(isActive(spaces.personalId)).toBe(true);
	},
);

it.each([true, false])(
	"hides a duplicate that isn't readable without its title (dry run: %s)",
	(dryRun) => {
		const { store, spaces, deny } = fixture;
		const better = addDuplicate(spaces.unauthorizedId, { confidence: 0.99 });
		deny();
		expect(dedupNearDuplicateMemories(store.db, { dryRun })).toMatchObject({
			deactivated: 1,
			unreadable: 0,
			pairs: [{ kept_id: better, deactivated_id: spaces.unauthorizedId, title: null }],
		});
		expect(isActive(spaces.unauthorizedId)).toBe(dryRun);
	},
);

it("shows the title of the readable one of two duplicates", () => {
	const { store, spaces, deny } = fixture;
	const worse = addDuplicate(spaces.personalId, {
		confidence: 0.01,
		spaceId: spaces.unauthorizedScopeId,
	});
	store.db.prepare("UPDATE memory_items SET title = UPPER(title) WHERE id = ?").run(worse);
	deny();
	expect(dedupNearDuplicateMemories(store.db, { dryRun: true }).pairs).toEqual([
		{
			kept_id: spaces.personalId,
			deactivated_id: worse,
			title: "Personal mixed-domain fixture memory",
		},
	]);
});

it("doesn't show the title that a memory had before it became readable", () => {
	const { store, spaces, dbPath, deny } = fixture;
	const better = addDuplicate(spaces.unauthorizedId, { confidence: 0.99 });
	deny();
	const readContext = () => {
		const other = new BetterSqlite3(dbPath);
		other
			.prepare("UPDATE memory_items SET title = 'Shared', scope_id = 'local-default' WHERE id = ?")
			.run(better);
		other.close();
		return store.ownershipFilterContext();
	};
	expect(dedupNearDuplicateMemories(store.db, { dryRun: true, readContext }).pairs).toEqual([
		{ kept_id: better, deactivated_id: spaces.unauthorizedId, title: null },
	]);
});

it("checks what is readable once it may write", () => {
	const { store, spaces } = fixture;
	addDuplicate(spaces.personalId, { confidence: 0.99, spaceId: spaces.unauthorizedScopeId });
	const readContext = () => store.ownershipFilterContext();
	const written = writeBefore("AS id_a", fixture.dbPath, () => {});
	const result = dedupNearDuplicateMemories(store.db, {
		readContext: () => {
			// The plan is ready by now, and this runs under the write lock.
			expect(store.db.inTransaction).toBe(true);
			fixture.deny();
			return readContext();
		},
	});
	expect(written()).toBe(true);
	expect(result).toMatchObject({ deactivated: 0, unreadable: 1 });
	expect(isActive(spaces.personalId)).toBe(true);
});

it("shows no title written after access ended, in a timeline", () => {
	const { store, spaces, dbPath, deny } = fixture;
	const written = writeBefore("AND memory_items.id = ?\n\t\t\t LIMIT 1", dbPath, (db) => {
		deny(undefined, db);
		db.exec("UPDATE memory_items SET title = 'Later title'");
	});
	const timeline = store.timeline(null, spaces.personalId, 5, 5);
	expect(written()).toBe(true);
	expect(timeline).toHaveLength(3);
	expect(JSON.stringify(timeline)).not.toContain("Later title");
	expect(store.timeline(null, spaces.personalId, 5, 5)).toHaveLength(2);
});

it("tells no Project of a memory that isn't readable any more", () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare("UPDATE memory_items SET project = 'hidden-label' WHERE id = ?")
		.run(spaces.unauthorizedId);
	deny();
	const ids = [spaces.personalId, spaces.unauthorizedId];
	expect([...shownProjects(store.db, () => store.ownershipFilterContext(), ids)]).toEqual([
		[spaces.personalId, "own-label"],
	]);
});

it("suggests lessons for the memory's own Project once its session is withheld", () => {
	const { store, spaces, deny } = fixture;
	const projects = () =>
		loadDistillVectorFeatures(store, store.recent(20)).map(({ memory_id, project }) => [
			memory_id,
			project,
		]);
	expect(projects()).toContainEqual([spaces.personalId, "hidden-project"]);
	deny();
	expect(projects()).toEqual([
		[spaces.authorizedId, null],
		[spaces.personalId, "own-label"],
	]);
});

it("tells neither the folder nor the Project of a withheld session that waits for processing", () => {
	const { store, spaces, dbPath, deny } = fixture;
	linkToOpenCode();
	// While a session's link is missing, only its metadata names the conversation.
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run('{"session_context":{"streamId":"unlinked"}}', spaces.sessionId);
	const waiting = store.db.prepare(`INSERT INTO raw_event_sessions(source, stream_id,
			opencode_session_id, cwd, project, last_received_event_seq, last_flushed_event_seq, updated_at)
		VALUES ('opencode', @stream, @stream, '/hidden/folder', 'hidden-project', 0, -1, @stream)`);
	const event = store.db.prepare(`INSERT INTO raw_events(source, stream_id, opencode_session_id,
			event_seq, event_type, payload_json, created_at)
		VALUES ('opencode', @stream, @stream, 0, 'user_prompt', '{}', '2026-04-01')`);
	for (const stream of ["unlinked", "stream", "new-stream"]) {
		waiting.run({ stream });
		event.run({ stream });
	}
	const shown = () =>
		getRawEventStatus(dbPath).items.map(({ stream_id, cwd, project }) => [stream_id, cwd, project]);
	const streams = ["unlinked", "stream", "new-stream"];
	expect(shown()).toEqual(streams.map((stream) => [stream, "/hidden/folder", "hidden-project"]));
	deny();
	expect(shown()).toEqual([
		["unlinked", null, null],
		["stream", null, null],
		["new-stream", "/hidden/folder", "hidden-project"],
	]);
});

it("redacts an unreadable memory without showing its title", () => {
	const { store, spaces, deny } = fixture;
	const secret = `ghp_${"a1B2".repeat(9)}`;
	store.db.prepare("UPDATE memory_items SET body_text = ?").run(`token ${secret}`);
	const redact = (dryRun: boolean) =>
		scanSecretsRetroactive(store.db, { dryRun, readContext: () => store.ownershipFilterContext() });
	const untitled = (result: ReturnType<typeof redact>) =>
		result.samples.filter((sample) => sample.redactedTitle === null).map(({ id }) => id);
	expect(redact(true).samples).toHaveLength(3);
	expect(untitled(redact(true))).toEqual([]);
	deny();
	expect(untitled(redact(true))).toEqual([spaces.unauthorizedId]);
	const redacted = redact(false);
	expect(redacted.updated).toBe(3);
	expect(untitled(redacted)).toEqual([spaces.unauthorizedId]);
});

it("shows no title in a redaction that a memory had before it became readable", () => {
	const { store, spaces, dbPath, deny } = fixture;
	store.db.prepare("UPDATE memory_items SET body_text = ?").run(`token ghp_${"a1B2".repeat(9)}`);
	deny();
	const { samples } = scanSecretsRetroactive(store.db, {
		dryRun: true,
		readContext: () => {
			const other = new BetterSqlite3(dbPath);
			other.exec("DELETE FROM space_read_denials");
			other
				.prepare("UPDATE memory_items SET title = 'New title' WHERE id = ?")
				.run(spaces.unauthorizedId);
			other.close();
			return store.ownershipFilterContext();
		},
	});
	const sample = samples.find(({ id }) => id === spaces.unauthorizedId);
	expect(sample?.redactedTitle).toBe("New title");
});

/** A conversation of another Project, and a withheld session that doesn't name its conversation. */
function addPiConversationElsewhere(): void {
	const { store, spaces } = fixture;
	store.db.exec(`INSERT INTO sessions(started_at, project, metadata_json)
		VALUES ('2026-04-01', 'hidden-project', '{"session_context":{"source":"pi"}}')`);
	store.db.exec(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			scope_id)
		SELECT (SELECT MAX(id) FROM sessions), kind, title, body_text, created_at, updated_at, scope_id
		FROM memory_items WHERE id = ${spaces.unauthorizedId}`);
	const event = buildRawEventEnvelopeFromPiEvent({
		piEvent: "message_end",
		sessionId: "elsewhere",
		entryId: "elsewhere",
		role: "user",
		text: "Another gateway",
		ts: "2026-04-01T00:00:00.000Z",
		project: "other-project",
	});
	if (!event) throw new Error("The event was not mapped");
	const { session_stream_id, project } = event;
	ingestRawEvents(
		{ db: store.db, captureScanner: captureScannerFromConfig() },
		{ source: "pi", session_stream_id, project, events: [event] },
	);
}

it.each([
	["its link", linkPiSession],
	[
		"its metadata",
		() =>
			fixture.store.db
				.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
				.run(
					'{"session_context":{"source":"pi","streamId":"conversation"}}',
					fixture.spaces.sessionId,
				),
	],
])("finds a conversation without the Project of its withheld session, known by %s", (_, link) => {
	const { store, deny } = fixture;
	const event = buildRawEventEnvelopeFromPiEvent({
		piEvent: "message_end",
		sessionId: "conversation",
		entryId: "entry",
		role: "user",
		text: "Where is the gateway?",
		ts: "2026-04-01T00:00:00.000Z",
		project: "hidden-project",
	});
	if (!event) throw new Error("The event was not mapped");
	const { session_stream_id, project } = event;
	ingestRawEvents(
		{ db: store.db, captureScanner: captureScannerFromConfig() },
		{ source: "pi", session_stream_id, project, events: [event] },
	);
	link();
	addPiConversationElsewhere();
	const found = (project?: string) => {
		const answer = searchPiSessions(store.db, "gateway", { project });
		return answer.results.map((result) => result.project);
	};
	expect(found()).toEqual(["other-project", "hidden-project"]);
	expect(found("hidden-project")).toEqual(["hidden-project"]);
	deny();
	expect(found()).toEqual(["other-project", null]);
	expect(found("hidden-project")).toEqual([]);
	expect(found("other-project")).toEqual(["other-project"]);
	// Many messages of it don't make a search in the Project look cut off either.
	store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
		INSERT INTO raw_events(source, stream_id, opencode_session_id, event_seq, event_type,
			ts_wall_ms, payload_json, created_at)
		SELECT source, stream_id, opencode_session_id, 1000 + i, event_type, ts_wall_ms, payload_json,
			created_at FROM raw_events, n`);
	expect(searchPiSessions(store.db, "gateway", { project: "hidden-project" })).toMatchObject({
		total_matches: 0,
		truncated: false,
	});
	expect(searchPiSessions(store.db, "gateway").truncated).toBe(true);
});

it("reports sessions that could be merged without the Project of a withheld one", () => {
	const { store, spaces, dbPath, deny } = fixture;
	store.db
		.prepare("UPDATE sessions SET metadata_json = ? WHERE id = ?")
		.run('{"session_context":{"flusher":"raw_events","streamId":"stream"}}', spaces.sessionId);
	const projects = (project?: string) =>
		getRawEventRelinkReport(dbPath, { project }).groups.map((group) => group.project);
	expect([projects(), projects("hidden-project")]).toEqual([
		["hidden-project"],
		["hidden-project"],
	]);
	deny();
	expect([projects(), projects("hidden-project")]).toEqual([[null], []]);
});

it("counts no use by a withheld session for its Project", () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare(`INSERT INTO usage_events(session_id, event, tokens_read, created_at)
			VALUES (?, 'pack', 5, '2026-04-01')`)
		.run(spaces.sessionId);
	expect(store.usageAggregate("hidden-project")).toHaveLength(1);
	deny();
	expect(store.usageAggregate("hidden-project")).toEqual([]);
	expect(store.usageAggregate()).toHaveLength(1);
});
