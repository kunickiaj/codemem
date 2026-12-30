/**
 * How a model test drives the device harness: it performs one action at a time on real devices and
 * checks the ledger's properties after each. `devices.tear.ts` generates the actions and
 * `sequences.tear.ts` lists them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, expect, host, knownBug, test } from "@anomaly/tear/mbt";
import { DeviceHarness, type HarnessCopy, type Observation } from "./harness.js";
import {
	type Action,
	DEVICES,
	knownBugFor,
	type Ledger,
	type LedgerView,
	labels,
	newLedger,
	noteSeen,
	PROJECTS,
	record,
	SPACES,
	violations,
} from "./ledger.js";

/** One sequence: its devices, their directory, and what they held after the last action. */
export interface App {
	dir: string;
	harness: DeviceHarness;
	seen: Observation;
}

/** How an action ended. A device may refuse a correction, and then nothing happened. */
type Outcome = "done" | "refused" | "never settled";

/** The Viewer's answer when a device can't confirm who would receive the corrected memory. */
const CORRECTION_REFUSED = "edit: memory not found";

async function edit(harness: DeviceHarness, action: Extract<Action, { op: "edit" }>) {
	try {
		await harness.edit(action.device, action.title, action.text);
		return "done";
	} catch (error) {
		if (error instanceof Error && error.message === CORRECTION_REFUSED) return "refused";
		throw error;
	}
}

type Handler<Op extends Action["op"]> = (
	harness: DeviceHarness,
	action: Extract<Action, { op: Op }>,
) => Promise<unknown>;

/** Every action that either happens or throws. */
const DIRECTLY: { [Op in Exclude<Action["op"], "edit" | "settle">]: Handler<Op> } = {
	write: (harness, action) => harness.write(action.device, action),
	forget: (harness, { device, title }) => harness.forget(device, title),
	duplicate: (harness, { device, title, space }) => harness.duplicate(device, title, space),
	removeDuplicate: (harness, { device, title, space }) =>
		harness.removeDuplicate(device, title, space),
	record: (harness, { project, space }) => harness.recordProject(project, space),
	grant: (harness, { space, device }) => harness.grant(space, device),
	revoke: (harness, { space, device }) => harness.revoke(space, device),
	remove: (harness, { device }) => harness.removeDevice(device),
	stop: (harness, { device }) => harness.stopDevice(device),
	start: (harness, { device, resetsSpace }) => harness.startDevice(device, resetsSpace),
	pass: (harness, { device, cut }) => harness.pass(device, cut),
	filter: (harness, { device, peer, project }) => harness.filter(device, peer, project),
	prune: (harness, { device }) => harness.prune(device),
	connect: (harness, { by }) => harness.connect(by),
	coordinator: (harness, { reachable }) => harness.coordinatorReachable(reachable),
};

async function perform(harness: DeviceHarness, action: Action): Promise<Outcome> {
	await harness.advance(60_000);
	if (action.op === "edit") return edit(harness, action);
	if (action.op === "settle") return (await harness.settle()) ? "done" : "never settled";
	const act = DIRECTLY[action.op] as (harness: DeviceHarness, action: Action) => Promise<unknown>;
	await act(harness, action);
	return "done";
}

/** What every device holds after an action, and why its last sync with a peer failed. */
function trace(action: Action, outcome: Outcome, { devices }: Observation): string {
	const lines = Object.entries(devices).map(([device, { memories, extraCopies, attempts }]) => {
		const copies = Object.entries(memories).flatMap(([title, first]) =>
			[first, ...(extraCopies[title] ?? [])].map(
				({ live, text, space }) => `${live ? text : `${title}, forgotten`} (${space})`,
			),
		);
		const failures = Object.entries(attempts)
			.filter(([, { error }]) => error)
			.map(([peer, { error }]) => `\n    ${peer}: ${error}`);
		return `\n  ${device}: ${copies.join("; ") || "nothing"}${failures.join("")}`;
	});
	return `${JSON.stringify(action)} ${outcome}${lines.join("")}`;
}

const START = { devices: DEVICES, spaces: SPACES, projects: PROJECTS };
const temporaryDirectory = () => mkdtempSync(join(tmpdir(), "codemem-devices-"));
let prepared: Promise<HarnessCopy> | null = null;

/** Sets the team up once per process. Every sequence starts from a copy of it. */
function preparedTeam(): Promise<HarnessCopy> {
	prepared ??= (async () => {
		const dir = temporaryDirectory();
		process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
		return (await DeviceHarness.open({ dir, ...START })).keep();
	})();
	return prepared;
}

const team = host<App, Action, Outcome, Observation>({
	async open() {
		const copy = await preparedTeam();
		const dir = temporaryDirectory();
		const harness = await DeviceHarness.open({ dir, ...START }, copy);
		return { dir, harness, seen: await harness.observe() };
	},
	async act(app, action) {
		const outcome = await perform(app.harness, action);
		app.seen = await app.harness.observe();
		if (process.env.HARNESS_TRACE) console.error(trace(action, outcome, app.seen));
		return outcome;
	},
	observe: ({ seen }) => seen,
	async close({ dir, harness }) {
		await harness.close();
		rmSync(dir, { recursive: true, force: true });
	},
});

export interface ModelOptions {
	id: string;
	steps: number;
	/** What may happen next, with weights. Steps count from 1. */
	next(step: number, ledger: LedgerView): ReadonlyArray<readonly [Action, number]>;
	/** The filed bugs that a run may end in. Any other run that shows one fails. */
	knownBugs?: readonly string[];
	/** The filed bug that this sequence must still reach. When it no longer does, the test fails. */
	reaches?: string;
}

/** Fails on the first property that broke, or ends the run in a filed bug that it may end in. */
function checkProperties(
	ledger: LedgerView,
	seen: Parameters<typeof violations>[1],
	knownBugs: readonly string[],
) {
	for (const [name, found] of Object.entries(violations(ledger, seen))) {
		if (name === "members-hold-the-same-version") {
			const bug = knownBugFor(knownBugs, { ledger, seen, found });
			if (bug) knownBug(bug.name, { issue: bug.issue });
		}
		expect(found, name).toEqual([]);
	}
}

export const deviceModel = ({ id, steps, next, reaches, knownBugs = [] }: ModelOptions) =>
	test<Action, Ledger, { team: typeof team }>({
		id,
		maxSteps: steps,
		hosts: { team },
		state: newLedger,
		choices: (w): Choice<Action>[] =>
			next(w.step, w.state).map(([action, weight]) => choice<Action>(action, weight)),
		act(w, action) {
			noteSeen(w.state, w.snapshots.team);
			w.hosts.team.send(action);
		},
		reply(w, { action }, outcome) {
			assert(outcome !== "never settled", "settles", "the devices kept changing");
			if (outcome === "done") record(w.state, action);
			w.state.refused = outcome === "refused";
		},
		check(w) {
			const seen = w.snapshots.team;
			checkProperties(w.state, seen, reaches ? [reaches] : knownBugs);
			for (const label of labels(w.state)) w.collect(label);
			if (reaches && w.step >= steps)
				assert(false, "still-reaches-its-bug", `${reaches} no longer happens here`);
		},
	});
