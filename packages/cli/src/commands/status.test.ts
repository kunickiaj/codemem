import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Database,
	type OperationalStatusSnapshot,
	readRefusedAccessReport,
	VERSION,
} from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	boundAttention,
	createStatusCommand,
	type OperationalStatusReport,
	type StatusDependencies,
} from "./status.js";

const healthySnapshot: OperationalStatusSnapshot = {
	sync: { available: true, daemon_error: false, needs_attention: false, peer_errors: 0 },
	maintenance: { state: "idle", running: 0, failed: 0 },
	semantic_index: { state: "healthy", vector_table_present: true },
	raw_events: { available: true, pending: 0, failed_batches: 0 },
	observer: { available: true, failed_batches: 0, backoff_batches: 0, recent_failed_batches: 0 },
};

function harness(
	overrides: Partial<StatusDependencies> & { snapshot?: OperationalStatusSnapshot } = {},
) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const exitCodes: number[] = [];
	const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
		new Response(
			JSON.stringify({
				service: "codemem-viewer",
				ready: true,
				database: { reachable: true },
			}),
			{
				status: 200,
				headers: { "content-type": "application/json" },
			},
		),
	);
	const fakeDb = { close: vi.fn() } as unknown as Database;
	const { snapshot = healthySnapshot, ...deps } = overrides;
	const command = createStatusCommand({
		now: () => new Date("2026-08-11T12:00:00.000Z"),
		exists: () => true,
		readText: () => JSON.stringify({ pid: 1234, host: "127.0.0.1", port: 38_888 }),
		readConfig: () => ({ sync_enabled: true, observer_provider: "openai" }),
		resolveDbPath: () => "/safe/test.sqlite",
		connectReadOnly: () => fakeDb,
		collectDatabase: () => snapshot,
		readRefusedAccess: () => ({ state: "no_adopted_group" }),
		embeddingDisabled: () => false,
		fetch: fetchMock,
		isProcessRunning: () => true,
		env: {},
		writeStdout: (text) => stdout.push(text),
		writeStderr: (text) => stderr.push(text),
		setExitCode: (code) => exitCodes.push(code),
		...deps,
	});
	return { command, stdout, stderr, exitCodes, fetchMock };
}

describe("status command", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true });
	});

	it("reports a missing database without creating it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-status-missing-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "missing.sqlite");
		const collected = vi.fn();
		const { command, stdout, exitCodes } = harness({
			exists: () => false,
			resolveDbPath: () => dbPath,
			collectDatabase: collected,
		});

		await command.parseAsync(["--db-path", dbPath, "--json"], { from: "user" });

		expect(existsSync(dbPath)).toBe(false);
		expect(collected).not.toHaveBeenCalled();
		expect(JSON.parse(stdout[0] ?? "{}").database.state).toBe("missing");
		expect(exitCodes).toEqual([0]);
	});

	it("emits the exact required healthy JSON shape with one stdout object", async () => {
		const { command, stdout, stderr, exitCodes } = harness();
		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(stdout).toHaveLength(1);
		expect(stderr).toEqual([]);
		expect(exitCodes).toEqual([0]);
		expect(Object.keys(report)).toEqual([
			"checked_at",
			"ok",
			"version",
			"database",
			"runtime",
			"sync",
			"maintenance",
			"semantic_index",
			"raw_events",
			"observer",
			"attention",
		]);
		expect(report).toMatchObject({
			checked_at: "2026-08-11T12:00:00.000Z",
			ok: true,
			version: VERSION,
			database: { state: "ready" },
			runtime: { viewer: "running", pid: 1234 },
			sync: { state: "healthy" },
			maintenance: { state: "idle" },
			semantic_index: { state: "healthy" },
			raw_events: { state: "healthy", pending: 0 },
			observer: { state: "idle" },
			attention: [],
		});
	});

	it("suppresses newer-schema compatibility warnings in JSON mode", async () => {
		const close = vi.fn();
		const { command, stdout, stderr } = harness({
			connectReadOnly: (_path, options) => {
				options?.warn?.("newer schema compatibility warning");
				return { close } as unknown as Database;
			},
		});

		await command.parseAsync(["--json"], { from: "user" });

		expect(stdout).toHaveLength(1);
		expect(stderr).toEqual([]);
		expect(close).toHaveBeenCalledOnce();
	});
});

