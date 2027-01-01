import { assert, assertStatus } from "./assert.js";
import { parseJson } from "./coordinator.js";
import type { ScenarioContext } from "./scenario-context.js";

/** Asks the test port of the coordinator, e2e/scripts/made-up-google.ts. */
function next(ctx: ScenarioContext, query: Record<string, string>, artifact: string): string[] {
	const url = `http://127.0.0.1:7349/next?${new URLSearchParams(query)}`;
	const script = "console.log(await (await fetch(process.argv.at(-1))).text())";
	const result = ctx.compose.exec("coordinator", ["node", "--input-type=module", "-e", script, url], artifact, 30_000);
	assertStatus(result.status, 0, `the coordinator's test port failed: ${result.stderr}`);
	return parseJson<{ open: string[] }>(result.stdout, artifact).open;
}

/** The coordinator carries out the next POST whose path ends like this, and its answer gets lost. */
export function loseNextAnswer(ctx: ScenarioContext, path: string, artifact: string): void {
	next(ctx, { path }, artifact);
}

/** The next POST whose path ends like this takes that long to arrive. */
export function delayNextRequest(ctx: ScenarioContext, path: string, ms: number, artifact: string): void {
	next(ctx, { path, delay: String(ms) }, artifact);
}

/** Every answer that should get lost did, and every late request has arrived. */
export function assertAllHappened(ctx: ScenarioContext, artifact: string): void {
	const open = next(ctx, {}, artifact);
	assert(open.length === 0, `still to lose or to delay: ${open.join(", ")}`);
}
