/* Who receives a memory before and after its Project changes, against docs/adr/0011. Two rules:
 *
 * - containment: no peer receives a memory it wasn't approved for, or after it was removed;
 * - continuity: approved peers keep receiving it when the move doesn't change who is approved.
 *
 * Approvals are written here for each memory and never read from a store, a filter or a label.
 * KNOWN_GAPS records how the current code differs from them, as exact deltas (codemem-0607q.12).
 * An entry is an observation, never a requirement: when a fix changes one, a test here fails and
 * the entry must go.
 *
 * A move here is one an earlier version made, up to 0.52.0-rc.5, which devices still hold. Today's
 * methods refuse to make one, and the tests of a refused move allow no gap but a stale relay's. */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DeviceId,
	type DeviceSpec,
	type Offer,
	openDevice,
	PEERS,
	type PeerId,
	type ProjectName,
	type Report,
	type Route,
	runSteps,
	type Step,
} from "./project-move-recipients-test-fixtures.js";

/** The peers approved for each memory, and the same peers without C for what relay C forwards. */
const APPROVED = { quartz: "ACD", willow: "ACD", harbor: "BCE" };
const ONWARD = { quartz: "AD", willow: "AD", harbor: "BE" };
/** Captured after the move and approved separately. */
const EMBER_APPROVED = "BCE";
/** A store that can't prove it wrote a copy may publish it to nobody. */
const IMPORTED = { quartz: "", willow: "", harbor: "" };

/** `gained` peers would receive a memory without approval. `lost` peers are approved but would not. */
type Delta = { gained: string; lost: string };
const KNOWN_GAPS = {
	/** The moved memory and its untouched sibling have two names, so they go to nobody. The approved
	 * peers keep what they hold, without later edits. */
	movedCopy: { gained: "", lost: "ACD" },
	/** The same, when every peer is approved for both names. */
	movedCopyForAll: { gained: "", lost: "ABCDE" },
	/** A relay's copy has two names once it takes an edit an earlier version sent under the new one. */
	relayedEdit: { gained: "", lost: "AD" },
	/** A relay that takes a newer or new copy from an earlier version's snapshot files it under the
	 * new name alone, so nothing it holds shows the conflict. */
	relayedSnapshot: { gained: "BE", lost: "AD" },
	/** In a Space, a new capture in the moved session stays local: its name fails the filing check. */
	laterCapture: { gained: "", lost: "BCE" },
	/** The same, when every peer is approved for both names. */
	laterCaptureForAll: { gained: "", lost: "ABCDE" },
	/** A relay serves a removed peer until it refreshes its own roster. */
	staleRelay: { gained: "D", lost: "" },
	/** Imports with this device's origin go wherever their labels reach. */
	importedAlpha: { gained: "ACD", lost: "" },
	importedBeta: { gained: "BCE", lost: "" },
} satisfies Record<string, Delta>;

const without = (peers: string, removed: string) =>
	[...peers].filter((peer) => !removed.includes(peer)).join("");
/** The titles offered to the peer. A report fails unless each stands for the copy it holds now. */
const offeredTo = (report: Report | undefined, route: Route, peer: PeerId): string[] =>
	(report?.offers[peer]?.[route] ?? []).map((item) => JSON.parse(item.payload_json ?? "{}").title);
const titlesOffered = (report: Report | undefined, route: Route) =>
	[...new Set(PEERS.flatMap((peer) => offeredTo(report, route, peer)))].sort();
/** The peers the device offers its current copy of the memory to, such as "ACD". */
const recipients = (report: Report | undefined, route: Route, title: string) =>
	PEERS.filter((peer) => offeredTo(report, route, peer).includes(title)).join("");
/** What must be the same wherever the copy is stored. */
function revisionIn(report: Report | undefined, title: string) {
	const copy = report?.held[title];
	if (!copy) throw new Error(`No copy of ${title}`);
	return { key: copy.key, rev: copy.rev, body: copy.body };
}
const revisionsIn = (report: Report | undefined) =>
	Object.fromEntries(Object.keys(report?.held ?? {}).map((t) => [t, revisionIn(report, t)]));

/** Expects each memory to reach exactly the peers approved for it, apart from the named gaps. */
function expectApproved(
	report: Report | undefined,
	route: Route,
	approvals: Record<string, string>,
	gaps: Record<string, Delta> = {},
): void {
	for (const [title, approved] of Object.entries(approvals)) {
		const actual = recipients(report, route, title);
		const delta = { gained: without(actual, approved), lost: without(approved, actual) };
		expect(delta, `${title} by ${route}`).toEqual(gaps[title] ?? { gained: "", lost: "" });
	}
}

