import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginAttemptCapture, matchesTaskCapture } from "./learning-attempt-capture.js";
import { OfflineTaskRunner } from "./learning-offline-task.js";
import { buildMemoryPackWithTraceAsync } from "./pack.js";
import { recordPromptPackArtifacts } from "./prompt-pack-ledger.js";
import { MemoryStore } from "./store.js";

const session = "fixture-session";
const operation = "configure-validation";
const manifest = JSON.stringify({ name: "validation", version: "2.0.0" });
let store: MemoryStore;
let runner: OfflineTaskRunner;
let sandbox: string;
let checkout: { root: string; repositoryIdentity: string };
let file: string;

beforeEach(() => {
	store = new MemoryStore(":memory:");
	vi.spyOn(store, "semanticSearchAsync").mockResolvedValue([]);
	runner = new OfflineTaskRunner();
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "offline-task-")));
	checkout = { root: join(sandbox, "checkout"), repositoryIdentity: "fixture" };
	const tool = join(checkout.root, "node_modules", "validation");
	mkdirSync(tool, { recursive: true });
	file = join(tool, "package.json");
	writeFileSync(file, manifest);
});

afterEach(() => {
	vi.restoreAllMocks();
	store.close();
	rmSync(sandbox, { recursive: true });
});

async function capture(attemptId: string, hostSessionId: string, version?: string) {
	beginAttemptCapture(store.db, attemptId, hostSessionId);
	const filters = { checkout: version ? { tool_version: version } : undefined };
	const pack = await buildMemoryPackWithTraceAsync(
		store,
		"quasar",
		10,
		512,
		filters,
		{ compressionMode: "off" },
		{ source: "opencode", hostSessionId },
	);
	const recorded = recordPromptPackArtifacts(
		store.db,
		{
			attemptId,
			source: "opencode",
			sourceSessionId: hostSessionId,
			startedAt: "2026-08-03T10:00:00.000Z",
			completedAt: "2026-08-03T10:00:00.025Z",
		},
		"quasar",
		filters,
		pack,
	);
	expect(recorded).toMatchObject({ ok: true, value: { inserted: true } });
	expect(matchesTaskCapture(store.db, attemptId, hostSessionId, version ?? "2")).toBe(true);
}

function start() {
	const id = runner.start(store, checkout, operation);
	if (!id) throw new Error("Expected a valid job");
	return id;
}

it("uses only the host attempt and store for the duration of the observation", async () => {
	const previous = randomUUID();
	await capture(previous, session);
	const result = await runner.duringHostObservation(
		store,
		checkout,
		operation,
		session,
		async (id) => {
			expect(runner.current(store, previous)).toBeNull();
			expect(runner.current(store, id)).toBeNull();
			await capture(id, session, "2");
			// A second handle to the same connection would pass the capture check alone.
			expect(runner.current(new Proxy(store, {}), id)).toBeNull();
			expect(runner.current(store, id)).toEqual({
				session,
				repositoryIdentity: "fixture",
				conditions: { taskKey: "enable-check", tool: "validation", toolVersion: "2" },
			});
			return id;
		},
	);
	if (!result) throw new Error("Expected the observation result");
	expect(runner.current(store, result)).toBeNull();
	await runner.duringHostObservation(store, checkout, null, session, async (id) => {
		expect(runner.current(store, result)).toBeNull();
		await capture(id, session);
		expect(runner.current(store, id)?.conditions.taskKey).toBeNull();
	});
});

it("rejects a capture from a different session and a conflicting version hint", async () => {
	const active = start();
	const other = randomUUID();
	await capture(other, session);
	expect(runner.current(store, other)).toBeNull();
	const mismatch = randomUUID();
	await capture(mismatch, active, "3");
	expect(runner.current(store, mismatch)).toBeNull();
	const valid = randomUUID();
	await capture(valid, active);
	expect(runner.current(store, valid)?.session).toBe(active);
	runner.stop();
	expect(runner.current(store, valid)).toBeNull();
});

