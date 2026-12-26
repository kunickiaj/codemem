import { describe, expect, it } from "vitest";
import type { Observation } from "./harness.js";
import {
	type Action,
	DEVICES,
	knownBugFor,
	newLedger,
	noteDeletions,
	record,
	violations,
} from "./ledger.js";
import type { StoredCopy } from "./protocol.js";

/*
 * The device model test is only as good as its properties. Each test here gives the ledger one
 * broken observation and checks that the property for it reports the break.
 */

const TITLE = "memory 1";
const write: Action = {
	op: "write",
	device: "ada",
	title: TITLE,
	project: "alpha",
	text: "version 1",
};
const settle: Action = { op: "settle" };

const copy = (change: Partial<StoredCopy> = {}): StoredCopy => ({
	key: "ada:1",
	live: true,
	readable: true,
	text: "version 1",
	revision: 1,
	space: "red",
	received: false,
	...change,
});

type Copies = Partial<Record<(typeof DEVICES)[number], StoredCopy | null>>;

/** What the devices report when these hold the memory, and the coordinator agrees with the ledger. */
function seen(ledger: ReturnType<typeof newLedger>, copies: Copies): Observation {
	const devices = DEVICES.map((device) => {
		const held = copies[device];
		const memories = held ? { [TITLE]: held } : {};
		return [device, { memories, deletions: [] as string[], members: {}, attempts: {} }] as const;
	});
	const members = Object.entries(ledger.members).map(([space, ids]) => [space, [...ids].sort()]);
	return { devices: Object.fromEntries(devices), members: Object.fromEntries(members) };
}

function after(...actions: Action[]) {
	const ledger = newLedger();
	for (const action of actions) record(ledger, action);
	return ledger;
}

/** The properties that report a break. */
const broken = (ledger: ReturnType<typeof newLedger>, observation: Observation) =>
	Object.entries(violations(ledger, observation))
		.filter(([, found]) => found.length > 0)
		.map(([name]) => name);

const EVERYONE: Copies = { ada: copy(), bix: copy(), cal: copy() };
const revoke: Action = { op: "revoke", space: "red", device: "bix" };