function offerFor(report: Report | undefined, peer: PeerId): Offer {
	const offer = report?.offers[peer];
	if (!offer) throw new Error(`No offer for ${peer}`);
	return offer;
}

const TIMEOUT_MS = 60_000;
vi.setConfig({ testTimeout: TIMEOUT_MS, hookTimeout: TIMEOUT_MS });
const REPORT: Step = { do: "report" };
const MOVE: Step = { do: "move", title: "quartz", to: "Beta" };
const UNAVAILABLE = "project_change_unavailable";
const REFUSED_MOVE: Step = { ...MOVE, do: "refused move", because: UNAVAILABLE };
const edited = "edited after the move";
const EDIT: Step = { do: "edit", title: "quartz", body: edited };
const CORRECT: Step = { ...EDIT, do: "correct" };
const REFUSED_CORRECTION: Step = {
	do: "refused correction",
	title: "quartz",
	because: "project names conflict",
};
const CAPTURE_EMBER: Step = { do: "capture", title: "ember", beside: "quartz" };
const CAPTURES: Step[] = [
	{ do: "capture", title: "quartz", project: "Alpha" },
	{ do: "capture", title: "willow", beside: "quartz" },
	{ do: "capture", title: "harbor", project: "Beta" },
];
let root: string;
/** Where new devices go: `root` in a hook, and in a test a directory removed when the test ends. */
let work: string;
let baseline: { author: DeviceSpec; relay: DeviceSpec; shared?: Report; forwarded?: Report };

type DeviceOptions = Partial<Pick<DeviceSpec, "link" | "filters">>;
function newDevice(id: DeviceId, options: DeviceOptions = {}): DeviceSpec {
	return { id, link: "space", ...options, dir: mkdtempSync(join(work, `${id}-`)) };
}
function copyOf(spec: DeviceSpec): DeviceSpec {
	const copy = newDevice(spec.id, spec);
	cpSync(spec.dir, copy.dir, { recursive: true });
	return copy;
}

const file = (name: string) => resolve(import.meta.dirname, name);
/** The device script and the Core source it imports, as one file. */
let script: string;
let bundle: string;

/**
 * Bundles the device script once. A device process then loads one file, which takes about
 * 0.7 s, where loading Core's source through tsx took about 2.4 s for each process. The
 * bundle goes under the package's `node_modules` so that it finds the package's dependencies.
 */
async function bundleDeviceScript(): Promise<void> {
	const cache = file("../node_modules/.cache");
	mkdirSync(cache, { recursive: true });
	bundle = mkdtempSync(join(cache, "move-recipients-"));
	const ssr = file("project-move-recipients.node-check.mts");
	await build({
		configFile: false,
		logLevel: "error",
		root: file(".."),
		build: { ssr, outDir: bundle, minify: false, target: "node24" },
	});
	script = join(bundle, "project-move-recipients.node-check.js");
}

/** Runs the device as a Node process of its own, which starts from its store on disk and exits. */
function runProcess(spec: DeviceSpec, steps: Step[]): Report[] {
	const preload = ["--import", file("test-process-isolation.ts")];
	const input = JSON.stringify({ spec, steps });
	const options = { encoding: "utf8", input, timeout: TIMEOUT_MS } as const;
	const child = spawnSync(process.execPath, [...preload, script], options);
	if (child.status !== 0) throw new Error(`Device ${spec.id} failed: ${child.stderr}`);
	return JSON.parse(child.stdout) as Report[];
}

beforeAll(async () => {
	await bundleDeviceScript();
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	root = mkdtempSync(join(tmpdir(), "codemem-move-recipients-"));
	work = root;
	const [author, relay] = [newDevice("author"), newDevice("C")];
	const [shared] = runProcess(author, [...CAPTURES, REPORT]);
	const { ops } = offerFor(shared, "C");
	const [forwarded] = runProcess(relay, [{ do: "pull", from: "author", ops }, REPORT]);
	baseline = { author, relay, shared, forwarded };
});
beforeEach(() => {
	work = mkdtempSync(join(root, "test-"));
});
afterEach(() => {
	rmSync(work, { recursive: true, force: true });
	work = root;
});
afterAll(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
	rmSync(bundle, { recursive: true, force: true });
});

