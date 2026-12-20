import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRawEventEnvelopeFromHook, TRUSTED_HOOK_MAPPER_OPTIONS } from "./claude-hooks.js";
import { buildRawEventEnvelopeFromCodexHook } from "./codex-hooks.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { IngestOptions } from "./ingest-pipeline.js";
import { buildRawEventEnvelopeFromPiEvent } from "./pi-hooks.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { flushRawEvents } from "./raw-event-flush.js";
import { ingestRawEvents } from "./raw-event-ingest.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { MemoryStore } from "./store.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-a";
const STAMP = "2026-12-19T00:00:00.000Z";

const observer = {
	observe: async () => ({
		raw: "<observation><type>decision</type><title>Keep the parser strict</title><narrative>Invalid input is rejected before it is stored.</narrative></observation>",
		parsed: null,
		provider: "test",
		model: "test-model",
	}),
	getStatus: () => ({
		provider: "test",
		model: "test-model",
		runtime: "test",
		auth: { source: "none", type: "none", hasToken: false },
	}),
} as unknown as IngestOptions["observer"];

let dir: string;
let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PROJECT", "");
	dir = mkdtempSync(join(tmpdir(), "codemem-capture-project-name-"));
	const path = join(dir, "mem.sqlite");
	const first = new MemoryStore(path);
	const deviceId = first.deviceId;
	first.close();
	// The signing key the enrollment proof must match, so this device may write to its Space.
	store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
});

