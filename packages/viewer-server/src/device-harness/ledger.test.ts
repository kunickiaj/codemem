import { describe, expect, it } from "vitest";
import type { Observation } from "./harness.js";
import {
	type Action,
	DEVICES,
	KNOWN_BUGS,
	knownBugFor,
	newLedger,
	noteSeen,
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
	listed: false,
	...change,
});

/** What each device holds. A list is a memory stored more than once. */
type Copies = Partial<Record<(typeof DEVICES)[number], StoredCopy | StoredCopy[]>>;

/** What the devices report when these hold the memory, and the coordinator agrees with the ledger. */
function seen(ledger: ReturnType<typeof newLedger>, copies: Copies): Observation {
	const devices = DEVICES.map((device) => {
		const [first, ...others] = [copies[device] ?? []].flat();
		const memories: Record<string, StoredCopy> = first ? { [TITLE]: first } : {};
		const extraCopies: Record<string, StoredCopy[]> = others.length ? { [TITLE]: others } : {};
		const deletions: string[] = [];
		return [device, { memories, extraCopies, deletions, members: {}, attempts: {} }] as const;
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

/** The filed bug that explains every difference between the members, if one of these does. */
function bug(
	ledger: ReturnType<typeof newLedger>,
	copies: Copies,
	issues = Object.keys(KNOWN_BUGS),
) {
	const observation = seen(ledger, copies);
	const found = violations(ledger, observation)["members-hold-the-same-version"] ?? [];
	return knownBugFor(issues, { ledger, seen: observation, found })?.issue ?? null;
}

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
		{
			breaks: "lists-nothing-it-holds",
			actions: [write, settle],
			copies: { ...EVERYONE, cal: copy({ listed: true }) },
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

describe("a Project that its author stopped sending to one peer", () => {
	const filter: Action = { op: "filter", device: "ada", peer: "bix", project: "alpha" };
	const edit: Action = { op: "edit", device: "ada", title: TITLE, text: "version 2" };
	const forget: Action = { op: "forget", device: "ada", title: TITLE };
	const edited = copy({ text: "version 2" });

	it("may leave the peer with the version it had", () => {
		const ledger = after(write, settle, filter, edit, settle);
		expect(broken(ledger, seen(ledger, { ada: edited, bix: copy(), cal: edited }))).toEqual([]);
		record(ledger, forget);
		record(ledger, settle);
		expect(broken(ledger, seen(ledger, { bix: copy() }))).toEqual([]);
	});

	it("breaks filtered-peer-keeps-its-copy when the peer gets the later deletion", () => {
		const ledger = after(write, settle, filter);
		noteSeen(ledger, seen(ledger, EVERYONE));
		for (const action of [edit, forget, settle]) record(ledger, action);
		expect(broken(ledger, seen(ledger, { bix: copy() }))).toEqual([]);
		expect(broken(ledger, seen(ledger, {}))).toEqual(["filtered-peer-keeps-its-copy"]);
		record(ledger, revoke);
		expect(broken(ledger, seen(ledger, {}))).toEqual([]);
	});

	it("breaks filtered-project-stays-away when the peer gets a later version", () => {
		const ledger = after(write, settle, filter, edit, settle);
		const observation = seen(ledger, { ada: edited, bix: edited, cal: edited });
		expect(broken(ledger, observation)).toEqual(["filtered-project-stays-away"]);
	});

	it("must still reach the other members", () => {
		const ledger = after(filter, write, settle);
		expect(broken(ledger, seen(ledger, { ada: copy() }))).toEqual([
			"members-hold-the-same-version",
		]);
	});
});

describe("a coordinator outage", () => {
	const outage: Action = { op: "coordinator", reachable: false };
	const forget: Action = { op: "forget", device: "ada", title: TITLE };

	it("breaks text-waits-in-an-outage when a device gets a version written meanwhile", () => {
		const ledger = after(outage, write, settle);
		expect(broken(ledger, seen(ledger, { ada: copy() }))).toEqual([]);
		expect(broken(ledger, seen(ledger, { ada: copy(), bix: copy() }))).toEqual([
			"text-waits-in-an-outage",
		]);
	});

	it("breaks deletions-arrive-in-an-outage when a device keeps a memory forgotten meanwhile", () => {
		const ledger = after(write, settle, outage, forget, settle);
		expect(broken(ledger, seen(ledger, {}))).toEqual([]);
		expect(broken(ledger, seen(ledger, { bix: copy() }))).toEqual([
			"deletions-arrive-in-an-outage",
		]);
	});

	it("leaves the devices with what they last read from the coordinator", () => {
		const back: Action = { op: "coordinator", reachable: true };
		const ledger = after(outage, revoke, settle, write);
		expect(ledger.memories[TITLE]?.withheldFrom).toEqual([]);
		for (const action of [back, settle, write]) record(ledger, action);
		expect(ledger.memories[TITLE]?.withheldFrom).toEqual(["bix"]);
	});
});

describe("a forgotten memory that is live again", () => {
	const forget: Action = { op: "forget", device: "ada", title: TITLE };

	it("breaks forgotten-stays-forgotten on a device whose copy was inactive", () => {
		const ledger = after(write, settle, forget);
		const inactive = copy({ live: false });
		noteSeen(ledger, seen(ledger, { ada: inactive, bix: inactive, cal: copy() }));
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
		noteSeen(ledger, before);
		const returned = seen(ledger, { ada: inactive, bix: copy() });
		expect(violations(ledger, returned)["forgotten-stays-forgotten"]).toEqual([
			"memory 1 returned on bix",
		]);
	});
});

describe("a Project that comes back to a Space", () => {
	const recordIn = (space: string): Action => ({ op: "record", project: "alpha", space });
	const without: Copies = { ada: copy(), cal: copy() };

	/** Bix dropped its copy after the Project left red. The author's copy was then in this Space. */
	function returned(authorsSpace: string, ...later: Action[]) {
		const ledger = after(write, settle);
		noteSeen(ledger, seen(ledger, EVERYONE));
		record(ledger, recordIn("blue"));
		noteSeen(ledger, seen(ledger, { ada: copy({ space: authorsSpace }), cal: copy() }));
		for (const action of [recordIn("red"), ...later, settle]) record(ledger, action);
		return ledger;
	}

	it("ends in codemem-5od6i.4.102 when a device that dropped its copy doesn't get it back", () => {
		const ledger = returned("red");
		expect(broken(ledger, seen(ledger, without))).toEqual(["members-hold-the-same-version"]);
		expect(bug(ledger, without)).toBe("codemem-5od6i.4.102");
		expect(broken(ledger, seen(ledger, EVERYONE))).toEqual([]);
	});

	it("doesn't explain a device that never dropped a copy", () => {
		expect(bug(returned("red"), { ada: copy() })).toBeNull();
	});

	it("doesn't explain a copy that was gone while the Project was in the Space", () => {
		const ledger = after(write, settle);
		noteSeen(ledger, seen(ledger, EVERYONE));
		record(ledger, settle);
		noteSeen(ledger, seen(ledger, without));
		expect(bug(ledger, without)).toBeNull();
		for (const space of ["blue", "red"]) {
			record(ledger, recordIn(space));
			noteSeen(ledger, seen(ledger, without));
		}
		record(ledger, settle);
		expect(bug(ledger, without)).toBeNull();
	});

	it("doesn't explain a memory that its author moved and sent again", () => {
		expect(bug(returned("blue"), without)).toBeNull();
	});

	it("doesn't explain a later version that is missing", () => {
		const edit: Action = { op: "edit", device: "ada", title: TITLE, text: "version 2" };
		const edited = copy({ text: "version 2" });
		expect(bug(returned("red", edit), { ada: edited, cal: edited })).toBeNull();
	});
});

describe("a memory that a device stores twice", () => {
	const second = { device: "bix", title: TITLE, space: "green" };
	const plant: Action = { op: "duplicate", ...second };
	const removeSecond: Action = { op: "removeDuplicate", ...second };
	const edit: Action = { op: "edit", device: "ada", title: TITLE, text: "version 2" };
	const forget: Action = { op: "forget", device: "ada", title: TITLE };
	const edited = copy({ text: "version 2" });
	const twice = [copy(), copy({ space: "green" })];

	/** A ledger that saw bix hold both copies, and then these actions. */
	function planted(...actions: Action[]) {
		const ledger = after(write, settle, plant);
		noteSeen(ledger, seen(ledger, { ...EVERYONE, bix: twice }));
		for (const action of actions) record(ledger, action);
		return ledger;
	}

	it("breaks stored-once when the test didn't plant the second copy", () => {
		const ledger = after(write, settle);
		expect(broken(ledger, seen(ledger, { ...EVERYONE, bix: twice }))).toEqual(["stored-once"]);
		const withInactive = [copy(), copy({ live: false, space: "green" })];
		expect(broken(ledger, seen(ledger, { ...EVERYONE, bix: withInactive }))).toEqual([]);
	});

	it("may keep both copies as they were while the author's version changes", () => {
		const ledger = planted(edit, settle);
		const observation = seen(ledger, { ada: edited, bix: twice, cal: edited });
		expect(broken(ledger, observation)).toEqual([]);
	});

	it.each<{ change: string; copies: StoredCopy[] }>([
		{ change: "the first copy changes", copies: [edited, copy({ space: "green" })] },
		{ change: "the second copy changes", copies: [copy(), { ...edited, space: "green" }] },
		{ change: "a copy is gone", copies: [copy()] },
	])("breaks unclear-change-alters-no-copy when $change", ({ copies }) => {
		const ledger = planted(edit, settle);
		const observation = seen(ledger, { ada: edited, bix: copies, cal: edited });
		expect(broken(ledger, observation)).toEqual(["unclear-change-alters-no-copy"]);
	});

	it.each<{ change: string; actions: Action[]; current?: StoredCopy }>([
		{ change: "an edit", actions: [edit], current: edited },
		{ change: "a deletion", actions: [forget] },
	])(
		"ends in codemem-b0snw.77 when $change doesn't arrive once one copy is left",
		({ actions, current }) => {
			const ledger = planted(...actions, settle, removeSecond, settle);
			const others = current ? { ada: current, cal: current } : {};
			const behind = { ...others, bix: copy() };
			expect(broken(ledger, seen(ledger, behind))).toEqual(["members-hold-the-same-version"]);
			expect(bug(ledger, behind)).toBe("codemem-b0snw.77");
			const caughtUp = seen(ledger, current ? { ...others, bix: current } : {});
			expect(broken(ledger, caughtUp)).toEqual([]);
		},
	);

	it("must receive an edit made after the second copy is gone", () => {
		const ledger = planted(removeSecond, edit, settle);
		const behind = { ada: edited, bix: copy(), cal: edited };
		expect(broken(ledger, seen(ledger, behind))).toEqual(["members-hold-the-same-version"]);
		expect(bug(ledger, behind)).toBeNull();
	});

	it("doesn't explain another device that lacks the edit", () => {
		const ledger = planted(edit, settle, removeSecond, settle);
		expect(bug(ledger, { ada: edited, bix: copy(), cal: copy() })).toBeNull();
	});

	it.each<{ breaks: string; actions: Action[]; held: StoredCopy[] }>([
		{
			breaks: "withheld-after-revocation",
			actions: [write, settle, plant, revoke, settle, edit],
			held: [copy(), { ...edited, space: "green" }],
		},
		{
			breaks: "only-members-read",
			actions: [write, settle, plant, revoke, settle],
			held: [copy({ readable: false }), copy({ space: "green" })],
		},
	])("breaks $breaks through its second copy", ({ breaks, actions, held }) => {
		const ledger = after(...actions);
		const current = actions.includes(edit) ? edited : copy();
		const observation = seen(ledger, { ada: current, bix: held, cal: current });
		expect(violations(ledger, observation)[breaks]).toHaveLength(1);
	});
});