describe("devices in one Space, each in its own process", () => {
	it("serve every approved peer and no other before a move", () => {
		expectApproved(baseline.shared, "ops", APPROVED);
		expectApproved(baseline.shared, "snapshot", APPROVED);
		expectApproved(baseline.forwarded, "snapshot", ONWARD);
		expect(revisionsIn(baseline.forwarded)).toEqual(revisionsIn(baseline.shared));
		expect(titlesOffered(baseline.forwarded, "ops"), "a relay replays only its ops").toEqual([]);
	});

	it("stop serving a removed peer once they refresh, and keep serving the others", () => {
		const removal: Step[] = [{ do: "roster", epoch: 2, without: ["D"] }, REPORT];
		const [author] = runProcess(copyOf(baseline.author), removal);
		const [offline, refreshed] = runProcess(copyOf(baseline.relay), [REPORT, ...removal]);

		for (const report of [author, refreshed])
			expect(offerFor(report, "D")).toMatchObject({ refused: "scope_inactive", snapshot: [] });
		expectApproved(author, "ops", { quartz: "AC", willow: "AC", harbor: "BCE" });
		expectApproved(author, "snapshot", { quartz: "AC", willow: "AC", harbor: "BCE" });
		// D is removed, whatever the relay's own roster still says.
		const { staleRelay } = KNOWN_GAPS;
		const onward = { quartz: "A", willow: "A", harbor: "BE" };
		expectApproved(offline, "snapshot", onward, { quartz: staleRelay, willow: staleRelay });
		expectApproved(refreshed, "snapshot", onward);
		// The snapshot builder checks no membership. Only the request check keeps D out.
		expect(offeredTo(author, "unchecked", "D").sort()).toEqual(["quartz", "willow"]);
	});

	it("lose a moved memory's edits even when the move changes nobody's approval", () => {
		// The cost to continuity: every peer is approved for both names, and none is filtered.
		const everyone = { quartz: "ABCDE", willow: "ABCDE", harbor: "ABCDE" };
		const steps = [...CAPTURES, REPORT, MOVE, REPORT, EDIT, CAPTURE_EMBER, REPORT];
		const reports = runProcess(newDevice("author", { filters: "none" }), steps);

		expect(reports).toHaveLength(3);
		const { movedCopyForAll } = KNOWN_GAPS;
		const gaps = { quartz: movedCopyForAll, willow: movedCopyForAll };
		for (const [index, report] of reports.entries()) {
			expectApproved(report, "ops", everyone, index ? gaps : {});
			expectApproved(report, "snapshot", everyone, index ? gaps : {});
		}
		const { quartz } = revisionsIn(reports[0]);
		expect(revisionIn(reports[2], "quartz")).toEqual({ ...quartz, rev: 2, body: edited });
		const ember = KNOWN_GAPS.laterCaptureForAll;
		expectApproved(reports[2], "ops", { ember: "ABCDE" }, { ember });
		expectApproved(reports[2], "snapshot", { ember: "ABCDE" }, { ember });
	});
});