describe("status subsystem projection", () => {
	it("keeps warnings successful and exits zero for degraded reports", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.peer_errors = 2;
		const { command, stdout, exitCodes } = harness({ snapshot });
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("degraded");
		expect(report.ok).toBe(true);
		expect(report.attention[0]?.severity).toBe("warning");
		expect(exitCodes).toEqual([0]);
	});

	it("names each paired device that needs an update, unless sync is off", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.outdated_peers = ["Study laptop"];
		const report = async (enabled: boolean) => {
			const { command, stdout } = harness({
				snapshot,
				readConfig: () => ({ sync_enabled: enabled }),
			});
			await command.parseAsync(["--json"], { from: "user" });
			return JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		};

		expect((await report(true)).attention).toContainEqual({
			code: "peer_outdated",
			severity: "warning",
			message:
				"Study laptop runs a version of codemem that can't sync with this one. Update codemem on it.",
		});
		expect((await report(false)).attention).not.toContainEqual(
			expect.objectContaining({ code: "peer_outdated" }),
		);
	});

	it("keeps an unready viewer running and reports its readiness warning", async () => {
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					service: "codemem-viewer",
					ready: false,
					database: { reachable: false },
				}),
			),
		);
		const { command, stdout } = harness({ fetch: fetchMock });
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.runtime.viewer).toBe("running");
		expect(report.attention).toContainEqual(
			expect.objectContaining({ code: "viewer_not_ready", severity: "warning" }),
		);
	});

	it("uses configured loopback viewer defaults when no PID record exists", async () => {
		const { command, fetchMock } = harness({
			exists: (path) => !path.endsWith("viewer.pid"),
			env: { CODEMEM_VIEWER_HOST: "127.0.0.2", CODEMEM_VIEWER_PORT: "39999" },
		});
		await command.parseAsync(["--json"], { from: "user" });
		expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.2:39999/api/health");
	});

	it("sets ok false for error attention while still exiting zero", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.maintenance = { state: "failed", running: 0, failed: 1 };
		const { command, stdout, exitCodes } = harness({ snapshot });
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.ok).toBe(false);
		expect(report.attention).toContainEqual(
			expect.objectContaining({ code: "maintenance_failed", severity: "error" }),
		);
		expect(exitCodes).toEqual([0]);
	});

	it("projects disabled sync, unconfigured observer, and subsystem failures", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.semantic_index.state = "failed";
		snapshot.raw_events = { available: true, pending: 2_000_000, failed_batches: 1 };
		snapshot.observer.failed_batches = 1;
		const { command, stdout } = harness({
			snapshot,
			readConfig: () => ({ sync_enabled: false }),
		});
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("disabled");
		expect(report.observer.state).toBe("unconfigured");
		expect(report.semantic_index.state).toBe("failed");
		expect(report.raw_events).toEqual({ state: "failing", pending: 2_000_000 });
	});

	it("reads sync and observer presence from environment evidence", async () => {
		const { command, stdout } = harness({
			readConfig: () => ({}),
			env: { CODEMEM_SYNC_ENABLED: "true", CODEMEM_OBSERVER_PROVIDER: "openai" },
		});
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("healthy");
		expect(report.observer.state).toBe("idle");
	});

	it("does not treat observer tuning alone as configured", async () => {
		const { command, stdout } = harness({
			readConfig: () => ({ observer_tier_routing_enabled: false, observer_temperature: 0.2 }),
		});
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.observer.state).toBe("unconfigured");
	});
});

