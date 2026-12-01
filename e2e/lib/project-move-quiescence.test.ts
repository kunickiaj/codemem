import { expect, it, vi } from "vitest";
import type { RunCommandResult } from "./compose.js";
import { quiesceProjectMoveFixture } from "./project-move-quiescence.js";

const peers = ["peer-a", "peer-b", "peer-c", "peer-d"];
const devices = {
	"peer-a": { device_id: "device-a" },
	"peer-b": { device_id: "device-b" },
	"peer-c": { device_id: "device-c" },
	"peer-d": { device_id: "device-d" },
};
const startedAt = "2026-11-30T01:00:00Z";
const finishedAt = "2026-11-30T01:01:00Z";
const ok: RunCommandResult = { command: "", status: 0, stdout: "", stderr: "", durationMs: 0 };

function fixture(
	fault?:
		| "listener still open"
		| "process still running"
		| "different container"
		| "not initially open",
) {
	const stopped = new Set<string>();
	const recordNote = vi.fn();
	const events: string[] = [];
	return {
		recordNote,
		events,
		compose: {
			serviceProcessState(service: string) {
				const index = peers.indexOf(service) + 1;
				const exited = stopped.has(service) && fault !== "process still running";
				const replaced = exited && fault === "different container" && index === 4;
				return {
					id: String(replaced ? 5 : index).repeat(64),
					state: {
						Status: exited ? "exited" : "running",
						Pid: exited ? 0 : index,
						Running: !exited,
						Paused: false,
						Restarting: false,
						StartedAt: startedAt,
						FinishedAt: exited ? finishedAt : null,
					},
					networks: { fixture: { IPAddress: `172.30.8.${index}` } },
				};
			},
			stop(service: string) {
				events.push(`stop ${service}`);
				stopped.add(service);
				return ok;
			},
			exec(service: string, args: string[]) {
				expect(service).toBe("coordinator");
				const reachable = stopped.size === 0;
				events.push(reachable ? "probe before" : "probe after");
				expect(JSON.parse(args.at(-1) ?? "")).toEqual(
					peers.flatMap((_, index) => [7337, 38888].map((port) => [`172.30.8.${index + 1}`, port])),
				);
				const replies = Array.from({ length: 8 }, () => reachable);
				if (!reachable && fault === "listener still open") replies[7] = true;
				if (reachable && fault === "not initially open") replies[0] = false;
				return { ...ok, stdout: JSON.stringify(replies) };
			},
		},
	};
}

it("records proof only after stopping all four original processes and probing both old listeners", () => {
	const ctx = fixture();
	const result = quiesceProjectMoveFixture(ctx, devices, "fixture");
	expect(result.map(({ deviceId }) => deviceId)).toEqual(
		Object.values(devices).map(({ device_id }) => device_id),
	);
	expect(ctx.events).toEqual([
		"probe before",
		...peers.map((peer) => `stop ${peer}`),
		"probe after",
	]);
	expect(result.map(({ service, finishedAt }) => [service, finishedAt])).toEqual(
		peers.map((peer) => [peer, finishedAt]),
	);
	expect(ctx.recordNote).toHaveBeenCalledExactlyOnceWith(
		"fixture-quiescence.json",
		JSON.stringify(result, null, 2),
	);
});

it.each([
	"listener still open",
	"process still running",
	"different container",
	"not initially open",
] as const)("does not produce quiescence evidence when %s", (fault) => {
	const ctx = fixture(fault);
	expect(() => quiesceProjectMoveFixture(ctx, devices, "fixture")).toThrow();
	expect(ctx.recordNote).not.toHaveBeenCalled();
});