describe("the ledger's properties", () => {
	it("hold when every member has the author's version", () => {
		const ledger = after(write, settle);
		expect(broken(ledger, seen(ledger, EVERYONE))).toEqual([]);
	});

	it.each<{ breaks: string; actions: Action[]; copies: Copies }>([
		{ breaks: "author-keeps-its-memories", actions: [write], copies: {} },
		{
			breaks: "members-hold-the-same-version",
			actions: [write, settle],
			copies: { ...EVERYONE, cal: copy({ text: "version 0" }) },
		},
		{
			breaks: "members-hold-the-same-version",
			actions: [write, settle],
			copies: { ...EVERYONE, cal: copy({ readable: false }) },
		},
		{
			breaks: "only-members-hold-copies",
			actions: [write, revoke, settle],
			copies: { ...EVERYONE, bix: copy({ readable: false }) },
		},
		{
			breaks: "withheld-after-revocation",
			actions: [revoke, settle, write],
			copies: { ada: copy(), bix: copy() },
		},
	])("$breaks fails when it should ($actions.length actions)", ({ breaks, actions, copies }) => {
		const ledger = after(...actions);
		expect(broken(ledger, seen(ledger, copies))).toEqual([breaks]);
	});

	it("only-members-read fails even when the author's device was removed", () => {
		const ledger = after(write, { op: "remove", device: "ada" }, revoke, settle);
		const kept = (readable: boolean) => seen(ledger, { ...EVERYONE, bix: copy({ readable }) });
		expect(broken(ledger, kept(true))).toEqual(["only-members-read"]);
		expect(broken(ledger, kept(false))).toEqual([]);
	});

	it("only-members-hold-copies ignores a removed author's revocations in other Spaces", () => {
		const ledger = after(
			write,
			settle,
			{ op: "remove", device: "ada" },
			{ op: "revoke", space: "green", device: "bix" },
			{ op: "record", project: "alpha", space: "green" },
			settle,
		);
		const kept = seen(ledger, { ada: copy(), bix: copy({ readable: false }) });
		expect(broken(ledger, kept)).toEqual(["only-members-hold-copies"]);
	});

	it.each<{ change: string; actions: Action[] }>([
		{
			change: "another Space's members change",
			actions: [{ op: "revoke", space: "blue", device: "bix" }],
		},
		{
			change: "another Project moves",
			actions: [{ op: "record", project: "beta", space: "green" }],
		},
		{ change: "another member is revoked", actions: [revoke] },
	])("a new memory must still reach the members when $change", ({ actions }) => {
		const ledger = after(...actions, write, settle);
		expect(broken(ledger, seen(ledger, { ada: copy() }))).toEqual([
			"members-hold-the-same-version",
		]);
	});

	it("a memory may stay with an author that had not read its Project's new Space", () => {
		const move: Action = { op: "record", project: "alpha", space: "blue" };
		const ledger = after(move, write, settle);
		expect(broken(ledger, seen(ledger, { ada: copy() }))).toEqual([]);
	});

	it("a memory is withheld from an outsider while devices are behind on another Space", () => {
		const elsewhere: Action = { op: "revoke", space: "blue", device: "ada" };
		const ledger = after(revoke, settle, elsewhere, write);
		expect(broken(ledger, seen(ledger, { ada: copy(), bix: copy() }))).toEqual([
			"withheld-after-revocation",
		]);
	});

	it("a memory may reach a new member before any device has read the grant", () => {
		const ledger = after(
			{ op: "grant", space: "blue", device: "cal" },
			{ ...write, project: "beta" },
		);
		expect(broken(ledger, seen(ledger, { ada: copy(), cal: copy() }))).toEqual([]);
	});

	it.each<{ change: string; action: Action }>([
		{
			change: "a grant in another Space",
			action: { op: "grant", space: "green", device: "ada" },
		},
		{
			change: "another Project's move",
			action: { op: "record", project: "beta", space: "green" },
		},
		{
			change: "a move to a Space the device is not in",
			action: { op: "record", project: "alpha", space: "blue" },
		},
	])("a version stays withheld from a revoked device after $change", ({ action }) => {
		const leaveBoth: Action = { op: "revoke", space: "blue", device: "bix" };
		const ledger = after(revoke, leaveBoth, settle, write, action);
		expect(broken(ledger, seen(ledger, { ada: copy(), bix: copy() }))).toEqual([
			"withheld-after-revocation",
		]);
	});

	it.each<{ change: string; action: Action }>([
		{ change: "a grant", action: { op: "grant", space: "blue", device: "cal" } },
		{ change: "a move", action: { op: "record", project: "beta", space: "red" } },
	])("a version may reach a device let in by $change", ({ action }) => {
		const ledger = after({ ...write, project: "beta" }, action);
		expect(broken(ledger, seen(ledger, { ada: copy(), cal: copy() }))).toEqual([]);
	});

	describe("a memory its author wrote outside the Project's Space", () => {
		const local: Action = { ...write, device: "cal", project: "beta" };

		it("must stay with its author", () => {
			const ledger = after(local, settle);
			expect(broken(ledger, seen(ledger, { cal: copy() }))).toEqual([]);
			expect(broken(ledger, seen(ledger, EVERYONE))).toEqual(["local-only-stays-with-its-author"]);
		});

		it.each<{ change: string; action: Action }>([
			{ change: "a grant", action: { op: "grant", space: "blue", device: "cal" } },
			{ change: "a move", action: { op: "record", project: "beta", space: "red" } },
		])("may be shared once $change puts its author in the Space", ({ action }) => {
			const ledger = after(local, settle, action, settle);
			expect(broken(ledger, seen(ledger, EVERYONE))).toEqual([]);
		});
	});

	it("members-were-granted fails when a device lists a member nobody granted", () => {
		const ledger = newLedger();
		const observation = seen(ledger, {});
		Object.assign(observation.devices.ada ?? {}, { members: { blue: ["cal"] } });
		expect(broken(ledger, observation)).toEqual(["members-were-granted"]);
	});

	it("coordinator-lists-the-members fails when the coordinator keeps a revoked member", () => {
		const ledger = after(revoke);
		const observation = seen(ledger, {});
		observation.members.red = [...DEVICES];
		expect(broken(ledger, observation)).toEqual(["coordinator-lists-the-members"]);
	});
});

