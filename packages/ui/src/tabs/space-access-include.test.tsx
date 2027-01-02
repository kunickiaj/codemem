import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/notice", () => ({ showGlobalNotice: vi.fn() }));
vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

import { showGlobalNotice } from "../lib/notice";
import { SpaceAccessDialog } from "./space-access-dialog";

const SPACE = "/api/sync/space-access/group-a/space-1";
const TEAM = "/api/sync/team-access/core";
const LAPTOP = { deviceId: "laptop", name: "Laptop", shortId: "id-laptop" };
const CORE = { teamId: "core", name: "Core", shortId: "id-core" };
const ACCESS = {
	revision: 3,
	inventory: "keys-1",
	devices: [
		{
			...LAPTOP,
			thisDevice: false,
			enabled: true,
			selected: false,
			keyChanged: false,
			ownershipChanged: false,
			hasAccess: true,
			lostAccess: false,
			needsReview: true,
		},
	],
	teams: [{ ...CORE, selected: true }],
	people: [{ identityId: "ada", name: "Ada", shortId: "id-ada", selected: false }],
};
const NONE = {
	gains: [],
	loses: [],
	returning: [],
	staysRemoved: [],
	refusedHere: [],
	warnings: [],
	checkedHere: true,
	needsUpgradeConfirmation: false,
};
const SPACE_PREVIEW = {
	...NONE,
	revision: 3,
	digest: "space-digest",
	deniedForGood: [],
	withoutAccess: [],
	coveredNow: [],
	keptDirect: [],
	stillOnTheirOwn: [],
	withoutOwnershipRecord: [],
	addedTeams: [],
	projects: [],
	projectsDigest: "projects-1",
};
const TEAM_PREVIEW = {
	digest: "team-digest",
	person: null,
	nothingToSave: false,
	changesTeam: true,
	spaces: [{ ...NONE, spaceId: "docs", name: "Docs", gains: [LAPTOP], projects: [] }],
	onThisDevice: [],
	ownEntries: [],
	ownEntriesUnread: [],
	missingReviews: [],
	refusedHere: [],
	checkedHere: true,
	warnings: [],
	needsUpgradeConfirmation: false,
};
const TEAM_VIEW = {
	managed: true,
	takesReviewedOnly: true,
	devices: [{ ...LAPTOP, person: "Ada", enabled: true, state: "not_reviewed" }],
	people: [],
	withoutOwner: [],
};
const WORK = "/api/sync/admin-work";
const LIMIT =
	"The coordinator limits admin requests each minute, counted across all admin devices.";
const refusal = (detail: string) => Response.json({ detail }, { status: 409 });

let mount: HTMLDivElement;
let included: boolean;
let sent: Array<[string, Record<string, unknown>]>;
let answers: Record<string, () => Response | Promise<Response>>;
/** Every request except the questions about progress, with what ends it. */
let requests: Array<[string, AbortSignal | null | undefined]>;
const onClose = vi.fn();
const onSaved = vi.fn();

