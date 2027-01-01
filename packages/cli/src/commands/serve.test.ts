import * as fs from "node:fs";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@codemem/core";
import { MemoryStore } from "@codemem/core";
import * as server from "@codemem/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildForegroundRunnerArgs,
	buildMaintenanceWorkerArgs,
	commandHasExactDbPath,
	createSavedViewerRecall,
	createViewerRecall,
	extractViewerPid,
	isLikelyMaintenanceWorkerCommand,
	isLikelyViewerCommand,
	isLocalHost,
	isLoopbackOnlyHost,
	isSqliteVecLoadFailure,
	maintenanceWorkerPidFilePath,
	pickViewerPidCandidate,
	preflightServeNativeRuntime,
	prepareViewerDatabase,
	requiredNativeRuntimeFailureDiagnostics,
	respondsLikeCodememViewer,
	runServeCoordinatorMaintenance,
	runServeInvocation,
	serveRelayDaemonOptions,
	sqliteVecFailureDiagnostics,
	startForegroundViewer,
	terminateTrustedMaintenanceWorker,
	terminateVerifiedViewer,
} from "./serve.js";
import {
	resolveLegacyServeInvocation,
	resolveServeInvocation,
	resolveStartServeInvocation,
	resolveStopRestartInvocation,
} from "./serve-invocation.js";

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs")>()),
}));

type MaintenanceDependencies = Parameters<typeof runServeCoordinatorMaintenance>[1];

/** Runs maintenance with no older device assignment left to convert, unless a test supplies that stage. */
function runCoordinatorMaintenance(
	store: MemoryStore,
	dependencies: Omit<MaintenanceDependencies, "convertLegacyPairingAssignments"> &
		Partial<Pick<MaintenanceDependencies, "convertLegacyPairingAssignments">>,
) {
	return runServeCoordinatorMaintenance(store, {
		convertLegacyPairingAssignments: async () => ({
			status: "already_converted",
			waitingReason: null,
		}),
		...dependencies,
	});
}

describe("the check for refused devices in service maintenance", () => {
	it("is kept up even when the turn ends in a failure", async () => {
		const refreshRefusedAccess = vi.fn(async () => {});
		const refreshTeamRosters = vi.fn(async () => {});
		const store = {} as MemoryStore;

		await expect(
			runCoordinatorMaintenance(store, {
				advancePendingProjectShares: async () => ({ processed: 1, failed: 1 }),
				reconcileConfiguredCoordinatorEnrollment: async () => ({
					groupsProcessed: 0,
					failedGroups: 0,
				}),
				reconcileRecipientPolicyProjects: async () => ({ processed: 0, failed: 0 }),
				refreshRefusedAccess,
				refreshTeamRosters,
			}),
		).rejects.toThrow("share operation maintenance failed");

		expect(refreshRefusedAccess).toHaveBeenCalledWith(store);
		// The check reads what this device has recorded about its Teams.
		expect(refreshTeamRosters).toHaveBeenCalledBefore(refreshRefusedAccess);
	});
});