describe("a forgotten memory that is live again", () => {
	const forget: Action = { op: "forget", device: "ada", title: TITLE };

	it("breaks forgotten-stays-forgotten on a device whose copy was inactive", () => {
		const ledger = after(write, settle, forget);
		const inactive = copy({ live: false });
		noteDeletions(ledger, seen(ledger, { ada: inactive, bix: inactive, cal: copy() }));
		const returned = seen(ledger, { ada: inactive, bix: copy(), cal: copy() });
		expect(violations(ledger, returned)["forgotten-stays-forgotten"]).toEqual([
			"memory 1 returned on bix",
		]);
	});

	it("breaks forgotten-stays-forgotten on a device that held only the deletion record", () => {
		const ledger = after(write, settle, forget);
		const inactive = copy({ live: false });
		const before = seen(ledger, { ada: inactive });
		before.devices.bix?.deletions.push(inactive.key);
		noteDeletions(ledger, before);
		const returned = seen(ledger, { ada: inactive, bix: copy() });
		expect(violations(ledger, returned)["forgotten-stays-forgotten"]).toEqual([
			"memory 1 returned on bix",
		]);
	});
});

describe("codemem-6tyd2, a memory left in a Space its author left", () => {
	const move: Action = { op: "record", project: "alpha", space: "blue" };
	const leave: Action = { op: "revoke", space: "red", device: "ada" };
	const NAME = "members-hold-the-same-version";

	/** The filed bug that a run may end in, from what the devices hold. */
	function bug(ledger: ReturnType<typeof newLedger>, copies: Copies, issues = ["codemem-6tyd2"]) {
		const observation = seen(ledger, copies);
		const found = violations(ledger, observation)[NAME] ?? [];
		return knownBugFor(issues, { ledger, seen: observation, found })?.issue ?? null;
	}

	it("explains a member that lacks the memory", () => {
		const ledger = after(write, move, leave, settle);
		expect(bug(ledger, { ada: copy() })).toBe("codemem-6tyd2");
		expect(bug(ledger, { ada: copy() }, [])).toBeNull();
	});

	it("explains nothing when the members agree", () => {
		const ledger = after(write, move, leave, settle);
		const moved = copy({ space: "blue" });
		expect(bug(ledger, { ada: moved, bix: moved })).toBeNull();
	});

	it("doesn't explain a memory that did move", () => {
		const ledger = after(write, move, leave, settle);
		expect(bug(ledger, { ada: copy({ space: "blue" }) })).toBeNull();
	});

	it("doesn't explain a memory in a Space its author is still in", () => {
		expect(bug(after(write, move, settle), { ada: copy() })).toBeNull();
	});

	it("doesn't explain a difference on another memory", () => {
		const ledger = after(write, move, leave, settle);
		const found = ["bix differs on memory 1", "bix differs on memory 2"];
		const state = { ledger, seen: seen(ledger, { ada: copy() }), found };
		expect(knownBugFor(["codemem-6tyd2"], state)).toBeNull();
	});

	it("doesn't explain a memory in Local only", () => {
		const ledger = after(write, move, leave, settle);
		expect(bug(ledger, { ada: copy({ space: "local-default" }) })).toBeNull();
	});
});