beforeEach(async () => {
	included = false;
	sent = [];
	requests = [];
	onClose.mockReset();
	onSaved.mockReset();
	vi.mocked(showGlobalNotice).mockReset();
	const devices = () => ACCESS.devices.map((row) => ({ ...row, needsReview: !included }));
	answers = {
		[SPACE]: () => Response.json({ ...ACCESS, devices: devices() }),
		[`${SPACE}/preview`]: () =>
			Response.json({ ...SPACE_PREVIEW, needsReview: included ? [] : [{ ...LAPTOP, team: CORE }] }),
		[`${SPACE}/commit`]: () => Response.json({ revision: 4 }),
		[TEAM]: () => Response.json(TEAM_VIEW),
		[`${TEAM}/preview`]: () => Response.json(TEAM_PREVIEW),
		[`${TEAM}/commit`]: () => {
			included = true;
			return Response.json({ saved: true, ownEntriesDone: true, ownEntriesUnread: [] });
		},
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (path: string, init?: RequestInit) => {
			if (init?.method === "POST") sent.push([path, JSON.parse(String(init.body))]);
			if (path.startsWith(WORK)) return answers[WORK]?.() ?? Response.json({ progress: null });
			requests.push([path, init?.signal]);
			return answers[path]?.() ?? new Response("", { status: 404 });
		}),
	);
	mount = document.createElement("div");
	document.body.append(mount);
	const target = { groupId: "group-a", spaceId: "space-1", name: "Team code" };
	await act(async () => {
		render(<SpaceAccessDialog onClose={onClose} onSaved={onSaved} target={target} />, mount);
	});
	await settle();
	await act(async () => mount.querySelectorAll<HTMLInputElement>("fieldset input")[1]?.click());
	await click("Review changes");
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

/** Long enough for the Team's save and the reads and review that follow it. */
async function settle() {
	for (let turn = 0; turn < 6; turn += 1)
		await act(async () => new Promise<void>((done) => setTimeout(done, 0)));
}
const button = (label: string) =>
	[...mount.querySelectorAll("button")].find(
		(item) => item.textContent === label || item.ariaLabel === label,
	);
async function click(label: string) {
	const row = [...mount.querySelectorAll("label")].find((item) =>
		item.textContent?.startsWith(label),
	);
	const found = button(label) ?? row?.querySelector("input");
	if (!found) throw new Error(`button missing: ${label}`);
	await act(async () => found.click());
	await settle();
}
const INCLUDE = "Include Laptop (id-laptop) in Team Core (id-core)";
const paths = () => sent.map(([path]) => path);
const text = () => mount.textContent ?? "";

describe("including an unreviewed device from a Space's review", () => {
	it("shows what the Team change does, and saves nothing yet", async () => {
		expect(button("Save access")?.disabled).toBe(true);
		await click(INCLUDE);

		expect(sent.at(-1)).toEqual([
			`${TEAM}/preview`,
			{ choices: [{ deviceId: "laptop", decision: "included" }] },
		]);
		expect(text()).toContain("DocsGets access: Laptop (id-laptop)");
		expect(button("Save access")).toBeUndefined();
		expect(paths().some((path) => path.endsWith("/commit"))).toBe(false);
	});

	it("saves the Team, then reviews the same Space change again before it can be saved", async () => {
		await click(INCLUDE);
		await click("Include in Team");

		expect(paths().slice(1)).toEqual([`${TEAM}/preview`, `${TEAM}/commit`, `${SPACE}/preview`]);
		expect(sent[2]?.[1]).toMatchObject({ digest: "team-digest", takeOut: [] });
		expect(sent[3]?.[1]).toEqual(sent[0]?.[1]);
		expect(sent[3]?.[1]).toMatchObject({ teamIds: ["core"], identityIds: ["ada"] });
		expect(mount.querySelector('[role="status"]')?.textContent).toBe(
			"You included Laptop (id-laptop) in Team Core (id-core). The change to this Space isn't saved yet.",
		);
		await click("Save access");
		expect(sent.at(-1)).toMatchObject([`${SPACE}/commit`, { digest: "space-digest" }]);
	});

	it("goes back to the Space's review when nothing was saved", async () => {
		await click(INCLUDE);
		await click("Back");
		expect(text()).toContain("Not reviewed in their Team");
		expect(paths()).toEqual([`${SPACE}/preview`, `${TEAM}/preview`]);
	});

	it("no longer calls the device unreviewed after going back", async () => {
		await click(INCLUDE);
		await click("Include in Team");
		await click("Back");
		expect(text()).toContain("Laptop");
		expect(text()).not.toContain("Not reviewed in its Team");
	});

	it("says that the Team is saved and the Space isn't when the second review fails", async () => {
		await click(INCLUDE);
		answers[`${SPACE}/preview`] = () => refusal("This Space changed.");
		await click("Include in Team");
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(
			"You included Laptop (id-laptop) in Team Core (id-core). For this Space: This Space changed.",
		);
		expect(button("Start again")).toBeDefined();
	});

	it("reviews the Space again after a Team save with an unknown outcome", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = () => new Response("", { status: 502 });
		await click("Include in Team");
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
			"Couldn't confirm the change.",
		);
		expect(paths().at(-1)).toBe(`${TEAM}/commit`);
		await click("Back");
		expect(paths().at(-1)).toBe(`${SPACE}/preview`);
		expect(button("Save access")?.disabled).toBe(true);
	});

	it("shows why the Team can't be reviewed, and leads back", async () => {
		answers[`${TEAM}/preview`] = () => refusal("This device no longer belongs to the Team.");
		await click(INCLUDE);
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(
			"This device no longer belongs to the Team.",
		);
		await click("Back");
		expect(text()).toContain("Not reviewed in their Team");
	});

	/** Lets the Team's save wait, and returns what ends the wait. */
	function holdTeamSave() {
		let release = () => {};
		const save = answers[`${TEAM}/commit`];
		answers[`${TEAM}/commit`] = async () => {
			await new Promise<void>((done) => {
				release = done;
			});
			return save?.() ?? new Response("", { status: 500 });
		};
		return () => release();
	}

	it("can't be closed from the moment that the Team is being saved", async () => {
		await click(INCLUDE);
		const release = holdTeamSave();
		// Effects run later than this, and an Escape can come before them.
		button("Include in Team")?.click();
		await Promise.resolve();
		await Promise.resolve();
		expect(paths().at(-1)).toBe(`${TEAM}/commit`);
		expect(button("Close")?.disabled).toBe(true);

		await act(async () => release());
		await settle();
		expect(button("Close")?.disabled).toBe(false);
		expect(paths().at(-1)).toBe(`${SPACE}/preview`);
	});

	it("can be closed again after a Team save that failed", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = () => refusal("This Team changed.");
		await click("Include in Team");
		expect(button("Close")?.disabled).toBe(false);
	});
});