describe("status observer failure projection", () => {
	it("reports recent observer failures without claiming an active pause", async () => {
		// Arrange: database failures cannot confirm the worker's runtime deadline.
		const snapshot = structuredClone(healthySnapshot);
		snapshot.observer.backoff_batches = 1;
		snapshot.observer.recent_failed_batches = 1;
		const { command, stdout } = harness({ snapshot });
		// Act
		await command.parseAsync(["--json"], { from: "user" });
		// Assert
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.observer.state).toBe("degraded");
		expect(report.attention).toContainEqual(
			expect.objectContaining({ code: "observer_recent_failures", severity: "warning" }),
		);
		expect(report.ok).toBe(true);
	});

	it("does not report historical observer failures as current attention", async () => {
		// Arrange
		const snapshot = structuredClone(healthySnapshot);
		snapshot.observer.backoff_batches = 3;
		const { command, stdout, fetchMock } = harness({ snapshot });
		// Act
		await command.parseAsync(["--json"], { from: "user" });
		// Assert: the health-only probe supplies no observer timer evidence.
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.observer.state).toBe("idle");
		expect(report.attention).toEqual([]);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0]?.[0]).toContain("/api/health");
	});

	it("keeps exhausted observer failures as errors ahead of recent failures", async () => {
		// Arrange
		const snapshot = structuredClone(healthySnapshot);
		snapshot.observer.failed_batches = 1;
		snapshot.observer.recent_failed_batches = 1;
		const { command, stdout } = harness({ snapshot });
		// Act
		await command.parseAsync(["--json"], { from: "user" });
		// Assert
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.observer.state).toBe("failed");
		expect(report.ok).toBe(false);
		expect(report.attention).toEqual([
			expect.objectContaining({ code: "observer_failed", severity: "error" }),
		]);
	});
});

describe("status sync projection", () => {
	it("warns about a daemon error when peers have synced since", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.daemon_error = true;
		snapshot.sync.daemon_error_at = "2026-08-11T09:00:00.000Z";
		snapshot.sync.latest_peer_sync_at = "2026-08-11T11:55:00.000Z";
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("degraded");
		expect(report.ok).toBe(true);
		expect(report.attention).toEqual([
			{
				code: "sync_daemon_warning",
				severity: "warning",
				message:
					"The sync daemon reported a problem 3h ago, but peers have synced since (last 5m ago); run `codemem sync doctor`",
			},
		]);
	});

	it("reports a sync error with its age when no peer has synced since", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.daemon_error = true;
		snapshot.sync.daemon_error_at = "2026-08-11T11:00:00.000Z";
		snapshot.sync.latest_peer_sync_at = "2026-08-11T10:00:00.000Z";
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("error");
		expect(report.ok).toBe(false);
		expect(report.attention).toContainEqual({
			code: "sync_daemon_error",
			severity: "error",
			message: "Sync has not succeeded since an error 1h ago; run `codemem sync doctor`",
		});
	});

	it("keeps needs_attention an error even when peers sync", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.needs_attention = true;
		snapshot.sync.latest_peer_sync_at = "2026-08-11T11:55:00.000Z";
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("error");
	});

	it("asks for attention once while the database lacks a trigger, without changing the state", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.database_trigger_missing = true;
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("healthy");
		expect(report.attention.map((item) => item.code)).toEqual(["database_trigger_missing"]);
		expect(report.attention[0]?.message).toContain(
			"maintenance database repair-triggers --db-path '/safe/test.sqlite'",
		);
	});

	it("says that received memories wait when only the trigger on who they named is missing", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.database_trigger_missing = true;
		snapshot.sync.database_only_sent_person_trigger_missing = true;
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention[0]?.message).toContain("received memories aren't sent on");
		expect(report.attention[0]?.message).toContain("repair-triggers");
		expect(report.attention[0]?.message).not.toContain("count");
	});

	it.each([
		["the accepted keys are", "database_accepted_keys_missing"],
		["the record of who memories named is", "database_sent_persons_missing"],
	] as const)("names export and import when %s what is missing", async (_, flag) => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.database_trigger_missing = true;
		snapshot.sync[flag] = true;
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention[0]?.message).toContain("codemem memory export");
		expect(report.attention[0]?.message).not.toContain("repair-triggers");
		expect(report.attention[0]?.message).not.toContain("don't count");
	});

	it("reports offline peers as a warning with their count", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.peer_errors = 2;
		snapshot.sync.latest_peer_sync_at = "2026-08-11T11:55:00.000Z";
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.state).toBe("degraded");
		expect(report.ok).toBe(true);
		expect(report.attention).toEqual([
			{
				code: "sync_degraded",
				severity: "warning",
				message:
					"2 peers failed the last sync attempt; run `codemem sync peers` or `codemem sync doctor`",
			},
		]);
	});
});