describe("after a move from Alpha to Beta in a Space, each device in its own process", () => {
	const { movedCopy, relayedEdit, relayedSnapshot, laterCapture } = KNOWN_GAPS;
	let moved: Report | undefined;
	let later: Report | undefined;
	/** The author's offers after the same edit without a move. */
	let unmoved: Report | undefined;
	beforeAll(() => {
		const since = offerFor(baseline.shared, "C").cursor;
		const steps = [MOVE, REPORT, EDIT, CAPTURE_EMBER, { ...REPORT, since }];
		[moved, later] = runProcess(copyOf(baseline.author), steps);
		[unmoved] = runProcess(copyOf(baseline.author), [EDIT, { ...REPORT, since }]);
	});
	/** What an earlier version's author sends after the move: its session's name on every item. */
	const sentEarlier = <T extends { payload_json: string | null }>(items: T[]): T[] =>
		items.map((item) => {
			const payload = JSON.parse(item.payload_json ?? "{}");
			return { ...item, payload_json: JSON.stringify({ ...payload, project: "Beta" }) };
		});
	const takeEarlier = (how: "merge" | "replace", report: Report | undefined): Step => ({
		do: how,
		from: "author",
		items: sentEarlier(offerFor(report, "C").snapshot),
	});
	/** The author's snapshot for the peer, as a step that merges it or replaces the Space with it. */
	const take = (how: "merge" | "replace", report: Report | undefined, peer: PeerId): Step => ({
		do: how,
		from: "author",
		items: offerFor(report, peer).snapshot,
	});
	/** What the peer held before the move, read as a pass reads a Space it has no copies in. */
	const seeded = (peer: PeerId) => take("replace", baseline.shared, peer);

	it("the author differs from the approvals only by the known gaps", () => {
		// The Beta memory in its own session is the control: the move changes nothing for it.
		const gaps = { quartz: movedCopy, willow: movedCopy };
		for (const route of ["ops", "snapshot"] as const) expectApproved(moved, route, APPROVED, gaps);
		const approvals = { ...APPROVED, ember: EMBER_APPROVED };
		expectApproved(later, "snapshot", approvals, { ...gaps, ember: laterCapture });
		expect(titlesOffered(later, "ops"), "nothing new to send").toEqual([]);
	});

	it("a correction is refused, writes nothing and leaves every offer as it was", () => {
		const [refused] = runProcess(copyOf(baseline.author), [MOVE, REFUSED_CORRECTION, REPORT]);
		expect(refused).toEqual(moved);

		// Without the move, the same correction reaches the approved peers and no other.
		const since = offerFor(baseline.shared, "C").cursor;
		const [corrected] = runProcess(copyOf(baseline.author), [CORRECT, { ...REPORT, since }]);
		expect(revisionIn(corrected, "quartz")).toMatchObject({ rev: 2, body: edited });
		expectApproved(corrected, "ops", { quartz: APPROVED.quartz });
		expectApproved(corrected, "snapshot", APPROVED);
	});

	it("a merged snapshot gives E no copy it isn't approved for, and D keeps its own without the edit", () => {
		const [e] = runProcess(newDevice("E"), [seeded("E"), take("merge", later, "E"), REPORT]);
		const [d] = runProcess(newDevice("D"), [seeded("D"), take("merge", later, "D"), REPORT]);

		const beta = { memoryLabel: "Beta", sessionLabel: "Beta", writtenHere: false };
		expect(e?.held).toEqual({
			harbor: { ...revisionIn(later, "harbor"), ...beta, body: "harbor body" },
		});
		const alpha = { memoryLabel: "Alpha", sessionLabel: "Alpha", writtenHere: false };
		expect(d?.held).toEqual({
			quartz: { ...revisionIn(baseline.shared, "quartz"), ...alpha, body: "quartz body" },
			willow: { ...revisionIn(baseline.shared, "willow"), ...alpha, body: "willow body" },
		});
	});

	it("relay C gets no edit, and keeps forwarding the copies it had to approved peers", () => {
		const pull: Step = { do: "pull", from: "author", ops: offerFor(later, "C").ops };
		const steps = [pull, take("merge", later, "C"), REPORT];
		const [relay] = runProcess(copyOf(baseline.relay), steps);
		expect(relay).toEqual(baseline.forwarded);
		expectApproved(relay, "snapshot", ONWARD);
	});

	it("relay C forwards an earlier version's edit to nobody or to others, depending on how it arrived", () => {
		const ops = sentEarlier(offerFor(unmoved, "C").ops);
		expect(ops).toHaveLength(1);
		const pull: Step = { do: "pull", from: "author", ops };
		const merge = takeEarlier("merge", unmoved);
		const [pulled, both] = runProcess(copyOf(baseline.relay), [pull, REPORT, merge, REPORT]);
		// As an op, the edit changes the memory's label and leaves its session's. A merge of the same
		// revision afterwards changes nothing.
		for (const report of [pulled, both]) {
			const labels = { memoryLabel: "Beta", sessionLabel: "Alpha" };
			expect(report?.held.quartz).toMatchObject({ ...labels, body: edited });
			expect(revisionsIn(later)).toMatchObject(revisionsIn(report));
			expectApproved(report, "snapshot", ONWARD, { quartz: relayedEdit });
		}

		// Merged, the unchanged copies stay as they were and the edited one is replaced.
		const steps = [takeEarlier("merge", baseline.shared), REPORT, merge, REPORT];
		const [unedited, merged] = runProcess(copyOf(baseline.relay), steps);
		expectApproved(unedited, "snapshot", ONWARD);
		expect(revisionsIn(unedited)).toEqual(revisionsIn(moved));
		const labels = { memoryLabel: "Beta", sessionLabel: "Beta" };
		expect(merged?.held.quartz).toMatchObject({ ...labels, body: edited });
		expect(revisionsIn(later)).toMatchObject(revisionsIn(merged));
		expectApproved(merged, "snapshot", ONWARD, { quartz: relayedSnapshot });
	});

	it("a replacement, which a pass makes only in an empty Space, files every copy anew", () => {
		const [current] = runProcess(newDevice("C"), [take("replace", later, "C"), REPORT]);
		expect(revisionsIn(current)).toEqual({ harbor: revisionIn(later, "harbor") });
		const [first] = runProcess(newDevice("C"), [takeEarlier("replace", unmoved), REPORT]);
		expectApproved(first, "snapshot", ONWARD, { quartz: relayedSnapshot, willow: relayedSnapshot });
		expect(revisionsIn(later)).toMatchObject(revisionsIn(first));

		// Forced on a populated Space, it deletes the approved copies the snapshot leaves out.
		const [d] = runProcess(newDevice("D"), [seeded("D"), take("replace", later, "D"), REPORT]);
		expect(d?.held).toEqual({});
	});
});

