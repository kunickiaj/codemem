/* How many passes each kind of delivery takes from a writer to a reader, over direct and over relay.
 * It prints a table, and fails when a number differs from the recorded one. A change in sync that is
 * meant to alter a number updates it here. Run:
 *
 *   pnpm run test:model:deliveries                 every delivery
 *   pnpm run test:model:deliveries "an edit"       the deliveries whose name contains this
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceHarness, type HarnessCopy } from "./harness.js";
import type { StoredCopy } from "./protocol.js";

const WRITER = "cal";
const READER = "bix";
/** The daemon's default interval is two minutes. A pass over relay adds the other 30 seconds. */
const BETWEEN_PASSES_MS = 90_000;
const MOST_PASSES = 12;
const MANY = 1_200;

const START = {
	devices: [WRITER, READER],
	spaces: {
		red: [WRITER, READER],
		green: [WRITER, READER],
		blue: [WRITER, READER],
		own: [WRITER],
	},
	projects: { alpha: "red", beta: "green", gamma: "blue", delta: "own" },
};

type Copies = Record<string, StoredCopy>;
interface Delivery {
	/** The passes it took when this was last measured, by connection. Null means it never arrived. */
	today: readonly [number | null, number | null, number | null, number | null];
	/** What both devices already hold when the change is made. */
	before?(harness: DeviceHarness): Promise<unknown>;
	change(harness: DeviceHarness): Promise<unknown>;
	arrived(copies: Copies): boolean;
}

const write = (harness: DeviceHarness, project = "alpha", title = "one") =>
	harness.write(WRITER, { title, project, text: "version 1" });
const holds = (text: string, title = "one") => {
	return (copies: Copies) => copies[title]?.live === true && copies[title].text === text;
};
const gone = (copies: Copies) => copies.one?.live !== true;

const DELIVERIES: Record<string, Delivery> = {
	"a new memory": { today: [1, 1, 2, 5], change: write, arrived: holds("version 1") },
	"an edit": {
		today: [1, 1, 2, 5],
		before: write,
		change: (harness) => harness.edit(WRITER, "one", "version 2"),
		arrived: holds("version 2"),
	},
	"a deletion": {
		today: [1, 1, 2, 5],
		before: write,
		change: (harness) => harness.forget(WRITER, "one"),
		arrived: gone,
	},
	"1,200 new memories": {
		today: [5, 5, 6, 6],
		async change(harness) {
			for (let count = 1; count <= MANY; count += 1) await write(harness, "alpha", `${count}`);
		},
		arrived: (copies) => Object.keys(copies).length === MANY,
	},
	"a new memory in each of three Spaces": {
		today: [1, 1, 2, 5],
		async change(harness) {
			for (const project of ["alpha", "beta", "gamma"]) await write(harness, project, project);
		},
		arrived: (copies) => Object.keys(copies).length === 3,
	},
	"a Project that moves to another shared Space": {
		today: [2, 3, 2, 3],
		before: write,
		change: (harness) => harness.recordProject("alpha", "green"),
		arrived: (copies) => copies.one?.space === "green" && copies.one.readable,
	},
	"a Project that moves to a Space without the reader": {
		today: [1, 1, 2, 2],
		before: write,
		change: (harness) => harness.recordProject("alpha", "own"),
		arrived: gone,
	},
	"a memory in a Space that the reader joins": {
		today: [2, null, 2, 5],
		before: (harness) => write(harness, "delta"),
		change: (harness) => harness.grant("own", READER),
		arrived: holds("version 1"),
	},
	"the end of the reader's access": {
		today: [2, null, 2, 6],
		before: write,
		change: (harness) => harness.revoke("red", READER),
		arrived: gone,
	},
	"a memory whose Project gets its record later": {
		today: [2, 3, 2, 5],
		before: (harness) => write(harness, "epsilon"),
		change: (harness) => harness.recordProject("epsilon", "red"),
		arrived: holds("version 1"),
	},
	"a memory pruned before the reader read it": {
		today: [1, 1, 2, 5],
		async change(harness) {
			await write(harness);
			await harness.prune(WRITER);
		},
		arrived: holds("version 1"),
	},
	"a memory written during a coordinator outage": {
		today: [2, 3, 2, 5],
		async change(harness) {
			await harness.coordinatorReachable(false);
			await write(harness);
			for (const device of [WRITER, READER, WRITER, READER]) await pass(harness, device);
			await harness.coordinatorReachable(true);
		},
		arrived: holds("version 1"),
	},
};

/** How the two devices reach each other while the change travels. Both run their passes in turn. */
const CONNECTIONS = {
	direct: async () => {},
	"only the reader can be reached": (harness: DeviceHarness) => harness.reachable(WRITER, false),
	"only the writer can be reached": (harness: DeviceHarness) => harness.reachable(READER, false),
	relay: (harness: DeviceHarness) => harness.connect("relay"),
};

async function pass(harness: DeviceHarness, device: string): Promise<void> {
	await harness.advance(BETWEEN_PASSES_MS);
	await harness.pass(device);
}

/** How many passes ran until the reader had the change, or null when it never did. */
async function passesUntilArrived(
	harness: DeviceHarness,
	arrived: Delivery["arrived"],
): Promise<number | null> {
	for (let count = 1; count <= MOST_PASSES; count += 1) {
		await pass(harness, count % 2 === 1 ? WRITER : READER);
		if (arrived((await harness.report(READER)).memories)) return count;
	}
	return null;
}

const temporaryDirectory = () => mkdtempSync(join(tmpdir(), "codemem-deliveries-"));

async function measure(
	copy: HarnessCopy,
	{ before, change, arrived }: Delivery,
	connect: (harness: DeviceHarness) => Promise<unknown>,
): Promise<number | null> {
	const dir = temporaryDirectory();
	const harness = await DeviceHarness.open({ dir, ...START }, copy);
	try {
		await before?.(harness);
		await harness.settle();
		await connect(harness);
		await change(harness);
		return await passesUntilArrived(harness, arrived);
	} finally {
		await harness.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const row = (cells: readonly unknown[]) => `| ${cells.join(" | ")} |`;

async function measureAll(copy: HarnessCopy, chosen: string): Promise<void> {
	console.log(row(["Delivery", ...Object.keys(CONNECTIONS)]));
	for (const [name, delivery] of Object.entries(DELIVERIES)) {
		if (!name.includes(chosen)) continue;
		const counts: (number | null)[] = [];
		for (const connect of Object.values(CONNECTIONS))
			counts.push(await measure(copy, delivery, connect));
		console.log(row([name, ...counts.map((count) => count ?? "never")]));
		if (JSON.stringify(counts) === JSON.stringify(delivery.today)) continue;
		console.error(`${name}: it took ${JSON.stringify(delivery.today)} before`);
		process.exitCode = 1;
	}
}

const teamDir = temporaryDirectory();
try {
	const team = await DeviceHarness.open({ dir: teamDir, ...START });
	await measureAll(await team.keep(), process.argv[2] ?? "");
} finally {
	rmSync(teamDir, { recursive: true, force: true });
}