const alert = () => mount.querySelector('[role="alert"]')?.textContent;
const FAILED = "For this Space: Couldn't review the change. Nothing was saved.";
const INCLUDED = "You included Laptop (id-laptop) in Team Core (id-core).";
const UNKNOWN =
	"Couldn't confirm that Laptop (id-laptop) was included in Team Core (id-core). Check the Team on the Sharing tab.";

const lose = (path: string) => {
	answers[path] = () => new Response("", { status: 502 });
};

describe("a Space review that fails after a Team save", () => {
	const refused = () =>
		Response.json({ error: "space_access_changed", detail: "This Team changed." }, { status: 409 });

	it("says that the Team's outcome is unknown when its answer was lost", async () => {
		await click(INCLUDE);
		lose(`${TEAM}/commit`);
		await click("Include in Team");
		lose(`${SPACE}/preview`);
		await click("Back");
		expect(alert()).toBe(`${UNKNOWN} ${FAILED}`);
	});

	it("says nothing about the Team when the Team refused the change", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = refused;
		await click("Include in Team");
		lose(`${SPACE}/preview`);
		await click("Back");
		expect(alert()).toBe("Couldn't review the change. Nothing was saved.");
	});

	it("keeps the doubt while the lost save can still arrive after a review", async () => {
		await click(INCLUDE);
		lose(`${TEAM}/commit`);
		await click("Include in Team");
		await click("Back");
		expect(text()).toContain("Not reviewed in their Team");
		expect(text()).toContain(UNKNOWN);

		included = true;
		lose(`${SPACE}/preview`);
		await click("Back");
		await click("Review changes");
		expect(alert()).toBe(`${UNKNOWN} ${FAILED}`);
	});

	it("replaces the doubt when the device is included again and that is confirmed", async () => {
		const save = answers[`${TEAM}/commit`] as () => Response;
		await click(INCLUDE);
		lose(`${TEAM}/commit`);
		await click("Include in Team");
		await click("Back");
		answers[`${TEAM}/commit`] = save;
		await click(INCLUDE);
		await click("Include in Team");
		expect(mount.querySelector('[role="status"]')?.textContent).toBe(
			`${INCLUDED} The change to this Space isn't saved yet.`,
		);
	});

	it("keeps the doubt while a review can't tell", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = () => {
			included = true;
			return new Response("", { status: 502 });
		};
		await click("Include in Team");
		await click("Back");
		expect(mount.querySelector('[role="status"]')?.textContent).toBe(
			`${UNKNOWN} The change to this Space isn't saved yet.`,
		);
	});

	it.each([
		["another choice about direct access", async () => click("Laptop")],
		[
			"another review of the choices",
			async () => {
				await click("Back");
				await click("Review changes");
			},
		],
		["the save", async () => click("Save access")],
	])("still says that the Team was saved after %s", async (_what, act_) => {
		await click(INCLUDE);
		answers[`${SPACE}/preview`] = () =>
			Response.json({ ...SPACE_PREVIEW, needsReview: [], coveredNow: [LAPTOP] });
		await click("Include in Team");
		lose(`${SPACE}/preview`);
		answers[`${SPACE}/commit`] = () => refusal("Nothing was saved.");
		await act_();
		expect(alert()).toMatch(`${INCLUDED} For this Space: `);
	});
});

