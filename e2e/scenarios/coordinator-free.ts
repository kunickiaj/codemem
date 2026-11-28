import { assert, assertStatus } from "../lib/assert.js";
import { CLI_PREFIX, parseJson, readPeerIdentity } from "../lib/coordinator.js";
import type { ScenarioContext } from "../lib/scenario-context.js";
import { waitFor } from "../lib/wait.js";

const LANE = ["pnpm", "exec", "tsx", "--conditions", "source", "e2e/scripts/coordinator-free-lane.ts"];
const DB = ["--db-path", "/data/mem.sqlite"];
const PORT = "7337";

interface Titles {
	active: string[];
	forgotten: string[];
	private: string[];
}

interface ExchangeResult {
	ok: boolean;
	opsIn: number;
	opsOut: number;
	error?: string;
	transport_failure: string | null;
}

function lane<T>(ctx: ScenarioContext, service: string, args: string[], artifact: string): T {
	const result = ctx.compose.exec(service, [...LANE, ...args], artifact, 120_000);
	assertStatus(result.status, 0, `${service} ${args[0]} failed`);
	return parseJson<T>(result.stdout, artifact);
}

/** Pairs the two devices with the real `codemem sync pair` commands, each way. */
function pair(ctx: ScenarioContext, from: string, to: string, step: string): void {
	const payload = ctx.compose.exec(
		from,
		[...CLI_PREFIX, "sync", "pair", "--payload-only", ...DB],
		`${step}-payload-${from}`,
	);
	assertStatus(payload.status, 0, `${from} pairing payload failed`);
	const accepted = ctx.compose.exec(
		to,
		[
			...CLI_PREFIX,
			"sync",
			"pair",
			"--accept",
			payload.stdout.trim(),
			"--address",
			`${from}:${PORT}`,
			...DB,
		],
		`${step}-accept-on-${to}`,
	);
	assertStatus(accepted.status, 0, `${to} could not accept ${from}'s pairing payload`);
}

export async function runCoordinatorFreeScenario(ctx: ScenarioContext): Promise<void> {
	ctx.recordNote(
		"scenario.txt",
		"Coordinator-free scenario: two peers with no coordinator configuration pair with `codemem sync pair`, then exchange over direct Noise, which peer-a's own listener turns on. Shared memories cross both ways, private ones never do, and a forget arrives as a tombstone.",
	);

	ctx.compose.down("00-compose-down-pre", true);
	ctx.compose.up(["peer-a", "peer-b"], "01-compose-up");
	for (const [index, service] of ["peer-a", "peer-b"].entries()) {
		const enabled = ctx.compose.exec(
			service,
			[...CLI_PREFIX, "sync", "enable", ...DB, "--host", "0.0.0.0", "--port", PORT],
			`0${2 + index}-enable-${service}`,
		);
		assertStatus(enabled.status, 0, `${service} sync enable failed`);
	}
	const peerA = readPeerIdentity(ctx, "peer-a", "04-peer-a-identity");
	pair(ctx, "peer-a", "peer-b", "05");
	pair(ctx, "peer-b", "peer-a", "06");

	lane(ctx, "peer-a", ["remember", "--title", "a shared"], "07-remember-a-shared");
	lane(ctx, "peer-a", ["remember", "--title", "a private", "--visibility", "private"], "08-remember-a-private");
	lane(ctx, "peer-b", ["remember", "--title", "b shared"], "09-remember-b-shared");

	const listening = ctx.compose.execDetachedLogged(
		"peer-a",
		[...LANE, "serve", "--port", PORT],
		"10-serve-peer-a",
	);
	assertStatus(listening.status, 0, "peer-a coordinator-free listener failed to start");

	const exchangeArgs = ["exchange", "--peer-device-id", peerA.device_id, "--host", "peer-a", "--port", PORT];
	// The listener takes a moment to start, so the first exchange is retried until it connects.
	let attempt = 0;
	await waitFor(
		async () => {
			attempt += 1;
			const first = lane<ExchangeResult>(ctx, "peer-b", exchangeArgs, `11-exchange-first-${attempt}`);
			assert(first.ok, `first exchange failed: ${JSON.stringify(first)}`);
			assert(first.opsIn > 0 && first.opsOut > 0, `first exchange moved nothing: ${JSON.stringify(first)}`);
		},
		{ timeoutMs: 90_000, intervalMs: 3_000, description: "first coordinator-free exchange" },
	);

	const onA = lane<Titles>(ctx, "peer-a", ["titles"], "12-titles-peer-a");
	const onB = lane<Titles>(ctx, "peer-b", ["titles"], "13-titles-peer-b");
	assert(onB.active.includes("a shared"), `peer-b did not receive peer-a's shared memory: ${JSON.stringify(onB)}`);
	assert(!onB.active.includes("a private") && !onB.forgotten.includes("a private"), "peer-a's private memory reached peer-b");
	assert(onA.active.includes("b shared"), `peer-a did not receive peer-b's shared memory: ${JSON.stringify(onA)}`);

	lane(ctx, "peer-a", ["forget", "--title", "a shared"], "14-forget-on-peer-a");
	lane(ctx, "peer-b", ["forget", "--title", "b shared"], "15-forget-on-peer-b");
	const second = lane<ExchangeResult>(ctx, "peer-b", exchangeArgs, "16-exchange-second");
	assert(second.ok, `second exchange failed: ${JSON.stringify(second)}`);

	const afterA = lane<Titles>(ctx, "peer-a", ["titles"], "17-titles-peer-a-after");
	const afterB = lane<Titles>(ctx, "peer-b", ["titles"], "18-titles-peer-b-after");
	assert(afterB.forgotten.includes("a shared"), `peer-a's forget did not reach peer-b: ${JSON.stringify(afterB)}`);
	assert(afterA.forgotten.includes("b shared"), `peer-b's forget did not reach peer-a: ${JSON.stringify(afterA)}`);
	assert(afterA.active.includes("a private"), "peer-a lost its own private memory");

	ctx.compose.down("19-compose-down-post", true);
}