describe("status warning about writers' statements", () => {
	it("says that writers' statements may be out of date when only those lost a trigger", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.database_trigger_missing = true;
		snapshot.sync.database_statement_records_missing = true;
		snapshot.sync.database_only_statement_records_missing = true;
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention[0]?.message).toContain("may be out of date");
		expect(report.attention[0]?.message).not.toContain("confirmations");
	});

	it.each([
		["confirmations", false, "confirmations"],
		["the trigger on who memories named", true, "sent on"],
	] as const)("says both when statements and %s lost a trigger", async (_, onlySent, other) => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.sync.database_trigger_missing = true;
		snapshot.sync.database_statement_records_missing = true;
		if (onlySent) snapshot.sync.database_only_sent_person_trigger_missing = true;
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention[0]?.message).toContain("may be out of date");
		expect(report.attention[0]?.message).toContain("kept statements of who wrote");
		expect(report.attention[0]?.message).toContain(other);
	});
});

describe("status observer failure wording", () => {
	it("says how many observer batches failed in the last 24 hours and how long ago", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.observer.recent_failed_batches = 3;
		snapshot.observer.latest_recent_failure_at = "2026-08-11T07:00:00.000Z";
		const { command, stdout } = harness({ snapshot });

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention).toEqual([
			{
				code: "observer_recent_failures",
				severity: "warning",
				message:
					"3 observer batches failed in the last 24 hours, most recently 5h ago. Run `codemem diagnostics capture status`",
			},
		]);
	});
});

describe("status output and usage", () => {
	it("renders compact human output and detailed command suggestions", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.raw_events.pending = 3;
		const { command, stdout } = harness({ snapshot });
		await command.parseAsync([], { from: "user" });
		expect(stdout).toHaveLength(1);
		expect(stdout[0]).toContain("codemem service status OK");
		expect(stdout[0]).toContain("Raw events:     backlogged (3 pending)");
		expect(stdout[0]).toContain("codemem diagnostics capture status");
	});

	it("emits one structured error and exits one on collection failure", async () => {
		const close = vi.fn();
		const { command, stdout, stderr, exitCodes } = harness({
			connectReadOnly: () => ({ close }) as unknown as Database,
			collectDatabase: () => {
				throw new Error("sensitive database failure");
			},
		});
		await command.parseAsync(["--json"], { from: "user" });
		expect(stdout).toEqual([
			JSON.stringify({ error: "status_failed", message: "Unable to collect operational status" }),
		]);
		expect(stderr).toEqual([]);
		expect(exitCodes).toEqual([1]);
		expect(stdout[0]).not.toContain("sensitive");
		expect(close).toHaveBeenCalledOnce();
	});

	it("rejects positional arguments as usage errors", async () => {
		const { command, stdout, exitCodes } = harness();
		await command.parseAsync(["unexpected", "--json"], { from: "user" });
		expect(JSON.parse(stdout[0] ?? "{}").error).toBe("usage_error");
		expect(exitCodes).toEqual([2]);
	});

	it("rejects unknown options as usage errors", async () => {
		const { command, stdout, exitCodes } = harness();
		await command.parseAsync(["--json", "--bogus"], { from: "user" });
		expect(JSON.parse(stdout[0] ?? "{}").error).toBe("usage_error");
		expect(exitCodes).toEqual([2]);
	});

	it("registers shared options and no positional arguments", () => {
		const { command } = harness();
		expect(command.registeredArguments).toHaveLength(0);
		expect(command.options.map((option) => option.flags)).toEqual([
			"-d, --db-path <path>",
			"--db <path>",
			"-c, --config <path>",
			"-j, --json",
		]);
		expect(command.helpInformation()).toContain("status [options]");
	});

	it("caps and bounds attention entries", () => {
		const attention = boundAttention(
			Array.from({ length: 25 }, (_, index) => ({
				code: `unsafe code ${index}${"x".repeat(80)}`,
				severity: "warning" as const,
				message: "m".repeat(600),
			})),
		);
		expect(attention).toHaveLength(20);
		expect(attention.every((item) => item.code.length <= 64 && item.message.length <= 500)).toBe(
			true,
		);
	});
});

