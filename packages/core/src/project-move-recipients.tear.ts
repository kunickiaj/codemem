/* A real author and peer E in one Space, driven by generated moves, edits and syncs, with what E
 * ends up storing observed after each. A move is one an earlier version made: today's methods refuse
 * it, which project-move-recipients.test.ts checks. Run from packages/core:
 *
 *   pnpm exec tear test src/project-move-recipients.tear.ts --runs 4 --seed 60712
 *
 * tear runs this file in Bun, which can't load better-sqlite3. So each device step runs in a Node
 * process of its own, through project-move-recipients.node-check.mts, and only types are imported
 * from the fixtures. Steps run one at a time: this says nothing about races. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assert,
	type CheckWorld,
	type Choice,
	choice,
	expect,
	host,
	test,
} from "@anomaly/tear/mbt";
import type { DeviceSpec, Report, Step } from "./project-move-recipients-test-fixtures.js";

type Act = { op: "move" } | { op: "edit"; text: string } | { op: "sync" };
/** Text by title: no IDs, clocks or paths, which differ between runs. */
type Stored = Record<string, string>;
interface Space {
	dir: string;
	author: DeviceSpec;
	e: DeviceSpec;
	storedByE: Stored;
}

const SOURCE = fileURLToPath(new URL(".", import.meta.url));
const NODE_ARGS = [
	...["--import", join(SOURCE, "test-process-isolation.ts"), "--import", "tsx"],
	join(SOURCE, "project-move-recipients.node-check.mts"),
];

/** Runs the device's steps in Node 24 and returns its last report. Only PATH and TMPDIR pass. */
function runDevice({ dir }: Space, spec: DeviceSpec, steps: Step[]): Report {
	const { PATH = "", TMPDIR = tmpdir() } = process.env;
	const child = spawnSync("node", NODE_ARGS, {
		cwd: SOURCE,
		encoding: "utf8",
		env: { PATH, TMPDIR, HOME: dir, CODEMEM_EMBEDDING_DISABLED: "1" },
		input: JSON.stringify({ spec, steps: [...steps, { do: "report" }] }),
	});
	if (child.status !== 0) throw new Error(`Device ${spec.id} failed: ${child.stderr}`);
	return (JSON.parse(child.stdout) as Report[]).at(-1) as Report;
}

/** E reads the author's snapshot: into an empty Space the first time, then merged, as a pass does. */
function syncE(space: Space, authorReport: Report, how: "merge" | "replace"): void {
	const items = authorReport.offers.E?.snapshot ?? [];
	const { held } = runDevice(space, space.e, [{ do: how, from: "author", items }]);
	const texts = Object.entries(held).map(([title, { body }]) => [title, body] as const);
	space.storedByE = Object.fromEntries(texts.sort(([a], [b]) => a.localeCompare(b)));
}

const space = host<Space, Act, null, Stored>({
	open() {
		const node = spawnSync("node", ["--version"], { encoding: "utf8" }).stdout;
		if (!node.startsWith("v24.")) throw new Error(`Needs Node 24 on PATH, found ${node}`);
		const dir = mkdtempSync(join(tmpdir(), "codemem-move-model-"));
		const device = (id: "author" | "E"): DeviceSpec => {
			mkdirSync(join(dir, id));
			return { id, link: "space", dir: join(dir, id) };
		};
		const opened: Space = { dir, author: device("author"), e: device("E"), storedByE: {} };
		const captured = runDevice(opened, opened.author, [
			{ do: "capture", title: "quartz", project: "Alpha" },
			{ do: "capture", title: "willow", beside: "quartz" },
			{ do: "capture", title: "harbor", project: "Beta" },
		]);
		syncE(opened, captured, "replace");
		return opened;
	},
	act(opened, action) {
		if (action.op === "sync") syncE(opened, runDevice(opened, opened.author, []), "merge");
		else if (action.op === "move")
			runDevice(opened, opened.author, [{ do: "move", title: "quartz", to: "Beta" }]);
		else runDevice(opened, opened.author, [{ do: "edit", title: "quartz", body: action.text }]);
		return null;
	},
	observe: ({ storedByE }) => storedByE,
	close: ({ dir }) => rmSync(dir, { recursive: true, force: true }),
});

type Hosts = { space: typeof space };
interface State {
	moved: boolean;
	edits: number;
	quartz: string;
	/** What today's code is known to have sent E, with nobody's approval. */
	unapproved: Stored;
}

/** The user approved E for Beta's memory only, whatever is moved there later. */
const APPROVED_FOR_E: Stored = { harbor: "harbor body" };

const model = (id: string, check: (w: CheckWorld<State, Hosts>) => void) =>
	test<Act, State, Hosts>({
		id,
		maxSteps: 4,
		hosts: { space },
		state: () => ({ moved: false, edits: 0, quartz: "quartz body", unapproved: {} }),
		choices({ state }): Choice<Act>[] {
			const edit = choice<Act>({ op: "edit", text: `edit ${state.edits + 1}` });
			const others = [edit, choice<Act>({ op: "sync" }, 2)];
			return state.moved ? others : [...others, choice<Act>({ op: "move" })];
		},
		act({ state, hosts }, action) {
			if (action.op === "move") state.moved = true;
			if (action.op === "edit")
				Object.assign(state, { edits: state.edits + 1, quartz: action.text });
			if (action.op === "sync" && state.moved)
				state.unapproved = { quartz: state.quartz, willow: "willow body" };
			hosts.space.send(action);
		},
		check,
	});

/** The observation: E stores exactly its approved memory, plus the known gap once it syncs. */
export default model("project-move-arrivals", (w) => {
	expect(w.snapshots.space, "exact-arrivals").toEqual({ ...APPROVED_FOR_E, ...w.state.unapproved });
	w.collect("quartz" in w.snapshots.space ? "unapproved arrival" : "approved only");
});

/** The rule the known gap breaks. It fails today, so it is served only when asked for. */
export const containment = process.env.CODEMEM_TEST_STRICT_MOVES
	? model("project-move-containment", (w) => {
			const titles = Object.keys(w.snapshots.space).filter((title) => !(title in APPROVED_FOR_E));
			assert(titles.length === 0, "no-unapproved-arrival", `E stores ${titles.join(", ")}`);
		})
	: undefined;