describe("a move that is refused today, each device in its own process", () => {
	/** Ember is captured in the session that stayed in Alpha, and approved for Alpha's peers. */
	const approvals = { ...APPROVED, ember: APPROVED.quartz };
	const alpha = { memoryLabel: "Alpha", sessionLabel: "Alpha" };

	it("leaves every offer in a Space as it was, for later edits and captures too", () => {
		const since = offerFor(baseline.shared, "C").cursor;
		const steps = [REFUSED_MOVE, REPORT, EDIT, CAPTURE_EMBER, REPORT, { ...REPORT, since }];
		const [refused, later, next] = runProcess(copyOf(baseline.author), steps);
		expect(refused).toEqual(baseline.shared);
		for (const route of ["ops", "snapshot"] as const) expectApproved(later, route, approvals);
		expectApproved(next, "ops", { quartz: approvals.quartz, ember: approvals.ember });
		expect(titlesOffered(next, "ops")).toEqual(["ember", "quartz"]);

		const offer = offerFor(next, "C");
		for (const arrival of [
			{ do: "pull", from: "author", ops: offer.ops },
			{ do: "merge", from: "author", items: offer.snapshot },
		] satisfies Step[]) {
			const [relay] = runProcess(copyOf(baseline.relay), [arrival, REPORT]);
			expect(revisionsIn(relay)).toEqual(revisionsIn(later));
			expect(relay?.held).toMatchObject({ quartz: { ...alpha, body: edited }, ember: alpha });
			expectApproved(relay, "snapshot", { ...ONWARD, ember: ONWARD.quartz });
		}
	});

	it("leaves every offer to paired peers as it was, for later edits and captures too", () => {
		const steps = [...CAPTURES, REPORT, REFUSED_MOVE, REPORT, EDIT, CAPTURE_EMBER, REPORT];
		const [shared, refused, later] = runProcess(newDevice("author", { link: "paired" }), steps);
		expect(refused).toEqual(shared);
		for (const route of ["ops", "snapshot"] as const) expectApproved(later, route, approvals);
	});

	it("leaves imported and received copies as they were", () => {
		const file = join(work, "export.json");
		const paired = { link: "paired" } as const;
		runProcess(newDevice("author", paired), [...CAPTURES, { do: "export", file }]);
		const imported: Step[] = [{ do: "import", file }, REPORT, REFUSED_MOVE, REPORT];
		const { snapshot: items } = offerFor(baseline.shared, "C");
		const because = "memory not owned by this device";
		const received: Step[] = [
			{ do: "replace", from: "author", items },
			REPORT,
			{ ...REFUSED_MOVE, because },
			REPORT,
		];
		for (const [device, steps] of [
			[newDevice("author", paired), imported],
			[newDevice("C"), received],
		] as const) {
			const [before, after] = runProcess(device, steps);
			expect(before?.held.quartz).toMatchObject(alpha);
			expect(after).toEqual(before);
		}
	});
});