it("keeps an active host job when an observation overlaps it", async () => {
	const active = start();
	const run = vi.fn(async () => "unexpected");
	expect(await runner.duringHostObservation(store, checkout, operation, active, run)).toBeNull();
	expect(run).not.toHaveBeenCalled();
	const id = randomUUID();
	await capture(id, active);
	expect(runner.current(store, id)?.session).toBe(active);
});

it("discards a superseded observation without stopping its successor", async () => {
	const pending = runner.duringHostObservation(store, checkout, operation, session, async (id) => {
		await capture(id, session);
		return "old result";
	});
	const successor = runner.start(store, checkout, "select-test-suite");
	if (!successor) throw new Error("Expected a successor");
	expect(await pending).toBeNull();
	const id = randomUUID();
	await capture(id, successor);
	expect(runner.current(store, id)?.conditions.taskKey).toBe("choose-tests");
	expect(runner.start(store, { ...checkout, repositoryIdentity: " " }, operation)).toBeNull();
	expect(runner.current(store, id)).toBeNull();
});

it("rejects overlap and discards a result if the host stops the job", async () => {
	const pending = runner.duringHostObservation(
		store,
		checkout,
		operation,
		session,
		async () => "old",
	);
	const nested = runner.duringHostObservation(
		store,
		checkout,
		operation,
		session,
		async () => "nested",
	);
	runner.stop();
	expect(await nested).toBeNull();
	expect(await pending).toBeNull();
	expect(
		await runner.duringHostObservation(store, checkout, operation, session, async () => "new"),
	).toBe("new");
});

it("propagates host errors and releases the job for another observation", async () => {
	const failure = new Error("host failed");
	const pending = runner.duringHostObservation(store, checkout, operation, session, async (id) => {
		await capture(id, session);
		throw failure;
	});
	await expect(pending).rejects.toBe(failure);
	expect(
		await runner.duringHostObservation(store, checkout, operation, session, async () => "retry"),
	).toBe("retry");
});

it("ends the job after an in-place manifest update even if the tool version matches", async () => {
	const id = randomUUID();
	await capture(id, start());
	expect(runner.current(store, id)).not.toBeNull();
	writeFileSync(file, `${manifest}\n`);
	expect(runner.current(store, id)).toBeNull();
});

it("ends the job when an identical manifest replaces the registered file", async () => {
	const id = randomUUID();
	await capture(id, start());
	expect(runner.current(store, id)).not.toBeNull();
	renameSync(file, `${file}.old`);
	writeFileSync(file, manifest);
	expect(runner.current(store, id)).toBeNull();
	expect(
		await runner.duringHostObservation(store, checkout, operation, session, async () => "fresh"),
	).toBe("fresh");
});

it("checks the checkout again before returning even when the tool file itself survives", async () => {
	const result = await runner.duringHostObservation(
		store,
		checkout,
		operation,
		session,
		async (id) => {
			await capture(id, session);
			expect(runner.current(store, id)).not.toBeNull();
			const old = join(sandbox, "old");
			renameSync(checkout.root, old);
			mkdirSync(checkout.root);
			renameSync(join(old, "node_modules"), join(checkout.root, "node_modules"));
			return "stale";
		},
	);
	expect(result).toBeNull();
});

it.each(["checkout", "directory", "file"])("rejects a symlink at the %s", (kind) => {
	let path = checkout.root;
	if (kind === "directory") path = join(checkout.root, "node_modules");
	if (kind === "file") path = file;
	renameSync(path, `${path}.real`);
	symlinkSync(`${path}.real`, path, kind === "file" ? "file" : "dir");
	expect(runner.start(store, checkout, operation)).toBeNull();
});

it.each([
	"{",
	"[]",
	manifest.padEnd(16385),
	JSON.stringify({ name: "runner", version: "2.0.0" }),
	JSON.stringify({ name: "validation", version: "2.1.0" }),
])("rejects invalid installation evidence at registration (case %#)", (contents) => {
	writeFileSync(file, contents);
	expect(runner.start(store, checkout, operation)).toBeNull();
});
