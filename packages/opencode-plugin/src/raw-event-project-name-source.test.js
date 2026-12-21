import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRawEventDelivery } from "../.opencode/lib/raw-event-delivery.js";
import { writeRawEventSpoolEntry } from "../.opencode/lib/raw-event-spool.js";
import { __testUtils } from "../.opencode/lib/runtime.js";

const homes = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

/**
 * Delivers one event the way the runtime wires it, and returns the body the viewer received.
 * The session runs in the folder this process started in, where CODEMEM_PROJECT applies.
 */
async function deliveredEnvelope() {
	const home = await mkdtemp(join(tmpdir(), "codemem-project-source-"));
	homes.push(home);
	const cwd = process.cwd();
	const post = vi.fn(async () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 }));
	vi.stubGlobal("fetch", post);
	const projectNameSource = __testUtils.resolveProjectNameSource(cwd);
	const delivery = createRawEventDelivery({
		backoffMs: 1_000,
		buildEnvelope: (input) => __testUtils.buildRawEventEnvelope({ ...input, projectNameSource }),
		classifyViewerFailure: () => "connection",
		cwd,
		discardResponseBody: () => {},
		enabled: true,
		failureActions: { connection: "check viewer" },
		fetchRawEventsStatus: async () =>
			new Response(JSON.stringify({ ingest: { available: true } }), { status: 200 }),
		hostLog: async () => {},
		hostNotify: null,
		identityTarget: null,
		isActive: () => true,
		logLine: async () => {},
		nextEventId: () => "event-1",
		projectName: __testUtils.resolveProjectName(null, cwd),
		promptPackDbPath: join(home, "mem.sqlite"),
		rawEventsStatusTimeoutMs: 100,
		rawEventsStatusUrl: "http://viewer/status",
		rawEventsUrl: "http://viewer/events",
		sessionStartedAt: () => null,
		spoolHome: home,
		statusCheckMs: 30_000,
	});
	await delivery.deliver({ sessionID: "session-1", type: "user_prompt", payload: {} });
	const call = post.mock.calls.find(([url]) => url === "http://viewer/events");
	return JSON.parse(call[1].body);
}

describe("Project name source in raw events", () => {
	it("marks a name from CODEMEM_PROJECT as chosen", async () => {
		vi.stubEnv("CODEMEM_PROJECT", "garden-api");

		const envelope = await deliveredEnvelope();

		expect(envelope.project).toBe("garden-api");
		expect(envelope.project_name_source).toBe("chosen");
	});

	it("sends no source for a name derived from the folder", async () => {
		vi.stubEnv("CODEMEM_PROJECT", "");

		const envelope = await deliveredEnvelope();

		expect(envelope.project).toBeTruthy();
		expect(envelope).not.toHaveProperty("project_name_source");
	});

	it("treats a source that only differs between runtimes as the same saved event", async () => {
		const home = await mkdtemp(join(tmpdir(), "codemem-project-source-spool-"));
		homes.push(home);
		const envelope = { event_id: "e-1", event_type: "user_prompt", payload: {} };
		const context = { cwd: "/work/garden", project: "garden", started_at: null };
		await writeRawEventSpoolEntry({ envelope: { ...envelope, ...context }, homeDir: home });

		await expect(
			writeRawEventSpoolEntry({
				envelope: { ...envelope, ...context, project_name_source: "chosen" },
				homeDir: home,
			}),
		).resolves.toBeTruthy();
	});
});