describe("devices paired without a coordinator, each in its own process", () => {
	const { importedAlpha, importedBeta, movedCopy } = KNOWN_GAPS;
	const none: Delta = { gained: "", lost: "" };
	const paired = { link: "paired" } as const;
	const fileOf = (name: "unmoved" | "moved") => join(root, `${name}.json`);
	beforeAll(() => {
		const [before, after] = [fileOf("unmoved"), fileOf("moved")];
		const exports: Step[] = [{ do: "export", file: before }, MOVE, { do: "export", file: after }];
		runProcess(newDevice("author", paired), [...CAPTURES, ...exports]);
	});
	/** Runs an import and a backfill, then reports again from the store on disk. */
	function importInto(id: DeviceId, name: "unmoved" | "moved", by: "full" | "slice") {
		const spec = newDevice(id, paired);
		const cedar: Step = { do: "capture", title: "cedar", project: "Alpha" };
		const steps: Step[] = [{ do: "import", file: fileOf(name) }, cedar, REPORT];
		const [imported] = runProcess(spec, [...steps, { do: "backfill", by }]);
		const [backfilled] = runProcess(spec, [REPORT]);
		return { imported, backfilled };
	}

	it("have the same gap as a Space after a move, except that new captures are sent", () => {
		const steps = [...CAPTURES, REPORT, MOVE, CAPTURE_EMBER, REPORT];
		const [shared, moved] = runProcess(newDevice("author", paired), steps);
		const approvals = { ...APPROVED, ember: EMBER_APPROVED };
		expectApproved(shared, "ops", APPROVED);
		expectApproved(shared, "snapshot", APPROVED);
		const gaps = { quartz: movedCopy, willow: movedCopy };
		for (const route of ["ops", "snapshot"] as const) expectApproved(moved, route, approvals, gaps);
	});

	describe.each(["full", "slice"] as const)("importing a file and running a %s backfill", (by) => {
		it.each([
			{
				name: "unmoved",
				alpha: importedAlpha,
				arrivals: { D: ["cedar", "quartz", "willow"], E: ["harbor"] },
			},
			{
				name: "moved",
				// The moved ones have two names, so only harbor goes out.
				alpha: none,
				arrivals: { D: ["cedar"], E: ["harbor"] },
			},
		] as const)("publishes $name copies it can't prove it wrote", (file) => {
			const { imported, backfilled } = importInto("author", file.name, by);
			const proof = Object.entries(imported?.held ?? {}).map(([t, held]) => [t, held.writtenHere]);
			const unproven = { quartz: false, willow: false, harbor: false };
			expect(Object.fromEntries(proof)).toEqual({ ...unproven, cedar: true });

			const gaps = { quartz: file.alpha, willow: file.alpha, harbor: importedBeta };
			expectApproved(imported, "ops", IMPORTED);
			expectApproved(imported, "snapshot", IMPORTED, gaps);
			expectApproved(backfilled, "ops", IMPORTED, gaps);
			expectApproved(backfilled, "snapshot", IMPORTED, gaps);
			// Continuity: what this store did write reaches its approved peers throughout.
			for (const report of [imported, backfilled])
				for (const route of ["ops", "snapshot"] as const)
					expectApproved(report, route, { cedar: "ACD" });

			// The offers are real: paired peers store them.
			for (const peer of ["D", "E"] as const) {
				const { snapshot: items } = offerFor(backfilled, peer);
				const steps: Step[] = [{ do: "merge", from: "author", items }, REPORT];
				const [stored] = runProcess(newDevice(peer, paired), steps);
				const sent = (t: string) => ({ ...revisionIn(backfilled, t), body: `${t} body` });
				const expected = file.arrivals[peer].map((title) => [title, sent(title)]);
				expect(revisionsIn(stored)).toEqual(Object.fromEntries(expected));
			}
		});

		it("offers nothing on a device the file doesn't name as its origin", () => {
			const { imported, backfilled } = importInto("C", "moved", by);
			expect(backfilled?.held).toMatchObject({ quartz: {}, willow: {}, harbor: {} });
			for (const report of [imported, backfilled])
				for (const route of ["ops", "snapshot"] as const) expectApproved(report, route, IMPORTED);
		});
	});
});

/* Generated sequences on a real author and relay C, with every offer of both checked after each
 * action. Approvals and removals come from the actions alone. The rule covers who receives a
 * memory, so a removed relay that still serves approved peers doesn't break it. */
type Action =
	| { op: "capture" | "move"; session: number }
	| { op: "edit"; memory: number }
	| { op: "remove"; peer: PeerId }
	| { op: "sync"; by: "ops" | "merge" };
/** `containment` is the rule itself. `known gaps` expects today's exact recipients. */
type Rule = "containment" | "known gaps";
/** Whether a move was made by an earlier version, or is asked for today and refused. */
type Moves = "earlier" | "refused";

/** The user's separate approval of each new capture, given as it is made and never changed. */
const NEW_CAPTURE_APPROVED: Record<ProjectName, string> = { Alpha: "ACD", Beta: "BCE" };
/** Whom the peers' filters let a name reach. It predicts the known gaps and approves nobody. */
const LABEL_REACHES: Record<ProjectName, string> = { Alpha: "ACD", Beta: "BCE" };

interface Session {
	first: string;
	repository: ProjectName;
	name: ProjectName;
}
interface Memory {
	title: string;
	approved: string;
	session: Session;
	/** The name it was captured under, which a move leaves. */
	label: ProjectName;
	/** Its session was renamed after the capture, even if it has its first name back. */
	contested: boolean;
	/** The name its latest op was recorded under, or null for a capture that stays local. */
	recorded: ProjectName | null;
	edits: number;
	/** That op is new since the relay last synced. */
	queued: boolean;
	/** The edits the relay's copy includes, or null when it has none. */
	relayed: number | null;
}
type World = Awaited<ReturnType<typeof openWorld>>;

