import { assert, assertStatus } from "./assert.js";
import type { ScenarioContext } from "./scenario-context.js";

const SENDERS = ["peer-a", "peer-b", "peer-c", "peer-d"] as const;
const PORTS = [7337, 38888] as const;
type Sender = (typeof SENDERS)[number];
type QuiescenceContext = {
	compose: Pick<ScenarioContext["compose"], "serviceProcessState" | "stop" | "exec">;
	recordNote: ScenarioContext["recordNote"];
};

type RunningPeer = {
	service: Sender;
	deviceId: string;
	containerId: string;
	startedAt: string;
	address: string;
};
type StoppedPeer = RunningPeer & { finishedAt: string };

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Invalid fixture container state");
	return value as Record<string, unknown>;
}

function inspectPeer(ctx: QuiescenceContext, service: Sender, artifact: string) {
	const raw = object(ctx.compose.serviceProcessState(service, `${artifact}-${service}`));
	assert(
		typeof raw.id === "string" && /^[a-f0-9]{64}$/u.test(raw.id),
		`${service} container ID invalid`,
	);
	return { id: raw.id, state: object(raw.state), networks: object(raw.networks) };
}

function runningPeer(
	ctx: QuiescenceContext,
	service: Sender,
	deviceId: string,
	artifact: string,
): RunningPeer {
	const { id, state, networks } = inspectPeer(ctx, service, artifact);
	assert(
		state.Status === "running" && typeof state.Pid === "number" && state.Pid > 0,
		`${service} is not running`,
	);
	assert(
		state.Paused === false && state.Restarting === false,
		`${service} is paused or restarting`,
	);
	const addresses = Object.values(networks).map((entry) => object(entry).IPAddress);
	const [address, extra] = addresses;
	assert(
		!extra && typeof address === "string" && /^(?:\d{1,3}\.){3}\d{1,3}$/u.test(address),
		`${service} must have one fixture IPv4 address`,
	);
	const { StartedAt: startedAt } = state;
	assert(
		typeof startedAt === "string" && Date.parse(startedAt) > 0,
		`${service} start time invalid`,
	);
	return { service, deviceId, containerId: id, startedAt, address };
}

function stoppedPeer(ctx: QuiescenceContext, old: RunningPeer, artifact: string): StoppedPeer {
	const { id, state } = inspectPeer(ctx, old.service, artifact);
	assert(
		id === old.containerId && state.StartedAt === old.startedAt,
		`${old.service} changed container generation`,
	);
	assert(
		state.Status === "exited" &&
			state.Pid === 0 &&
			state.Running === false &&
			state.Paused === false &&
			state.Restarting === false,
		`${old.service} did not finish`,
	);
	const { FinishedAt: finishedAt } = state;
	assert(
		typeof finishedAt === "string" && Date.parse(finishedAt) >= Date.parse(old.startedAt),
		`${old.service} has no valid finish time`,
	);
	return { ...old, finishedAt };
}

// Probe exact old addresses from inside the fixture network, without DNS fallback
// or contacting any external host. A timed-out open probe is a failed precheck.
const probe = `
import { createConnection } from "node:net";
const targets = JSON.parse(process.argv[1]);
const reachable = (host, port) => new Promise((resolve, reject) => {
	const socket = createConnection({ host, port });
	const finish = (value) => { socket.destroy(); resolve(value); };
	socket.setTimeout(1000);
	socket.once("connect", () => finish(true));
	socket.once("timeout", () => finish(false));
	socket.once("error", (err) => {
		if (["ECONNREFUSED", "EHOSTUNREACH", "ETIMEDOUT"].includes(err.code)) finish(false);
		else reject(err);
	});
});
console.log(JSON.stringify(await Promise.all(targets.map(([host, port]) => reachable(host, port)))));
`;

function verifyListeners(
	ctx: QuiescenceContext,
	peers: readonly RunningPeer[],
	{ expectedOpen }: { expectedOpen: boolean },
	artifact: string,
) {
	const targets = peers.flatMap(({ address }) => PORTS.map((port) => [address, port]));
	const result = ctx.compose.exec(
		"coordinator",
		["node", "--input-type=module", "-e", probe, JSON.stringify(targets)],
		artifact,
		15_000,
	);
	assertStatus(result.status, 0, "Fixture listener probe failed");
	const replies: unknown = JSON.parse(result.stdout);
	assert(
		Array.isArray(replies) &&
			replies.length === targets.length &&
			replies.every((value) => value === expectedOpen),
		`Expected every old fixture listener to be ${expectedOpen ? "available" : "unavailable"}`,
	);
}

/**
 * Fixture-only observation, not a production sender drain. Every sender owns
 * its own container and network namespace. No replacement starts here.
 */
export function quiesceProjectMoveFixture(
	ctx: QuiescenceContext,
	devices: Record<Sender, { device_id: string }>,
	artifact: string,
) {
	const ids = SENDERS.map((service) => devices[service].device_id);
	assert(
		ids.every(Boolean) && new Set(ids).size === SENDERS.length,
		"Fixture device identities overlap",
	);
	const old = SENDERS.map((service) =>
		runningPeer(ctx, service, devices[service].device_id, `${artifact}-before`),
	);
	assert(
		new Set(old.map(({ containerId }) => containerId)).size === SENDERS.length &&
			new Set(old.map(({ address }) => address)).size === SENDERS.length,
		"Fixture sender namespaces overlap",
	);
	verifyListeners(ctx, old, { expectedOpen: true }, `${artifact}-listeners-before`);
	for (const { service } of old)
		assertStatus(
			ctx.compose.stop(service, `${artifact}-${service}-stop`).status,
			0,
			`${service} stop failed`,
		);
	verifyListeners(ctx, old, { expectedOpen: false }, `${artifact}-listeners-after`);
	const stopped = old.map((peer) => stoppedPeer(ctx, peer, `${artifact}-after`));
	ctx.recordNote(`${artifact}-quiescence.json`, JSON.stringify(stopped, null, 2));
	return stopped;
}

/** Restart only the idle fixture containers. No sender may already be listening. */
export function verifyIdleCandidateFixture(
	ctx: QuiescenceContext,
	stopped: readonly StoppedPeer[],
	artifact: string,
) {
	const running = stopped.map((old) => {
		const peer = runningPeer(ctx, old.service, old.deviceId, artifact);
		assert(
			peer.containerId === old.containerId &&
				Date.parse(peer.startedAt) >= Date.parse(old.finishedAt),
			`${old.service} candidate did not start after the verified stop`,
		);
		return peer;
	});
	verifyListeners(ctx, running, { expectedOpen: false }, `${artifact}-listeners`);
}