describe("serve command option resolution", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("treats bare serve as a foreground start", () => {
		const resolved = resolveLegacyServeInvocation({ host: "127.0.0.1", port: "38888" });
		expect(resolved).toEqual({
			mode: "start",
			dbPath: null,
			configPath: null,
			host: "127.0.0.1",
			port: 38888,
			background: false,
		});
	});

	it("treats serve --background as a background start", () => {
		const resolved = resolveLegacyServeInvocation({
			host: "127.0.0.1",
			port: "38888",
			background: true,
		});
		expect(resolved.mode).toBe("start");
		expect(resolved.background).toBe(true);
	});

	it("maps serve --stop to stop mode", () => {
		const resolved = resolveLegacyServeInvocation({
			host: "127.0.0.1",
			port: "38888",
			stop: true,
		});
		expect(resolved.mode).toBe("stop");
		expect(resolved.background).toBe(false);
	});

	it("maps serve --restart to restart mode", () => {
		const resolved = resolveLegacyServeInvocation({
			host: "127.0.0.1",
			port: "38888",
			restart: true,
		});
		expect(resolved.mode).toBe("restart");
		expect(resolved.background).toBe(true);
	});

	it("rejects conflicting legacy stop and restart flags", () => {
		expect(() =>
			resolveLegacyServeInvocation({
				host: "127.0.0.1",
				port: "38888",
				stop: true,
				restart: true,
			}),
		).toThrow("Use only one of --stop or --restart");
	});

	it("maps serve stop to stop mode", () => {
		const resolved = resolveStopRestartInvocation("stop", {
			host: "127.0.0.1",
			port: "38888",
		});
		expect(resolved.mode).toBe("stop");
		expect(resolved.background).toBe(false);
	});

	it("maps serve restart to restart mode", () => {
		const resolved = resolveStopRestartInvocation("restart", {
			host: "127.0.0.1",
			port: "38888",
		});
		expect(resolved.mode).toBe("restart");
		expect(resolved.background).toBe(true);
	});

	it("defaults serve start to background mode", () => {
		const resolved = resolveStartServeInvocation({ host: "127.0.0.1", port: "38888" });
		expect(resolved.mode).toBe("start");
		expect(resolved.background).toBe(true);
	});

	it("supports serve start --foreground", () => {
		const resolved = resolveStartServeInvocation({
			host: "127.0.0.1",
			port: "38888",
			foreground: true,
		});
		expect(resolved.mode).toBe("start");
		expect(resolved.background).toBe(false);
	});

	it("supports serve start through the shared action resolver", () => {
		const resolved = resolveServeInvocation("start", {
			host: "127.0.0.1",
			port: "38888",
			foreground: true,
			config: "/tmp/workspace-config.json",
		});
		expect(resolved.mode).toBe("start");
		expect(resolved.background).toBe(false);
		expect(resolved.configPath).toBe("/tmp/workspace-config.json");
	});

	it("builds background child args from the current runner", () => {
		const args = buildForegroundRunnerArgs(
			"/repo/packages/cli/src/index.ts",
			{
				mode: "start",
				dbPath: "/tmp/test.sqlite",
				configPath: null,
				host: "127.0.0.1",
				port: 38991,
				background: true,
			},
			["--conditions", "source"],
		);
		expect(args).toEqual([
			"--conditions",
			"source",
			"/repo/packages/cli/src/index.ts",
			"serve",
			"start",
			"--foreground",
			"--host",
			"127.0.0.1",
			"--port",
			"38991",
			"--db-path",
			"/tmp/test.sqlite",
		]);
	});

	it("builds maintenance worker args from the current runner", () => {
		const args = buildMaintenanceWorkerArgs(
			"/repo/packages/cli/src/index.ts",
			{
				mode: "start",
				dbPath: "/tmp/test.sqlite",
				configPath: "/tmp/codemem.jsonc",
				host: "127.0.0.1",
				port: 38991,
				background: false,
			},
			["--conditions", "source"],
		);
		expect(args).toEqual([
			"--conditions",
			"source",
			"/repo/packages/cli/src/index.ts",
			"maintenance",
			"worker",
			"--db-path",
			"/tmp/test.sqlite",
			"--config",
			"/tmp/codemem.jsonc",
		]);
	});

	it("surfaces recipient-policy failures after running every maintenance stage", async () => {
		const calls: string[] = [];
		const store = {} as MemoryStore;
		await expect(
			runCoordinatorMaintenance(store, {
				advancePendingProjectShares: vi.fn(async (_store, options) => {
					calls.push(`shares:${options.limit}`);
					return { processed: 1, failed: 0 };
				}),
				reconcileConfiguredCoordinatorEnrollment: vi.fn(async () => {
					calls.push("enrollment");
					return { groupsProcessed: 1, failedGroups: 0 };
				}),
				reconcileRecipientPolicyProjects: vi.fn(async (_store, options) => {
					calls.push(`policies:${options.limit}`);
					return { processed: 2, failed: 1 };
				}),
			}),
		).rejects.toThrow("recipient policy maintenance failed for 1 of 2 projects");

		expect(calls).toEqual(["shares:3", "enrollment", "policies:3"]);
	});

	it("runs enrollment and policy reconciliation before surfacing share maintenance failures", async () => {
		const reconcileConfiguredCoordinatorEnrollment = vi.fn(async () => ({
			groupsProcessed: 0,
			failedGroups: 0,
		}));
		const reconcileRecipientPolicyProjects = vi.fn(async () => ({ processed: 0, failed: 0 }));

		await expect(
			runCoordinatorMaintenance({} as MemoryStore, {
				advancePendingProjectShares: vi.fn(async () => ({ processed: 2, failed: 1 })),
				reconcileConfiguredCoordinatorEnrollment,
				reconcileRecipientPolicyProjects,
			}),
		).rejects.toThrow("share operation maintenance failed for 1 of 2 operations");
		expect(reconcileConfiguredCoordinatorEnrollment).toHaveBeenCalledOnce();
		expect(reconcileRecipientPolicyProjects).toHaveBeenCalledOnce();
	});

	it("runs policy reconciliation before surfacing incomplete enrollment reconciliation", async () => {
		const reconcileRecipientPolicyProjects = vi.fn(async () => ({ processed: 0, failed: 0 }));

		await expect(
			runCoordinatorMaintenance({} as MemoryStore, {
				advancePendingProjectShares: vi.fn(async () => ({ processed: 0, failed: 0 })),
				reconcileConfiguredCoordinatorEnrollment: vi.fn(async () => ({
					groupsProcessed: 1,
					failedGroups: 1,
					issues: 2,
					failures: [
						{
							groupId: "group-a",
							stage: "list_consumed_team_invites" as const,
							code: "http_404",
						},
					],
				})),
				reconcileRecipientPolicyProjects,
			}),
		).rejects.toThrow(
			"coordinator enrollment maintenance failed for 1 group with 2 reconciliation issues [group-a:list_consumed_team_invites:http_404]",
		);
		expect(reconcileRecipientPolicyProjects).toHaveBeenCalledOnce();
	});

	it("limits enrollment failure details but preserves a hidden timeout reason", async () => {
		await expect(
			runCoordinatorMaintenance({} as MemoryStore, {
				advancePendingProjectShares: vi.fn(async () => ({ processed: 0, failed: 0 })),
				reconcileConfiguredCoordinatorEnrollment: vi.fn(async () => ({
					groupsProcessed: 0,
					failedGroups: 4,
					issues: 0,
					failures: ["a", "b", "c", "d"].map((groupId) => ({
						groupId,
						stage: "list_devices" as const,
						code: groupId === "d" ? "request_timeout" : "coordinator_device_list_malformed",
					})),
				})),
				reconcileRecipientPolicyProjects: vi.fn(async () => ({ processed: 0, failed: 0 })),
			}),
		).rejects.toThrow(
			"[a:list_devices:coordinator_device_list_malformed, b:list_devices:coordinator_device_list_malformed, c:list_devices:coordinator_device_list_malformed, +1 more] (coordinator_timeout)",
		);
	});

	it("reports reconciliation issues without claiming a group failure", async () => {
		await expect(
			runCoordinatorMaintenance({} as MemoryStore, {
				advancePendingProjectShares: vi.fn(async () => ({ processed: 0, failed: 0 })),
				reconcileConfiguredCoordinatorEnrollment: vi.fn(async () => ({
					groupsProcessed: 1,
					failedGroups: 0,
					issues: 1,
				})),
				reconcileRecipientPolicyProjects: vi.fn(async () => ({ processed: 0, failed: 0 })),
			}),
		).rejects.toThrow("coordinator enrollment reconciliation found 1 issue");
	});

	it("detects sqlite-vec load errors for viewer startup fallback", () => {
		expect(isSqliteVecLoadFailure(new Error("sqlite-vec loaded but version check failed"))).toBe(
			true,
		);
		expect(isSqliteVecLoadFailure(new Error("no such function: vec_version"))).toBe(true);
		expect(isSqliteVecLoadFailure(new Error("database is locked"))).toBe(false);
	});

	it("formats sqlite-vec diagnostics with runtime context", () => {
		const lines = sqliteVecFailureDiagnostics(new Error("vec0 load failed"), "/tmp/mem.sqlite");
		expect(lines.some((line) => line.startsWith("db=/tmp/mem.sqlite"))).toBe(true);
		expect(lines.some((line) => line.startsWith("node="))).toBe(true);
		expect(lines.some((line) => line.startsWith("exec="))).toBe(true);
		expect(lines.some((line) => line.startsWith("error=vec0 load failed"))).toBe(true);
	});

	it("formats required SQLite binding failures with exact-version repair guidance", () => {
		const lines = requiredNativeRuntimeFailureDiagnostics(new Error("binding missing"), {
			version: "1.2.3-alpha.4",
			nodeVersion: "v24.15.0",
			platform: "linux",
			arch: "arm64",
		});
		expect(lines).toContain("Required SQLite native binding is unavailable.");
		expect(lines).toContain("Runtime: Node v24.15.0 on linux/arm64.");
		expect(lines).toContain("Details: binding missing");
		expect(lines).toContain(
			"Reinstall this exact codemem version: npm install -g codemem@1.2.3-alpha.4",
		);
		expect(lines.some((line) => line.includes("optional sqlite-vec"))).toBe(true);
	});

	it("checks an ordinary start port before probing the native runtime", async () => {
		const calls: string[] = [];
		const result = await preflightServeNativeRuntime(
			resolveStartServeInvocation({ host: "127.0.0.1", port: "38888" }),
			{
				isPortOpen: vi.fn(async () => {
					calls.push("port");
					return true;
				}),
				probe: vi.fn(() => calls.push("probe")),
			},
		);

		expect(result).toEqual({ state: "already_running" });
		expect(calls).toEqual(["port"]);
	});

	it("probes exactly once after an ordinary start finds an available port", async () => {
		const calls: string[] = [];
		const probe = vi.fn(() => {
			calls.push("probe");
		});
		const result = await preflightServeNativeRuntime(
			resolveStartServeInvocation({ host: "127.0.0.1", port: "38888" }),
			{
				isPortOpen: vi.fn(async () => {
					calls.push("port");
					return false;
				}),
				probe,
			},
		);

		expect(result).toEqual({ state: "ready" });
		expect(calls).toEqual(["port", "probe"]);
		expect(probe).toHaveBeenCalledOnce();
	});

	it("fails an ordinary start when the native runtime probe fails", async () => {
		const result = await preflightServeNativeRuntime(
			resolveStartServeInvocation({ host: "127.0.0.1", port: "38888" }),
			{
				isPortOpen: vi.fn(async () => false),
				probe: vi.fn(() => {
					throw new Error("binding missing");
				}),
			},
		);

		expect(result.state).toBe("unavailable");
	});

	it("probes a restart before lifecycle code can stop the existing viewer", async () => {
		const calls: string[] = [];
		const result = await preflightServeNativeRuntime(
			resolveStopRestartInvocation("restart", { host: "127.0.0.1", port: "38888" }),
			{
				isPortOpen: vi.fn(async () => {
					calls.push("port");
					return true;
				}),
				probe: vi.fn(() => {
					calls.push("probe");
					throw new Error("binding missing");
				}),
			},
		);

		expect(result.state).toBe("unavailable");
		expect(calls).toEqual(["probe"]);
	});

	it("does not stop an existing viewer when restart native-runtime preflight fails", async () => {
		const stopExistingViewer = vi.fn(async () => ({ stopped: true, pid: 1234 }));
		await runServeInvocation(
			resolveStopRestartInvocation("restart", {
				dbPath: join(tmpdir(), `codemem-restart-${process.pid}.sqlite`),
				host: "127.0.0.1",
				port: "38888",
			}),
			{
				nativeRuntimeAllowsServeStart: vi.fn(async () => false),
				stopExistingViewer,
			},
		);

		expect(stopExistingViewer).not.toHaveBeenCalled();
	});

	it("extracts viewer_pid from stats payload", () => {
		expect(extractViewerPid({ viewer_pid: 12345 })).toBe(12345);
		expect(extractViewerPid({ pid: 54321 })).toBeNull();
		expect(extractViewerPid({ viewer_pid: -1 })).toBeNull();
		expect(extractViewerPid({ viewer_pid: "12345" })).toBeNull();
		expect(extractViewerPid({})).toBeNull();
	});

	it("uses degraded health for liveness without treating health pid as a stop candidate", async () => {
		const timeoutSpy = vi
			.spyOn(AbortSignal, "timeout")
			.mockReturnValue(new AbortController().signal);
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
			new Response(
				JSON.stringify({
					service: "codemem-viewer",
					pid: 54321,
					ready: false,
					database: { reachable: false },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		await expect(
			respondsLikeCodememViewer({ pid: 12345, host: "127.0.0.1", port: 38_888 }, fetchMock),
		).resolves.toBe(true);
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(fetchMock.mock.calls[0]?.[0]).toBe("http://127.0.0.1:38888/api/health");
		expect(timeoutSpy).toHaveBeenCalledWith(1000);
		expect(extractViewerPid({ pid: 54321 })).toBeNull();
	});

	it("accepts an old viewer through the 404 stats fallback", async () => {
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ viewer_pid: 12345 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);

		await expect(
			respondsLikeCodememViewer({ pid: 12345, host: "127.0.0.1", port: 38_888 }, fetchMock),
		).resolves.toBe(true);
		expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
			"http://127.0.0.1:38888/api/health",
			"http://127.0.0.1:38888/api/stats",
		]);
	});

	it("selects pid candidate from stats and listener with mismatch protection", () => {
		expect(pickViewerPidCandidate(123, 123)).toBe(123);
		expect(pickViewerPidCandidate(null, 456)).toBe(456);
		expect(pickViewerPidCandidate(123, null)).toBe(123);
		expect(pickViewerPidCandidate(111, 222)).toBeNull();
	});

	it("recognizes local hosts for safe process control", () => {
		expect(isLocalHost("127.0.0.1")).toBe(true);
		expect(isLocalHost("localhost")).toBe(true);
		expect(isLocalHost("::1")).toBe(true);
		expect(isLocalHost("0.0.0.0")).toBe(true);
		expect(isLocalHost("example.com")).toBe(false);
	});

	it("prepares a fresh viewer database before startup", () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-serve-"));
		const dbPath = join(dir, "viewer.sqlite");
		try {
			const prepared = prepareViewerDatabase(dbPath);
			expect(prepared).toBe(dbPath);

			process.env.CODEMEM_EMBEDDING_DISABLED = "1";
			const db = new MemoryStore(dbPath);
			try {
				expect(db.dbPath).toBe(dbPath);
			} finally {
				db.close();
				delete process.env.CODEMEM_EMBEDDING_DISABLED;
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("distinguishes loopback-only viewer binds from network-exposed binds", () => {
		expect(isLoopbackOnlyHost("127.0.0.1")).toBe(true);
		expect(isLoopbackOnlyHost("127.0.0.2")).toBe(true);
		expect(isLoopbackOnlyHost("127.1")).toBe(true);
		expect(isLoopbackOnlyHost("localhost")).toBe(true);
		expect(isLoopbackOnlyHost("::1")).toBe(true);
		expect(isLoopbackOnlyHost("0:0:0:0:0:0:0:1")).toBe(true);
		expect(isLoopbackOnlyHost("0.0.0.0")).toBe(false);
		expect(isLoopbackOnlyHost("::")).toBe(false);
		expect(isLoopbackOnlyHost("example.com")).toBe(false);
	});

	it("matches likely codemem viewer command lines", () => {
		expect(
			isLikelyViewerCommand(
				"node /Users/adam/.local/share/mise/installs/node/24.14.0/bin/codemem serve start --foreground --host 127.0.0.1 --port 38888",
			),
		).toBe(true);
		expect(
			isLikelyViewerCommand("node /repo/packages/cli/dist/index.js serve start --foreground"),
		).toBe(true);
		expect(isLikelyViewerCommand("node /repo/packages/cli/src/index.ts serve start")).toBe(true);
		expect(isLikelyViewerCommand("node /usr/bin/python -m http.server 38888")).toBe(false);
	});

	it("matches likely codemem maintenance worker command lines", () => {
		expect(
			isLikelyMaintenanceWorkerCommand(
				"node /repo/packages/cli/src/index.ts maintenance worker --db-path /tmp/test.sqlite",
			),
		).toBe(true);
		expect(
			isLikelyMaintenanceWorkerCommand(
				"node /repo/packages/cli/dist/index.js maintenance worker --db-path /tmp/test.sqlite",
			),
		).toBe(true);
		expect(isLikelyMaintenanceWorkerCommand("node /tmp/other.js maintenance worker")).toBe(false);
	});

	it("requires exact maintenance worker db-path command ownership", () => {
		expect(
			commandHasExactDbPath(
				"node /repo/packages/cli/src/index.ts maintenance worker --db-path /tmp/mem.sqlite",
				"/tmp/mem.sqlite",
			),
		).toBe(true);
		expect(
			commandHasExactDbPath(
				"node /repo/packages/cli/src/index.ts maintenance worker --db-path=/tmp/mem.sqlite",
				"/tmp/mem.sqlite",
			),
		).toBe(true);
		expect(
			commandHasExactDbPath(
				"node /repo/packages/cli/src/index.ts maintenance worker --db-path /tmp/mem.sqlite.bak",
				"/tmp/mem.sqlite",
			),
		).toBe(false);
	});

	it("cleans stale maintenance worker pidfiles", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-worker-pid-"));
		const dbPath = join(dir, "viewer.sqlite");
		const pidPath = maintenanceWorkerPidFilePath(dbPath);
		writeFileSync(pidPath, JSON.stringify({ pid: 999_999_999 }), "utf-8");
		try {
			await expect(terminateTrustedMaintenanceWorker(dbPath)).resolves.toBe(true);
			expect(existsSync(pidPath)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not stop a maintenance worker pidfile for another database", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-worker-pid-"));
		const dbPath = join(dir, "viewer.sqlite");
		const pidPath = maintenanceWorkerPidFilePath(dbPath);
		writeFileSync(
			pidPath,
			JSON.stringify({ pid: 999_999_999, dbPath: join(dir, "other.sqlite") }),
			"utf-8",
		);
		try {
			await expect(terminateTrustedMaintenanceWorker(dbPath)).resolves.toBe(false);
			expect(existsSync(pidPath)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refuses running legacy maintenance worker pidfiles without database ownership", async () => {
		const dir = mkdtempSync(join(tmpdir(), "codemem-worker-pid-"));
		const dbPath = join(dir, "viewer.sqlite");
		const pidPath = maintenanceWorkerPidFilePath(dbPath);
		writeFileSync(pidPath, JSON.stringify({ pid: 12345 }), "utf-8");
		const signals: string[] = [];
		const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			expect(pid).toBe(12345);
			if (signal === 0) return true;
			signals.push(String(signal));
			return true;
		});
		try {
			await expect(terminateTrustedMaintenanceWorker(dbPath)).resolves.toBe(false);
			expect(signals).toEqual([]);
			expect(existsSync(pidPath)).toBe(true);
			expect(killSpy).toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("signalling only the verified Viewer process", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A process that ignores SIGTERM and ends on SIGKILL; records the signals it got. */
	function stallingProcess() {
		const signals: string[] = [];
		let running = true;
		vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			expect(pid).toBe(12345);
			if (signal === 0) {
				if (!running) throw new Error("not running");
				return true;
			}
			signals.push(String(signal));
			if (signal === "SIGKILL") running = false;
			return true;
		});
		return signals;
	}

	type Identity = { started: string; command: string };
	const verified: Identity = {
		started: "Fri Nov 27 10:00:00 2026",
		command: "node /repo/bin/codemem serve start --foreground",
	};
	const replacement: Identity = { started: "Fri Nov 27 10:00:31 2026", command: "/usr/bin/vim" };

	/**
	 * Stops pid 12345 as verified as `verified`. `reads` are what the pid names at each read
	 * and `proofs` what its proof answers at each recheck, in order: before SIGTERM, then
	 * before SIGKILL. The last entry repeats.
	 */
	async function stop(reads: Array<Identity | null>, proofs: boolean[] = [true]) {
		const signals = stallingProcess();
		const order: string[] = [];
		let read = 0;
		let proof = 0;
		const result = await terminateVerifiedViewer(
			{
				pid: 12345,
				identity: verified,
				recheck: () => {
					order.push("proof");
					return proofs[Math.min(proof++, proofs.length - 1)] ?? true;
				},
			},
			{
				gracefulMs: 1,
				forceMs: 50,
				readIdentity: () => {
					order.push("identity");
					return reads[Math.min(read++, reads.length - 1)] ?? null;
				},
			},
		);
		return { signals, order, result };
	}

	it("sends SIGTERM, then SIGKILL, while the pid names the verified process", async () => {
		const { signals, order, result } = await stop([verified]);

		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(result).toEqual({ signalled: true, stopped: true });
		// The proof runs first and the identity read last, before each signal.
		expect(order).toEqual(["proof", "identity", "proof", "identity"]);
	});

	it.each([
		["names another process", [replacement]],
		["cannot be identified", [null]],
	] as const)("sends nothing when, before SIGTERM, the pid %s", async (_label, reads) => {
		const { signals, result } = await stop([...reads]);

		expect(signals).toEqual([]);
		expect(result).toEqual({ signalled: false, stopped: false });
	});

	it("sends nothing when the proof fails before SIGTERM", async () => {
		const { signals, result } = await stop([verified], [false]);

		expect(signals).toEqual([]);
		expect(result).toEqual({ signalled: false, stopped: false });
	});

	it.each([
		["names another process, so the verified one exited", [verified, replacement], true],
		["cannot be identified", [verified, null], false],
	] as const)(
		"does not SIGKILL when, after the wait, the pid %s",
		async (_label, reads, stopped) => {
			const { signals, result } = await stop([...reads]);

			expect(signals).toEqual(["SIGTERM"]);
			expect(result).toEqual({ signalled: true, stopped });
		},
	);

	it("does not SIGKILL when the proof fails after the wait", async () => {
		const { signals, result } = await stop([verified], [true, false]);

		expect(signals).toEqual(["SIGTERM"]);
		expect(result).toEqual({ signalled: true, stopped: false });
	});
});

describe("service process recognition", () => {
	it.each([
		["node /repo/bin/codemem service start --foreground", true],
		["node /repo/packages/cli/dist/index.js service start --foreground", true],
		["node /repo/packages/cli/src/index.ts serve start --foreground", true],
		["node /repo/unrelated.js service start --foreground", false],
		["node /usr/bin/python -m http.server 38888", false],
	])("recognizes service processes without matching unrelated commands: %s", (line, expected) => {
		// Arrange: process listings may use either supported lifecycle spelling.
		const commandLine = line;

		// Act: classify the process before allowing lifecycle management.
		const result = isLikelyViewerCommand(commandLine);

		// Assert: unrelated processes must never be selected for termination.
		expect(result).toBe(expected);
	});
});

describe("serve startup records coordinator settings", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("records a coordinator set only in the environment before any listener opens, with sync off", async () => {
		// Arrange: a real store, sync disabled so no refresh runs, and the coordinator only in env.
		const dir = mkdtempSync(join(tmpdir(), "codemem-serve-history-"));
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, "{}");
		const store = new MemoryStore(join(dir, "mem.sqlite"));
		try {
			vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://coord.example.test");
			vi.stubEnv("CODEMEM_SYNC_ENABLED", "0");
			vi.spyOn(core, "acquireViewerWriterLock").mockReturnValue({ path: "", release() {} });
			vi.spyOn(core, "ObserverClient").mockImplementation(class {} as never);
			vi.spyOn(core, "RawEventSweeper").mockImplementation(
				class {
					start = vi.fn();
				} as never,
			);
			vi.spyOn(server, "getStore").mockReturnValue(store);
			vi.spyOn(server, "createViewerRawEventInbox").mockReturnValue({
				inbox: { start: vi.fn() },
			} as never);
			vi.spyOn(server, "createAccountContextReader").mockReturnValue(vi.fn());
			vi.spyOn(server, "createAccountLinkRegistry").mockReturnValue({} as never);
			vi.spyOn(server, "createAccountRebindRunner").mockReturnValue(vi.fn());
			vi.spyOn(server, "resumeAccountRebind").mockResolvedValue(null);
			vi.spyOn(server, "createAccountOwnerRecoveryService").mockReturnValue(undefined as never);
			vi.spyOn(server, "createViewerRelayReachability").mockReturnValue(null);
			// The app is built before any listener opens, so stopping here proves the order.
			const stop = new Error("app options captured");
			let sourcesAtAppBuild: unknown[] = [];
			vi.spyOn(server, "createApp").mockImplementation(() => {
				sourcesAtAppBuild = store.db
					.prepare("SELECT source FROM coordinator_history WHERE subject_kind = 'store'")
					.pluck()
					.all();
				throw stop;
			});

			// Act
			await expect(
				startForegroundViewer(
					resolveLegacyServeInvocation({
						dbPath: store.dbPath,
						config: configPath,
						host: "127.0.0.1",
						port: "38889",
					}),
				),
			).rejects.toBe(stop);

			// Assert
			expect(sourcesAtAppBuild).toEqual(["config"]);
		} finally {
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Viewer recall startup", () => {
	afterEach(() => vi.restoreAllMocks());

	it("does not prepare without separate permission or for an external listener", () => {
		const create = vi.spyOn(core, "createLocalRecallHost");
		const store = new MemoryStore(":memory:");
		const lifetime = new AbortController();
		const suppression = new AbortController();
		const owner = { suppression: suppression.signal, ready: vi.fn() };
		try {
			const ordinary = createViewerRecall(store, "127.0.0.1", lifetime.signal);
			ordinary?.bound("127.0.0.1");
			expect(ordinary?.options.supervisedRecall?.()).toBeUndefined();
			expect(createViewerRecall(store, "0.0.0.0", lifetime.signal)).toBeUndefined();
			expect(createViewerRecall(store, "0.0.0.0", lifetime.signal, owner)).toBeUndefined();
			suppression.abort();
			expect(createViewerRecall(store, "127.0.0.1", lifetime.signal, owner)).toBeUndefined();
			expect(create).not.toHaveBeenCalled();
		} finally {
			lifetime.abort();
			store.close();
		}
	});

	it("starts a fresh host on late opt-in and retires it on withdrawal and shutdown", async () => {
		using directory = fs.mkdtempDisposableSync(join(tmpdir(), "codemem-recall-"));
		const config = join(directory.path, "config.json");
		writeFileSync(config, "{}");
		vi.stubEnv("CODEMEM_CONFIG", config);
		const store = new MemoryStore(":memory:");
		const lifetime = new AbortController();
		const create = vi.spyOn(core, "createGrantedRecallHost");
		const recall = createSavedViewerRecall(store, "127.0.0.1", lifetime.signal);
		if (!recall) throw new Error("Missing Viewer");
		try {
			recall.bound("0.0.0.0");
			await recall.options.refreshRecall(store);
			expect(create).not.toHaveBeenCalled();
			recall.bound("127.0.0.1");
			expect(create).toHaveBeenCalledExactlyOnceWith(
				store,
				process.cwd(),
				lifetime.signal,
				recall.options.turnHost.released,
			);
			expect(create.mock.results.at(-1)?.value).toBeUndefined();
			vi.stubEnv("CODEMEM_OBSERVER_RUNTIME", "claude_sidecar");
			vi.stubEnv("CODEMEM_CLAUDE_COMMAND", "claude");
			const read = () =>
				core.reviewLearning(store, { operation: { kind: "preferences" } }) as {
					adaptive: {
						binding: string;
						subscription: { consent: string };
						corrections: { binding: string };
					};
				};
			const initial = read().adaptive;
			core.reviewLearning(store, {
				operation: {
					kind: "setAdaptive",
					binding: initial.binding,
					enabled: true,
					consent: initial.subscription.consent,
				},
			});
			const toggle = async ({ enabled }: { enabled: boolean }) => {
				const binding = read().adaptive.corrections.binding;
				expect(
					core.reviewLearning(store, { operation: { kind: "setCorrections", binding, enabled } }),
				).not.toBeNull();
				await recall.options.refreshRecall(store);
			};
			await toggle({ enabled: true });
			const first = create.mock.results.at(-1)?.value;
			expect(first?.signal.aborted).toBe(false);
			await toggle({ enabled: false });
			expect(first?.signal.aborted).toBe(true);
			await toggle({ enabled: true });
			const second = create.mock.results.at(-1)?.value;
			expect(second?.signal.aborted).toBe(false);
			expect(second).not.toBe(first);
			lifetime.abort();
			expect(second?.signal.aborted).toBe(true);
		} finally {
			lifetime.abort();
			vi.unstubAllEnvs();
			store.close();
		}
	});
});

describe("Saved Viewer permission at startup", () => {
	afterEach(() => vi.restoreAllMocks());

	it("releases only through the current owner's prepared host", async () => {
		const store = new MemoryStore(":memory:");
		const other = new MemoryStore(":memory:");
		const lifetime = new AbortController();
		const grant = new AbortController();
		const release = vi.fn(() => "correction");
		const start = vi.fn(async () => release);
		const changed = vi.spyOn(store, "onIdentityChanged");
		vi.spyOn(core, "createGrantedRecallHost").mockReturnValue({
			start,
			snapshot: vi.fn(),
			signal: grant.signal,
			retire: () => grant.abort(),
		});
		try {
			const recall = createSavedViewerRecall(store, "127.0.0.1", lifetime.signal);
			if (!recall) throw new Error("Missing Viewer");
			const handoff = (owner: MemoryStore) =>
				recall.options.releaseRecall(owner, "chat", "attempt", "digest");
			const refreshTraining = vi.spyOn(recall.options.turnHost, "refresh");
			expect(handoff(store)).toBeUndefined();
			recall.bound("127.0.0.1");
			await new Promise((resolve) => setImmediate(resolve));
			expect(handoff(other)).toBeUndefined();
			expect(handoff(store)).toBe("correction");
			changed.mock.calls[0]?.[0]();
			expect(refreshTraining).toHaveBeenCalledTimes(2);
			expect(handoff(store)).toBeUndefined();
			expect(release).toHaveBeenCalledExactlyOnceWith("chat", "attempt", "digest");
		} finally {
			lifetime.abort();
			other.close();
			store.close();
		}
	});

	it.each(["identity", "failure", "shutdown"])(
		"keeps ordinary recall after %s during startup",
		async (mode) => {
			const store = new MemoryStore(":memory:");
			const lifetime = new AbortController();
			const grant = new AbortController();
			const pending = Promise.withResolvers<() => undefined>();
			const start = vi.fn(() => pending.promise);
			const changed = vi.spyOn(store, "onIdentityChanged");
			vi.spyOn(core, "createGrantedRecallHost").mockReturnValue({
				start,
				snapshot: vi.fn(),
				signal: AbortSignal.any([lifetime.signal, grant.signal]),
				retire: () => grant.abort(),
			});
			try {
				const recall = createViewerRecall(store, "127.0.0.1", lifetime.signal);
				if (!recall) throw new Error("Missing Viewer");
				recall.bound("127.0.0.1");
				expect(start).toHaveBeenCalledOnce();
				const listener = changed.mock.calls[0]?.[0];
				if (!listener) throw new Error("Missing identity listener");
				if (mode === "identity") listener();
				if (mode === "shutdown") lifetime.abort();
				if (mode === "failure") pending.reject(new Error("Unavailable checkout"));
				else pending.resolve(() => undefined);
				await new Promise((resolve) => setImmediate(resolve));
				expect(grant.signal.aborted).toBe(true);
				expect(recall.options.supervisedRecall?.()).toBeUndefined();
			} finally {
				lifetime.abort();
				store.close();
			}
		},
	);
});

describe("Explicit Viewer recall owner", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each(["shutdown", "revoked", "failed", "ready"])(
		"checks the bound address and host lifetime: %s",
		async (mode) => {
			const store = new MemoryStore(":memory:");
			const lifetime = new AbortController();
			const suppression = new AbortController();
			const pending = Promise.withResolvers<() => undefined>();
			const start = vi.fn(() => pending.promise);
			const create = vi
				.spyOn(core, "createLocalRecallHost")
				.mockReturnValue({ start, refresh: vi.fn(), snapshot: vi.fn() });
			const ready = vi.fn(async () => {
				if (mode === "failed") throw new Error("host unavailable");
			});
			try {
				const recall = createViewerRecall(store, "127.0.0.1", lifetime.signal, {
					suppression: suppression.signal,
					ready,
				});
				if (!recall) throw new Error("Missing recall");
				expect(create).toHaveBeenCalledWith(
					store,
					process.cwd(),
					expect.objectContaining({ suppression: suppression.signal }),
				);
				recall.bound("0.0.0.0");
				expect(start).not.toHaveBeenCalled();
				recall.bound("127.0.0.1");
				expect(start).toHaveBeenCalledOnce();
				if (mode === "shutdown") lifetime.abort();
				if (mode === "revoked") suppression.abort();
				pending.resolve(() => undefined);
				await new Promise((resolve) => setImmediate(resolve));
				expect(ready).toHaveBeenCalledTimes(mode === "ready" || mode === "failed" ? 1 : 0);
				if (mode === "ready") {
					expect(ready).toHaveBeenCalledWith(
						expect.any(Function),
						create.mock.calls[0]?.[2].signal,
					);
				}
				expect(create.mock.calls[0]?.[2].signal.aborted).toBe(mode !== "ready");
			} finally {
				lifetime.abort();
				store.close();
			}
		},
	);
});

describe("serve relay wiring", () => {
	const context = { db: {} as never, dbPath: "mem.sqlite", keysDir: "keys" };
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each(["available", "unavailable"] as const)(
		"passes the same resolver to the viewer when relay is %s",
		async (availability) => {
			// Arrange: stop at app construction before any listener or daemon starts.
			const reachability = { forPeer: vi.fn(), clients: vi.fn(() => []) };
			const relay = {
				reachability,
				refresh: vi.fn(async () => {}),
				close: vi.fn(async () => {}),
				status: vi.fn(() => new Map()),
			};
			const store = {
				enablePackWorker: vi.fn(),
				dbPath: "/fixture/manual-sync.sqlite",
				hasCurrentIdentity: () => false,
				onIdentityChanged: vi.fn(() => vi.fn()),
			};
			vi.stubEnv("CODEMEM_DB", store.dbPath);
			vi.spyOn(fs, "existsSync").mockReturnValue(false);
			vi.spyOn(core, "initDatabase").mockReturnValue({ path: store.dbPath } as never);
			vi.spyOn(core, "acquireViewerWriterLock").mockReturnValue({ path: "", release() {} });
			vi.spyOn(core, "readCodememConfigFile").mockReturnValue({ sync_enabled: true });
			vi.spyOn(core, "readCoordinatorSyncConfig").mockReturnValue({ syncEnabled: true } as never);
			// The fixture store has no database for the startup pause release.
			vi.spyOn(core, "releaseSpaceMovePauses").mockReturnValue(undefined);
			// Nor a device for an exchange to answer as.
			vi.spyOn(core, "createDeviceExchangeServer").mockReturnValue(undefined);
			vi.spyOn(core, "ObserverClient").mockImplementation(class {} as never);
			vi.spyOn(core, "RawEventSweeper").mockImplementation(
				class {
					start = vi.fn();
				} as never,
			);
			vi.spyOn(server, "getStore").mockReturnValue(store as never);
			vi.spyOn(server, "createViewerRawEventInbox").mockReturnValue({
				inbox: { start: vi.fn() },
			} as never);
			vi.spyOn(server, "createAccountContextReader").mockReturnValue(vi.fn());
			vi.spyOn(server, "createAccountLinkRegistry").mockReturnValue({} as never);
			vi.spyOn(server, "createAccountRebindRunner").mockReturnValue(vi.fn());
			vi.spyOn(server, "resumeAccountRebind").mockResolvedValue(null);
			vi.spyOn(server, "createAccountOwnerRecoveryService").mockReturnValue(undefined as never);
			const createRelay = vi
				.spyOn(server, "createViewerRelayReachability")
				.mockReturnValue(availability === "available" ? relay : null);
			const stop = new Error("app options captured");
			const createApp = vi.spyOn(server, "createApp").mockImplementation(() => {
				throw stop;
			});

			await expect(
				startForegroundViewer(
					resolveLegacyServeInvocation({ dbPath: store.dbPath, host: "127.0.0.1", port: "38888" }),
				),
			).rejects.toBe(stop);

			// Assert: production startup shares the resolver, including direct-only startup.
			if (process.geteuid) expect(createApp.mock.calls[0]?.[0]?.registrations).toBeDefined();
			expect(createRelay).toHaveBeenCalledOnce();
			expect(createApp).toHaveBeenCalledOnce();
			expect(createApp.mock.calls[0]?.[0]?.syncReachability).toBe(
				availability === "available" ? reachability : undefined,
			);
		},
	);

	it("passes the coordinator callback through unchanged without relay", () => {
		const callback = vi.fn();
		expect(serveRelayDaemonOptions(null, callback)).toEqual({
			onAfterCoordinatorRefresh: callback,
		});
	});

	it("adds the relay resolver and refreshes relay after every coordinator refresh", async () => {
		const reachability = { forPeer: vi.fn(), clients: vi.fn(() => []) };
		const relay = { reachability, refresh: vi.fn(async () => {}), close: vi.fn(async () => {}) };
		const callback = vi.fn().mockRejectedValueOnce(new Error("maintenance failed"));
		const options = serveRelayDaemonOptions(relay, callback);

		await expect(options.onAfterCoordinatorRefresh(context)).rejects.toThrow("maintenance failed");
		await options.onAfterCoordinatorRefresh(context);

		expect(options.reachability).toBe(reachability);
		expect(callback).toHaveBeenCalledWith(context);
		expect(relay.refresh).toHaveBeenCalledTimes(2);
		expect(relay.close).not.toHaveBeenCalled();
	});
});

describe("converting older device assignments during coordinator maintenance", () => {
	it("runs after enrollment reconciliation and before recipient reconciliation", async () => {
		const calls: string[] = [];
		const stage = <T>(name: string, result: T) =>
			vi.fn(async () => {
				calls.push(name);
				return result;
			});

		const result = await runServeCoordinatorMaintenance({} as MemoryStore, {
			advancePendingProjectShares: stage("shares", { processed: 0, failed: 0 }),
			reconcileConfiguredCoordinatorEnrollment: stage("enrollment", {
				groupsProcessed: 1,
				failedGroups: 0,
			}),
			convertLegacyPairingAssignments: stage("assignments", {
				status: "converted",
				waitingReason: null,
			}),
			reconcileRecipientPolicyProjects: stage("policies", { processed: 0, failed: 0 }),
		});

		// A binding the coordinator supplies has to exist first, and policies read bindings.
		expect(calls).toEqual(["shares", "enrollment", "assignments", "policies"]);
		expect(result.legacyPairingAssignments).toEqual({ status: "converted", waitingReason: null });
	});
});