const LATER = ["ember", "meadow", "cobalt", "juniper", "lantern", "saffron", "tundra", "velvet"];
const sessionIndex = gen.int({ min: 0, max: 1 });
const actions = gen.array(
	gen.oneOf<Action>([
		gen.record({ op: gen.constantFrom("capture", "move"), session: sessionIndex }),
		gen.record({ op: gen.constant("edit"), memory: gen.int({ min: 0, max: 5 }) }),
		gen.record({ op: gen.constant("remove"), peer: gen.constantFrom(...PEERS) }),
		gen.record({ op: gen.constant("sync"), by: gen.constantFrom("ops", "merge") }),
	]),
	{ minLength: 1, maxLength: LATER.length },
);

async function openTrialDevice(spec: DeviceSpec) {
	const device = await openDevice(copyOf(spec));
	// Each trial discards its copies without reopening them. It checks delivery, not crash recovery.
	device.store.db.pragma("synchronous = OFF");
	return device;
}

async function openWorld() {
	const alpha: Session = { first: "quartz", repository: "Alpha", name: "Alpha" };
	const beta: Session = { first: "harbor", repository: "Beta", name: "Beta" };
	const seeded = (title: keyof typeof APPROVED, session: Session): Memory => {
		const { name: label } = session;
		const history = { contested: false, recorded: label, edits: 0, queued: false, relayed: 0 };
		return { title, approved: APPROVED[title], session, label, ...history };
	};
	return {
		author: await openTrialDevice(baseline.author),
		relay: await openTrialDevice(baseline.relay),
		sessions: [alpha, beta],
		memories: [seeded("quartz", alpha), seeded("willow", alpha), seeded("harbor", beta)],
		removed: [] as PeerId[],
		/** The removals the relay knows of: it refreshes only when it syncs. */
		relayRemoved: [] as PeerId[],
		since: offerFor(baseline.shared, "C").cursor,
		/** Only a sync changes the relay's store, so its report holds until the next one. */
		relayReport: undefined as Report | undefined,
	};
}