afterEach(() => {
	vi.unstubAllEnvs();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Claude hook events for one prompt, an edit and a reply in `cwd`, as the hook command sends them. */
function claudeEnvelopes(sessionId: string, cwd: string) {
	const hooks = [
		{ hook_event_name: "UserPromptSubmit", prompt: "Make the parser strict" },
		{
			hook_event_name: "PostToolUse",
			tool_use_id: "toolu_1",
			tool_name: "Edit",
			tool_input: { file_path: join(cwd, "parser.ts") },
			tool_response: "edited",
		},
		{ hook_event_name: "Stop", last_assistant_message: "The parser rejects bad input now." },
	];
	return hooks.map((hook, index) => {
		const envelope = buildRawEventEnvelopeFromHook(
			{ ...hook, session_id: sessionId, cwd, ts: `2026-12-19T10:00:0${index}Z` },
			TRUSTED_HOOK_MAPPER_OPTIONS,
		);
		if (!envelope) throw new Error("hook envelope");
		return envelope;
	});
}

function streamSource(streamId: string): string | null {
	const row = store.db
		.prepare("SELECT project_name_source FROM raw_event_sessions WHERE stream_id = ?")
		.get(streamId) as { project_name_source: string | null };
	return row.project_name_source;
}

describe("hook envelopes record a chosen Project name", () => {
	const hookPayload = {
		session_id: "s-1",
		cwd: "/work/checkout",
		project: "checkout",
		ts: "2026-12-19T10:00:00Z",
	};
	const builders = {
		Claude: () =>
			buildRawEventEnvelopeFromHook(
				{ ...hookPayload, hook_event_name: "UserPromptSubmit", prompt: "hello" },
				TRUSTED_HOOK_MAPPER_OPTIONS,
			),
		Codex: () =>
			buildRawEventEnvelopeFromCodexHook(
				{ ...hookPayload, hook_event_name: "SessionStart", timestamp: hookPayload.ts },
				TRUSTED_HOOK_MAPPER_OPTIONS,
			),
		Pi: () =>
			buildRawEventEnvelopeFromPiEvent({
				piEvent: "session_start",
				sessionId: "s-1",
				ts: hookPayload.ts,
				cwd: hookPayload.cwd,
				project: hookPayload.project,
			}),
	};

	it.each(Object.entries(builders))("marks the %s name from CODEMEM_PROJECT", (_host, build) => {
		vi.stubEnv("CODEMEM_PROJECT", "garden-api");

		expect(build()).toMatchObject({ project: "garden-api", project_name_source: "chosen" });
	});

	it.each(Object.entries(builders))("leaves a derived %s name unmarked", (_host, build) => {
		const envelope = build();

		expect(envelope?.project).toBe("checkout");
		expect(envelope).not.toHaveProperty("project_name_source");
	});
});

describe("raw-event sessions keep a chosen Project name", () => {
	const event = (id: string, extra: Record<string, unknown> = {}) => ({
		session_id: "stream-1",
		event_id: id,
		event_type: "user_prompt",
		payload: { type: "user_prompt", prompt_text: id },
		project: "garden-api",
		...extra,
	});

	it("keeps the choice when a later event for the same name omits it", () => {
		ingestRawEvents(store, event("e-1", { project_name_source: "chosen" }));
		ingestRawEvents(store, event("e-2"));

		expect(streamSource("stream-1")).toBe("chosen");
	});

	it("keeps the choice when a later event in the same batch omits it", () => {
		ingestRawEvents(store, {
			events: [event("e-1", { project_name_source: "chosen" }), event("e-2")],
		});

		expect(streamSource("stream-1")).toBe("chosen");
	});

	it("drops the choice when a later event in the same batch brings another name", () => {
		ingestRawEvents(store, {
			events: [
				event("e-1", { project_name_source: "chosen" }),
				event("e-2", { project: "garden" }),
			],
		});

		expect(streamSource("stream-1")).toBe(null);
	});

	it("drops the choice when a later event brings another name without one", () => {
		ingestRawEvents(store, event("e-1", { project_name_source: "chosen" }));
		ingestRawEvents(store, event("e-2", { project: "garden" }));

		expect(streamSource("stream-1")).toBe(null);
	});

	it("ignores a source it does not know and one without a name", () => {
		ingestRawEvents(store, event("e-1", { project_name_source: "remote" }));
		ingestRawEvents(store, event("e-2", { session_id: "stream-2", project: null }));

		expect(streamSource("stream-1")).toBe(null);
		expect(streamSource("stream-2")).toBe(null);
	});
});

describe("a batch whose request chose the Project name", () => {
	const event = (id: string, extra: Record<string, unknown> = {}) => ({
		session_id: "stream-1",
		event_id: id,
		event_type: "user_prompt",
		payload: { type: "user_prompt", prompt_text: id },
		...extra,
	});
	const batch = (events: unknown[]) => ({
		session_id: "stream-1",
		project: "garden-api",
		project_name_source: "chosen",
		events,
	});

	it("keeps the choice when an event repeats the name without saying how it was set", () => {
		ingestRawEvents(store, batch([event("e-1", { project: "garden-api" })]));

		expect(streamSource("stream-1")).toBe("chosen");
	});

	it("drops the choice when an event brings another name", () => {
		ingestRawEvents(store, batch([event("e-1", { project: "garden" })]));

		expect(streamSource("stream-1")).toBe(null);
	});

	it("keeps the choice for an OpenCode V2 event that repeats the name", () => {
		ingestRawEvents(store, {
			...batch([
				event("e-1", { source: "opencode", host_generation: "v2", project: "garden-api" }),
			]),
			source: "opencode",
			cwd: "/work/garden-api",
		});

		const rows = store.db
			.prepare("SELECT stream_id, project_name_source FROM raw_event_sessions")
			.all() as Array<{ stream_id: string; project_name_source: string | null }>;
		expect(rows).toEqual([
			{ stream_id: expect.stringMatching(/^opencode-v2:/), project_name_source: "chosen" },
		]);
	});
});

/** Puts this device in a Space and records the Project there, as a coordinator refresh would. */
async function recordProjectInSpace(project: string, scopeId: string) {
	store.db
		.prepare(`INSERT INTO replication_scopes
			(scope_id,label,kind,authority_type,coordinator_id,group_id,membership_epoch,status,created_at,updated_at)
			VALUES (?, ?, 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`)
		.run(scopeId, scopeId, COORDINATOR, GROUP, STAMP, STAMP);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id,device_id,role,status,membership_epoch,updated_at)
			VALUES (?,?,'member','active',1,?)`)
		.run(scopeId, store.deviceId, STAMP);
	await refreshTestScopeRows(store.db, {}, { keysDir: join(dir, "keys") });
	await refreshProjectSpaceCache(
		store.db,
		{ coordinatorId: COORDINATOR, groupId: GROUP },
		async ({ nonce }) => ({
			version: 1,
			scope_ids: [scopeId],
			records: [{ project_name: project, scope_id: scopeId, approved_remotes: [], revision: 1 }],
			changes: [],
			complete: true,
			request_nonce: nonce,
		}),
	);
}

describe("automatic capture files a chosen Project name by its record", () => {
	beforeEach(async () => {
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
		vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
		await recordProjectInSpace("garden-api", "space-workshop");
	});

	/** Captures a Claude session in a folder named like the Project, with no Git remote. */
	async function captureInFolder(sessionId: string) {
		const cwd = join(dir, "garden-api");
		mkdirSync(cwd, { recursive: true });
		for (const envelope of claudeEnvelopes(sessionId, cwd)) ingestRawEvents(store, envelope);
		await flushRawEvents(store, { observer }, { opencodeSessionId: sessionId, source: "claude" });
		return store.db
			.prepare(
				`SELECT m.scope_id, s.metadata_json FROM memory_items m
				 JOIN sessions s ON s.id = m.session_id WHERE m.kind = 'decision'`,
			)
			.get() as { scope_id: string; metadata_json: string };
	}

	it("files into the recorded Space when CODEMEM_PROJECT names the Project", async () => {
		vi.stubEnv("CODEMEM_PROJECT", "garden-api");

		const row = await captureInFolder("env-named");

		expect(JSON.parse(row.metadata_json)[PROJECT_NAME_SOURCE_METADATA_KEY]).toBe("chosen");
		expect(row.scope_id).toBe("space-workshop");
	});

	it("keeps the same name taken from the folder on this device", async () => {
		const row = await captureInFolder("folder-named");

		expect(JSON.parse(row.metadata_json)).not.toHaveProperty(PROJECT_NAME_SOURCE_METADATA_KEY);
		expect(row.scope_id).toBe(LOCAL_DEFAULT_SCOPE_ID);
	});
});