describe("an unknown Team outcome later in the dialog", () => {
	it("keeps the doubt after starting again, whatever comes next", async () => {
		await click(INCLUDE);
		lose(`${TEAM}/commit`);
		await click("Include in Team");
		const { [SPACE]: read, [`${SPACE}/preview`]: review } = answers;
		lose(`${SPACE}/preview`);
		await click("Back");

		lose(SPACE);
		await click("Start again");
		expect(alert()).toBe(`${UNKNOWN} For this Space: Couldn't load who has access to this Space.`);

		answers = { ...answers, [SPACE]: read as () => Response };
		await click("Start again");
		await click("Review changes");
		expect(alert()).toBe(`${UNKNOWN} ${FAILED}`);

		answers = { ...answers, [`${SPACE}/preview`]: review as () => Response };
		await click("Start again");
		await click("Review changes");
		expect(mount.querySelector('[role="status"]')?.textContent).toBe(
			`${UNKNOWN} The change to this Space isn't saved yet.`,
		);
	});

	it("repeats the doubt once the Space's change is saved", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = () => {
			included = true;
			return new Response("", { status: 502 });
		};
		await click("Include in Team");
		await click("Back");
		await click("Save access");
		expect(mount.querySelector('[role="status"]')?.textContent).toBe(`${UNKNOWN} Access saved.`);
	});

	it("only says that access is saved when the Team's save was confirmed", async () => {
		await click(INCLUDE);
		await click("Include in Team");
		await click("Save access");
		expect(mount.querySelector('[role="status"]')?.textContent).toBe("Access saved.");
	});
});