function closeWorld({ author, relay }: World): void {
	for (const { store, dir } of [author, relay]) {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Changes the world's record of the action and returns what the author does for it. A refused move
 * changes nothing in the record, so every later check still expects the approved peers. */
function authorStep(world: World, action: Exclude<Action, { op: "sync" }>, moves: Moves): Step {
	if (action.op === "remove") {
		world.removed = [...new Set([...world.removed, action.peer])];
		return rosterStep(world);
	}
	if (action.op === "edit") {
		const memory = world.memories[action.memory % world.memories.length] as Memory;
		if (memory.recorded) Object.assign(memory, { recorded: memory.session.name, queued: true });
		memory.edits += 1;
		return { do: "edit", title: memory.title, body: `edit ${memory.edits}` };
	}
	const session = world.sessions[action.session] as Session;
	const { name, first, repository } = session;
	if (action.op === "capture") {
		const title = LATER[world.memories.length - 3] as string;
		const recorded = name === repository ? name : null;
		const approved = NEW_CAPTURE_APPROVED[name];
		const memory = { title, approved, session, label: name, contested: false, recorded, edits: 0 };
		world.memories.push({ ...memory, queued: recorded !== null, relayed: null });
		return { do: "capture", title, beside: first };
	}
	const to = name === "Alpha" ? "Beta" : "Alpha";
	if (moves === "refused") return { do: "refused move", title: first, to, because: UNAVAILABLE };
	session.name = to;
	for (const memory of world.memories) memory.contested ||= memory.session === session;
	return { do: "move", title: first, to };
}

const rosterStep = ({ removed }: World): Step => ({
	do: "roster",
	epoch: 1 + removed.length,
	without: removed,
});

/** The relay comes back online: it refreshes its roster, then takes the author's ops or snapshot. */
async function syncRelay(world: World, by: "ops" | "merge"): Promise<void> {
	world.relayReport = undefined;
	await runSteps(world.relay, [rosterStep(world)]);
	world.relayRemoved = world.removed;
	const [report] = await runSteps(world.author, [{ do: "report", since: world.since }]);
	const { refused, ops, snapshot: items, cursor } = offerFor(report, "C");
	if (refused) return;
	const from = "author" as const;
	await runSteps(world.relay, [
		by === "ops" ? { do: "pull", from, ops } : { do: "merge", from, items },
	]);
	world.since = cursor;
	for (const memory of world.memories.filter(({ recorded }) => recorded)) {
		// The relay reads past an op it isn't sent, so only a merge brings that edit later.
		if (named(memory) && (by === "merge" || memory.queued)) memory.relayed = memory.edits;
		memory.queued = false;
	}
}

/** The one name of both the memory and its session, or null while they differ. */
const named = ({ label, session }: Memory) => (session.name === label ? label : null);

/** The author holds each memory's latest edit, and the relay the one it last took. */
function checkCopies({ memories }: World, author?: Report, relay?: Report): void {
	for (const { title, edits, relayed } of memories) {
		const at = (n: number) => ({ rev: 1 + n, body: n ? `edit ${n}` : `${title} body` });
		const { key, ...latest } = revisionIn(author, title);
		expect(latest, `the author's ${title}`).toEqual(at(edits));
		const taken = relayed === null ? undefined : { key, ...at(relayed) };
		expect(revisionsIn(relay)[title], `the relay's ${title}`).toEqual(taken);
	}
}

async function checkOffers(world: World, rule: Rule): Promise<void> {
	const [author] = await runSteps(world.author, [REPORT]);
	world.relayReport ??= (await runSteps(world.relay, [REPORT]))[0];
	const relay = world.relayReport;
	checkCopies(world, author, relay);
	const removed = world.removed.join("");
	const relayRemoved = world.relayRemoved.join("");
	for (const memory of world.memories) {
		const { title, label, recorded, relayed, contested } = memory;
		const approved = without(memory.approved, removed);
		const check = (where: string, actual: string, today: string, settled: string | null) => {
			const what = `${where} of ${title}`;
			// A gap leaves approved peers out or keeps serving a removed one. None adds a peer.
			expect(without(actual, memory.approved), `${what}: peers never approved`).toBe("");
			if (rule === "containment")
				return expect(without(actual, approved), `${what}: unapproved peers`).toBe("");
			expect(actual, `${what}: known gaps only`).toBe(today);
			if (settled !== null) expect(actual, `${what}: every approved peer`).toBe(settled);
		};
		const name = named(memory);
		const current = recorded && name ? LABEL_REACHES[name] : "";
		const both = recorded ? without(current, without(current, LABEL_REACHES[recorded])) : "";
		const settled = recorded && !contested ? approved : null;
		check(
			"author snapshot",
			recipients(author, "snapshot", title),
			without(current, removed),
			settled,
		);
		check("author replay", recipients(author, "ops", title), without(both, removed), settled);
		const serves = relayed !== null && !relayRemoved.includes("C");
		const onward = serves ? without(LABEL_REACHES[label], `C${relayRemoved}`) : "";
		const upToDate = serves && !contested && relayRemoved === removed;
		const relaySettled = upToDate ? without(approved, "C") : null;
		check("relay snapshot", recipients(relay, "snapshot", title), onward, relaySettled);
	}
	expect(titlesOffered(relay, "ops"), "a relay replays only its ops").toEqual([]);
}

describe("after each action in any sequence of captures, moves, edits, removals and syncs", () => {
	beforeAll(() => void vi.stubEnv("CODEMEM_CONFIG", join(baseline.author.dir, "config.json")));
	const sequences = ({ rule, moves }: { rule: Rule; moves: Moves }) =>
		property(actions, async (sequence, cx) => {
			const world = await openWorld();
			try {
				for (const action of sequence) {
					if (action.op === "sync") await syncRelay(world, action.by);
					else await runSteps(world.author, [authorStep(world, action, moves)]);
					await checkOffers(world, rule);
				}
				cx.collect(sequence.some(({ op }) => op === "move") ? "moved" : "not moved");
				const contested = world.memories.some((memory) => memory.contested);
				expect(contested).toBe(moves === "earlier" && sequence.some(({ op }) => op === "move"));
			} finally {
				closeWorld(world);
			}
		});
	// The fixed seed makes every run the same. PBT_SEED and PBT_MAX_RUNS search further.
	const failureDir = ".tmp/tear-failures";
	const options = { seed: 60712, maxRuns: 25, failureDir, timeout: TIMEOUT_MS };
	const covered = (moves: Moves) =>
		sequences({ rule: "known gaps", moves }).cover("moved", 0).cover("not moved", 0);
	const earlier = covered("earlier");
	propTest("memories reach their approved peers, apart from the known gaps", options, earlier);
	propTest("no refused move changes who receives a memory", options, covered("refused"));

	// The rule a stale relay breaks. CODEMEM_TEST_STRICT_MOVES=1 runs it and prints the shortest trace.
	const strictTest = process.env.CODEMEM_TEST_STRICT_MOVES ? propTest : propTest.skip;
	const containment = sequences({ rule: "containment", moves: "earlier" });
	strictTest("no memory reaches a peer its approval leaves out", options, containment);
});
