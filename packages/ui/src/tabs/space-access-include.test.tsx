import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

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
const refusal = (detail: string) => Response.json({ detail }, { status: 409 });

let mount: HTMLDivElement;
let included: boolean;
let sent: Array<[string, Record<string, unknown>]>;
let answers: Record<string, () => Response | Promise<Response>>;
const onClose = vi.fn();

beforeEach(async () => {
	included = false;
	sent = [];
	onClose.mockReset();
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
			return answers[path]?.() ?? new Response("", { status: 404 });
		}),
	);
	mount = document.createElement("div");
	document.body.append(mount);
	const target = { groupId: "group-a", spaceId: "space-1", name: "Team code" };
	await act(async () => {
		render(<SpaceAccessDialog onClose={onClose} onSaved={vi.fn()} target={target} />, mount);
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
	const found = button(label);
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
			"Laptop (id-laptop) is included in Team Core (id-core). The change to this Space isn't saved yet.",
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
			"Laptop (id-laptop) is included in Team Core (id-core). The change to this Space isn't saved. Start again to review it.",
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

	it("can't be closed while the Team is being saved", async () => {
		await click(INCLUDE);
		let release = () => {};
		const saved = answers[`${TEAM}/commit`];
		answers[`${TEAM}/commit`] = async () => {
			await new Promise<void>((done) => {
				release = done;
			});
			return saved?.() ?? new Response("", { status: 500 });
		};
		await click("Include in Team");
		expect(button("Close")?.disabled).toBe(true);
		await act(async () => release());
		await settle();
		await settle();
		expect(button("Close")?.disabled).toBe(false);
	});
});