describe("while the coordinator limits requests", () => {
	const limited = () =>
		Response.json({ error: "space_access_rate_limited", detail: LIMIT }, { status: 429 });
	const last = () => requests.at(-1) as (typeof requests)[number];

	/** The page asks every two seconds. */
	async function askForProgress() {
		await act(async () => void (await vi.advanceTimersByTimeAsync(2_500)));
	}
	/** Presses the button whose request to this path waits. Returns what answers that request. */
	async function pressAndWait(label: string, path: string) {
		let answer: (response: Response) => void = () => {};
		answers[path] = () => new Promise((resolve) => (answer = resolve));
		answers[WORK] = () =>
			Response.json({
				progress: { step: null, done: 0, total: 0, isWaiting: true, requests: 3 },
			});
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		await click(label);
		expect(last()[0]).toBe(path);
		await askForProgress();
		expect(text()).toContain(LIMIT);
		expect(button("Close")?.disabled).toBe(false);
		return async (response: Response) => {
			answer(response);
			await settle();
		};
	}
	const closeDialog = async () => {
		await act(async () => button("Close")?.click());
		expect(onClose).toHaveBeenCalledOnce();
		act(() => render(null, mount));
	};
	afterEach(() => void vi.useRealTimers());

	it.each([
		["opening the Team", INCLUDE, TEAM, () => Response.json(TEAM_VIEW)],
		["the Team's review", INCLUDE, `${TEAM}/preview`, () => Response.json(TEAM_PREVIEW)],
	])("sends nothing after closing during %s", async (_what, label, path, late) => {
		const answer = await pressAndWait(label, path);
		await closeDialog();
		expect(last()[1]?.aborted).toBe(true);

		await answer(late());
		expect(last()[0]).toBe(path);
		expect(showGlobalNotice).not.toHaveBeenCalled();
	});

	it("sends nothing after closing during the Team's save, not even the Space's review", async () => {
		await click(INCLUDE);
		const answer = await pressAndWait("Include in Team", `${TEAM}/commit`);
		await closeDialog();
		expect(last()[1]?.aborted).toBe(true);

		await answer(Response.json({ saved: true, ownEntriesDone: true, ownEntriesUnread: [] }));
		expect(last()[0]).toBe(`${TEAM}/commit`);
		expect(showGlobalNotice).toHaveBeenCalledExactlyOnceWith(UNKNOWN, "warning");
		expect(onSaved).toHaveBeenCalledOnce();
	});

	it("stops saying that it waits once the Team is saved and the Space is under review", async () => {
		await click(INCLUDE);
		const answer = await pressAndWait("Include in Team", `${TEAM}/commit`);
		answers[`${SPACE}/preview`] = () => new Promise(() => {});
		await answer(Response.json({ saved: true, ownEntriesDone: true, ownEntriesUnread: [] }));
		expect(last()[0]).toBe(`${SPACE}/preview`);
		expect(text()).toContain(INCLUDED);
		expect(text()).not.toContain(LIMIT);
		expect(button("Close")?.disabled).toBe(true);
	});

	it("can't be closed any more once the Team's save goes on", async () => {
		await click(INCLUDE);
		await pressAndWait("Include in Team", `${TEAM}/commit`);
		answers[WORK] = () =>
			Response.json({
				progress: { step: null, done: 0, total: 0, isWaiting: false, requests: 4 },
			});
		await askForProgress();
		expect(button("Close")?.disabled).toBe(true);
	});

	it("goes on to the Space as soon as the Team is saved, without reading the Team again", async () => {
		await click(INCLUDE);
		const before = requests.length;
		await click("Include in Team");
		expect(requests.slice(before).map(([path]) => path)).toEqual([
			`${TEAM}/commit`,
			`${SPACE}/preview`,
		]);
	});

	it("leaves no doubt about the Team when its save gives up, because nothing was saved", async () => {
		await click(INCLUDE);
		answers[`${TEAM}/commit`] = limited;
		await click("Include in Team");
		expect(alert()).toBe(LIMIT);
		await click("Back");
		expect(text()).toContain("Not reviewed in their Team");
		expect(text()).not.toContain("Couldn't confirm that");
	});

	it("keeps the Team's outcome while the Space's save waits and after it gives up", async () => {
		await click(INCLUDE);
		await click("Include in Team");
		const answer = await pressAndWait("Save access", `${SPACE}/commit`);
		expect(text()).toContain(INCLUDED);

		await answer(limited());
		expect(alert()).toBe(`${INCLUDED} For this Space: ${LIMIT}`);
	});

	it("keeps the Team's outcome when the Space's review gives up", async () => {
		await click(INCLUDE);
		answers[`${SPACE}/preview`] = limited;
		await click("Include in Team");
		expect(alert()).toBe(`${INCLUDED} For this Space: ${LIMIT}`);
	});

	it("sends nothing after closing during the Space's save", async () => {
		await click(INCLUDE);
		await click("Include in Team");
		await pressAndWait("Save access", `${SPACE}/commit`);
		await closeDialog();
		expect(last()).toMatchObject([`${SPACE}/commit`, { aborted: true }]);
		expect(showGlobalNotice).toHaveBeenCalledExactlyOnceWith(
			"Couldn't confirm that the change to Space Team code was saved. Check the Space on the Sharing tab.",
			"warning",
		);
		expect(onSaved).toHaveBeenCalledOnce();
	});
});