describe("status semantic index projection", () => {
	it("reports disabled semantic index without an attention warning", async () => {
		const snapshot = structuredClone(healthySnapshot);
		snapshot.semantic_index.state = "disabled";
		const { command, stdout } = harness({ snapshot, embeddingDisabled: () => true });
		await command.parseAsync(["--json"], { from: "user" });
		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.semantic_index.state).toBe("disabled");
		expect(report.attention.map((item) => item.code)).not.toEqual(
			expect.arrayContaining([expect.stringMatching(/^semantic_index_/)]),
		);
	});

	it.each([
		["a refused device with access", 1, [], 1, "had access in 1 place"],
		["a group that couldn't be checked", 0, ["group"], undefined, "Couldn't fully check"],
	])("says there was %s", async (_name, count, uncheckedGroups, field, said) => {
		const entries = Array.from({ length: count }, () => ({}) as never);
		const checkedAt = "2026-01-01T00:00:00.000Z";
		const { command, stdout } = harness({
			readRefusedAccess: () => ({ state: "checked", checkedAt, entries, uncheckedGroups }),
		});

		await command.parseAsync(["--json"], { from: "user" });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.sync.refused_access).toBe(field);
		expect(report.attention).toEqual([
			{
				code: "refused_access_in_adopted_group",
				severity: "warning",
				message: expect.stringContaining(said),
			},
		]);
		expect(report.ok).toBe(true);
	});

	it("asks the coordinator nothing, and says when refused devices weren't checked yet", async () => {
		const directory = mkdtempSync(join(tmpdir(), "status-refused-"));
		const asked = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("not allowed"));
		// The stored adopted group is the only row that this database answers with.
		const db = {
			prepare: () => ({
				get: () => 1,
				pluck: () => ({ all: () => ["group"] }),
			}),
			close: () => {},
		} as unknown as Database;
		const { command, stdout, fetchMock } = harness({
			resolveDbPath: () => join(directory, "mem.sqlite"),
			connectReadOnly: () => db,
			readConfig: () => ({
				sync_enabled: true,
				sync_coordinator_url: "https://coordinator.invalid",
				sync_coordinator_admin_secret: "fixture",
			}),
			readRefusedAccess: readRefusedAccessReport,
		});

		await command.parseAsync(["--json"], { from: "user" });
		asked.mockRestore();
		rmSync(directory, { recursive: true, force: true });

		const report = JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport;
		expect(report.attention.map((item) => item.message)).toContainEqual(
			expect.stringContaining("hasn't checked yet"),
		);
		expect(asked).not.toHaveBeenCalled();
		for (const [url] of fetchMock.mock.calls)
			expect(String(url)).not.toContain("coordinator.invalid");
	});
});

it("says what to do about a device that syncs in a different way, unless sync is off", async () => {
	const snapshot = structuredClone(healthySnapshot);
	snapshot.sync.mismatched_peers = ["Set both to the same value."];
	const attention = async (enabled: boolean) => {
		const readConfig = () => ({ sync_enabled: enabled });
		const { command, stdout } = harness({ snapshot, readConfig });
		await command.parseAsync(["--json"], { from: "user" });
		return (JSON.parse(stdout[0] ?? "{}") as OperationalStatusReport).attention;
	};
	const named = {
		code: "peer_syncs_differently",
		severity: "warning",
		message: "Set both to the same value.",
	};

	expect(await attention(true)).toContainEqual(named);
	expect(await attention(false)).not.toContainEqual(named);
});
