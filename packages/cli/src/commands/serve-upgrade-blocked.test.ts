import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectAsEarlierRelease } from "../../../core/src/exclusive-store-upgrade-test-fixtures.js";

const openStore = vi.hoisted(() => vi.fn());
vi.mock("@codemem/server", () => ({
	advancePendingProjectSharesOperation: vi.fn(),
	advanceProjectShareOperation: vi.fn(),
	closeStoreAsync: vi.fn(),
	convertLegacyPairingAssignmentsOperation: vi.fn(),
	createApp: vi.fn(),
	createRecipientPolicyReconcilerEffects: vi.fn(),
	createViewerRawEventInbox: vi.fn(),
	getStore: openStore,
	reconcileConfiguredCoordinatorEnrollment: vi.fn(),
	reconcileRecipientPolicyProjectsOperation: vi.fn(),
}));

import { runServeInvocation, stopExistingViewer } from "./serve.js";
import { resolveServeInvocation } from "./serve-invocation.js";
import { VIEWER_STARTUP_REPORT_ENV } from "./viewer-lock-claim.js";

let directory: string;
let previousExitCode: typeof process.exitCode;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-serve-upgrade-"));
	previousExitCode = process.exitCode;
	process.exitCode = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = previousExitCode;
	rmSync(directory, { recursive: true, force: true });
});

it.each([
	["an earlier client has the store open", "wal", "another process still has it open"],
	["the store isn't in WAL mode", "delete", "restore a SQLite backup of this store into it"],
])("tells the terminal and a waiting background start when %s", async (_name, mode, reason) => {
	const dbPath = join(directory, "mem.sqlite");
	const earlierClient = connectAsEarlierRelease(dbPath);
	earlierClient.pragma(`journal_mode = ${mode}`);
	const print = vi.spyOn(process.stdout, "write").mockReturnValue(true);
	const send = vi.spyOn(process as Required<typeof process>, "send").mockReturnValue(true);
	vi.stubEnv(VIEWER_STARTUP_REPORT_ENV, "1");
	// The foreground start sets this one for the store it would open.
	vi.stubEnv("CODEMEM_DB", process.env.CODEMEM_DB);
	const invocation = resolveServeInvocation(undefined, { dbPath, host: "127.0.0.1", port: "1" });
	try {
		await runServeInvocation(invocation, {
			nativeRuntimeAllowsServeStart: async () => true,
			stopExistingViewer,
		});
	} finally {
		earlierClient.close();
	}

	const blocked = expect.stringContaining(reason);
	expect(send.mock.calls.map(([event]) => event)).toContainEqual(
		expect.objectContaining({ state: "failed", message: blocked }),
	);
	expect(print.mock.calls.map(([chunk]) => String(chunk)).join("")).toEqual(blocked);
	expect(process.exitCode).toBe(1);
	expect(openStore).not.toHaveBeenCalled();
});
