/* Sessions that extraction withholds show up in the reports, and a boundary doesn't wait for them. */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRetrievalSurface } from "@codemem/core";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { directEnqueuePiHook, ingestPiHookPayload } from "./pi-hook-ingest.js";
import { createStatusCommand } from "./status.js";
import { syncCommand } from "./sync.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-withheld-cli-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PLUGIN_LOG", "0");
	vi.stubEnv("CODEMEM_PI_HOOK_LOCK_DIR", join(dir, "lock"));
	vi.stubEnv("CODEMEM_PI_HOOK_SPOOL_DIR", join(dir, "spool"));
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	const at = new Date().toISOString();
	recordRetrievalSurface(store.db, {
		attemptId: "0b0c3c0e-3f2b-4c61-9d52-0a5f3f8f8a10",
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [spaces.unauthorizedId],
		recorderVersion: "test",
		source: "pi",
		streamId: "talk",
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function capture() {
	const event = {
		piEvent: "message_end",
		role: "user",
		entryId: "first",
		sessionId: "talk",
		text: "How is the garden watered in summer?",
	};
	expect(directEnqueuePiHook(event, fixture.dbPath).inserted).toBe(1);
}

it("shows them in sync doctor and in status", async () => {
	const { spaces, dbPath, deny } = fixture;
	const lines: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
	const run = async (json: boolean) => {
		lines.length = 0;
		const args = ["--db-path", dbPath, ...(json ? ["--json"] : [])];
		await syncCommand.parseAsync(["doctor", ...args], { from: "user" });
		const status = createStatusCommand({
			fetch: vi.fn().mockRejectedValue(new Error("no Viewer")),
			writeStdout: (text) => lines.push(text),
			setExitCode: () => {},
		});
		await new Command().addCommand(status).parseAsync(["status", ...args], { from: "user" });
		return [...lines];
	};
	capture();
	expect((await run(true)).join()).not.toContain("device_removed");
	deny();
	const withheld = [
		{ space_id: spaces.unauthorizedScopeId, sessions: 1, reason: "device_removed" },
	];
	const [doctor, status] = (await run(true)).map((text) => JSON.parse(text));
	expect(doctor.withheld_sessions).toEqual(withheld);
	expect(status.raw_events.withheld_sessions).toEqual(withheld);
	const text = (await run(false)).join("\n");
	const line = `1 session waits for access to Space ${spaces.unauthorizedScopeId}`;
	expect(text).toContain(`- Not extracted: ${line}`);
	expect(text).toContain(`\n  ${line}`);
	expect(text).not.toContain("garden");
});

it("finishes a Pi boundary without an extraction", async () => {
	const { store, dbPath, deny } = fixture;
	capture();
	deny();
	const result = await ingestPiHookPayload(
		{ piEvent: "session_shutdown", sessionId: "talk" },
		{ host: "127.0.0.1", port: 9, db: dbPath },
		{ httpIngest: async () => ({ ok: true, inserted: 0, skipped: 0 }) },
	);
	expect(result.via).toBe("http");
	const spool = join(dir, "spool");
	const waiting = existsSync(spool) ? readdirSync(spool).filter((n) => n.endsWith(".json")) : [];
	expect(waiting).toEqual([]);
	expect(store.rawEventFlushState("talk", "pi")).toBe(-1);
	expect(store.rawEventsSinceBySeq("talk", "pi").length).toBeGreaterThan(0);
});
