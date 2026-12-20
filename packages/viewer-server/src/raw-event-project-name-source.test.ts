import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	flushRawEvents,
	type IngestOptions,
	ingestRawEvents,
	MemoryStore,
	PROJECT_NAME_SOURCE_METADATA_KEY,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./index.js";
import { FileRawEventInbox } from "./raw-event-inbox.js";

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

let root: string;
let store: MemoryStore;
let inbox: FileRawEventInbox;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	root = mkdtempSync(join(tmpdir(), "codemem-project-source-route-"));
	store = new MemoryStore(join(root, "mem.sqlite"));
	inbox = new FileRawEventInbox({
		directory: join(root, "inbox"),
		processEntry: async ({ request }) => {
			ingestRawEvents(store, request);
		},
	});
	app = createApp({ storeFactory: () => store, rawEventInbox: inbox });
	inbox.start();
});

afterEach(async () => {
	await inbox.stop();
	store.close();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function post(body: Record<string, unknown>): Promise<Response> {
	return app.request("/api/raw-events", {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: "http://localhost" },
		body: JSON.stringify(body),
	});
}

/** Posts a prompt and an edit for one stream, as a host would, and waits until both are stored. */
async function capture(sessionId: string, extra: Record<string, unknown>) {
	const base = { session_id: sessionId, cwd: join(root, "checkout"), ...extra };
	const events = [
		{ event_type: "user_prompt", payload: { type: "user_prompt", prompt_text: "Fix parsing" } },
		{
			event_type: "tool.execute.after",
			payload: { type: "tool.execute.after", tool: "edit", args: { filePath: "parser.ts" } },
		},
		{
			event_type: "assistant_message",
			payload: { type: "assistant_message", assistant_text: "Parser now rejects bad input." },
		},
	];
	for (const [index, event] of events.entries()) {
		const response = await post({ ...base, ...event, event_id: `${sessionId}-${index}` });
		expect(response.status).toBe(202);
	}
	await vi.waitFor(async () => expect((await inbox.status()).pending).toBe(0));
}

async function flushedSessionMetadata(sessionId: string): Promise<Record<string, unknown>> {
	await flushRawEvents(store, { observer }, { opencodeSessionId: sessionId });
	const row = store.db
		.prepare(
			`SELECT s.metadata_json FROM sessions s
			 JOIN opencode_sessions o ON o.session_id = s.id WHERE o.stream_id = ?`,
		)
		.get(sessionId) as { metadata_json: string };
	return JSON.parse(row.metadata_json) as Record<string, unknown>;
}

describe("raw-event route and Project name source", () => {
	it("records a chosen name from the envelope on the session that flush creates", async () => {
		await capture("chosen-session", { project: "garden-api", project_name_source: "chosen" });

		const metadata = await flushedSessionMetadata("chosen-session");

		expect(metadata[PROJECT_NAME_SOURCE_METADATA_KEY]).toBe("chosen");
	});

	it("records no source for a client that does not send one", async () => {
		await capture("plain-session", { project: "garden-api" });

		const metadata = await flushedSessionMetadata("plain-session");

		expect(metadata).not.toHaveProperty(PROJECT_NAME_SOURCE_METADATA_KEY);
	});

	it("rejects a source that is not a string", async () => {
		const response = await post({
			session_id: "bad-session",
			event_id: "bad-1",
			event_type: "user_prompt",
			payload: {},
			project: "garden-api",
			project_name_source: 1,
		});

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "project_name_source must be string" });
	});
});
