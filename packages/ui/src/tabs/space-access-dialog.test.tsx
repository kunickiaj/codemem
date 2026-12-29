import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

import { SharingSpaces } from "./sharing-spaces";

const SPACE = { groupId: "group a", spaceId: "space-1", name: "Team code" };
const PATH = "/api/sync/space-access/group%20a/space-1";
const device = (deviceId: string, name: string, selected: boolean) => ({
	deviceId,
	name,
	shortId: `id-${deviceId}`,
	thisDevice: false,
	enabled: true,
	selected,
	keyChanged: false,
	ownershipChanged: false,
	hasAccess: selected,
	needsReview: false,
});
const ACCESS = {
	revision: 3,
	inventory: "keys-1",
	devices: [device("laptop", "Laptop", true), device("phone", "Phone", false)],
	teams: [],
	people: [],
};
/** No Team or person is chosen. */
const NOBODY = { teamIds: [], identityIds: [] };
const label = (name: string) => ({ name, shortId: `id-${name.toLowerCase()}` });
const PREVIEW = {
	revision: 3,
	digest: "digest-1",
	gains: [label("Phone")],
	loses: [label("Laptop")],
	losesForNow: [],
	becomesPermanent: [],
	deniedForGood: [label("Laptop")],
	withoutAccess: [],
	staysRemoved: [],
	refusedHere: [],
	coveredNow: [],
	stillOnTheirOwn: [],
	withoutOwnershipRecord: [],
	addedTeams: [],
	needsReview: [],
	checkedHere: true,
	warnings: [],
	needsUpgradeConfirmation: false,
	projects: ["garden", "orchard"],
	projectsDigest: "projects-1",
};

let mount: HTMLDivElement;
let sent: Array<[string, unknown]>;
let answers: Record<string, () => Response>;

beforeEach(() => {
	sent = [];
	answers = {
		"/api/sync/space-placement": () =>
			Response.json({ spaces: [], localLabel: "Only me", localProjects: [] }),
		"/api/sync/space-access": () => Response.json({ spaces: [SPACE] }),
		[PATH]: () => Response.json(ACCESS),
		[`${PATH}/preview`]: () => Response.json(PREVIEW),
		[`${PATH}/commit`]: () => Response.json({ revision: 4 }),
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
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

async function settle() {
	await act(async () => {
		await new Promise((done) => setTimeout(done, 0));
	});
}

async function click(label: string) {
	const button = [...mount.querySelectorAll("button")].find((item) => item.textContent === label);
	if (!button) throw new Error(`button missing: ${label}`);
	await act(async () => {
		button.click();
	});
	await settle();
}

async function open() {
	await act(async () => {
		render(<SharingSpaces />, mount);
	});
	await settle();
	await click("Change access");
}

const checkbox = (name: string) => {
	const label = [...mount.querySelectorAll("label")].find((item) =>
		item.textContent?.startsWith(name),
	);
	const input = label?.querySelector("input");
	if (!input) throw new Error(`checkbox missing: ${name}`);
	return input;
};

async function choosePhoneInsteadOfLaptop() {
	await open();
	await act(async () => {
		checkbox("Laptop").click();
	});
	await act(async () => {
		checkbox("Phone").click();
	});
	await click("Review changes");
}

describe("changing who has access to a Space", () => {
	it("offers no change when this device can't make one", async () => {
		answers["/api/sync/space-access"] = () => Response.json({ spaces: [] });
		await act(async () => {
			render(<SharingSpaces />, mount);
		});
		await settle();
		expect(mount.textContent).not.toContain("Change access");
	});

	it("lists a Space that this device isn't in", async () => {
		await open();
		expect(mount.textContent).toContain("Spaces this device isn't in");
		expect(mount.textContent).toContain("Access to Team code");
		expect([checkbox("Laptop").checked, checkbox("Phone").checked]).toEqual([true, false]);
	});

	it("reviews the chosen devices, says what is permanent, and saves the reviewed change", async () => {
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Gains accessPhoneid-phone");
		expect(mount.textContent).toContain(
			"Loses access for goodAdding one of these again won't give it access back.Laptopid-laptop",
		);
		expect(mount.textContent).toContain("Can't be given access to this Space againLaptopid-laptop");
		expect(sent).toEqual([
			[
				`${PATH}/preview`,
				{
					revision: 3,
					inventory: "keys-1",
					deviceIds: ["phone"],
					removeOldEntries: [],
					...NOBODY,
				},
			],
		]);
		expect(mount.textContent).not.toContain("Access saved.");

		await click("Save access");

		expect(sent[1]).toEqual([
			`${PATH}/commit`,
			{
				revision: 3,
				inventory: "keys-1",
				deviceIds: ["phone"],
				removeOldEntries: [],
				...NOBODY,
				digest: "digest-1",
				projectsDigest: "projects-1",
				adminDevicesUpgraded: false,
			},
		]);
		expect(mount.textContent).toContain("Access saved.");
	});

	it("waits for the admin to confirm that admin devices are updated", async () => {
		answers[`${PATH}/preview`] = () =>
			Response.json({ ...PREVIEW, needsUpgradeConfirmation: true, warnings: ["Update first."] });
		await choosePhoneInsteadOfLaptop();
		const save = [...mount.querySelectorAll("button")].find((b) => b.textContent === "Save access");
		expect(save?.disabled).toBe(true);
		expect(mount.textContent).toContain("Update first.");
		await act(async () => {
			checkbox("Every admin device").click();
		});
		await click("Save access");
		expect(sent[1]?.[1]).toMatchObject({ adminDevicesUpgraded: true });
	});

	it.each([
		["a page from a proxy", () => new Response("<html></html>", { status: 200 })],
		["an empty success", () => new Response(null, { status: 204 })],
		["another revision", () => Response.json({ revision: 9 })],
	])("doesn't say it saved after %s", async (_name, answer) => {
		answers[`${PATH}/commit`] = answer;
		await choosePhoneInsteadOfLaptop();
		await click("Save access");
		expect(mount.textContent).toContain("Couldn't confirm the change.");
		expect(mount.textContent).not.toContain("Access saved.");
	});

	it("offers no save while this device refuses one of the devices", async () => {
		answers[`${PATH}/preview`] = () =>
			Response.json({ ...PREVIEW, refusedHere: [label("Phone")], checkedHere: false });
		await choosePhoneInsteadOfLaptop();
		const save = [...mount.querySelectorAll("button")].find((b) => b.textContent === "Save access");
		expect(save?.disabled).toBe(true);
		expect(mount.textContent).toContain("This device refuses to give access toPhoneid-phone");
		expect(mount.textContent).toContain("has no sharing records");
	});

	it("names devices whose key changed, and those that stay removed", async () => {
		const changed = { ...device("laptop", "Laptop", false), keyChanged: true };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [changed] });
		answers[`${PATH}/preview`] = () =>
			Response.json({ ...PREVIEW, staysRemoved: [label("Tablet")] });
		await open();
		expect(mount.textContent).toContain("Key changed.");
		const reviewButton = [...mount.querySelectorAll("button")].find(
			(item) => item.textContent === "Review changes",
		);
		expect(reviewButton?.disabled).toBe(true);
		await act(async () => {
			checkbox("Remove the old entry").click();
		});
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: [], removeOldEntries: ["laptop"] });
		expect(mount.textContent).toContain("Removed earlier, and still without accessTabletid-tablet");
	});

	it.each([
		["the server's reason", () => Response.json({ detail: "It changed." }, { status: 409 })],
		["that it couldn't confirm", () => new Response("", { status: 502 })],
	])("shows %s when saving fails, and never says it saved", async (name, answer) => {
		answers[`${PATH}/commit`] = answer;
		await choosePhoneInsteadOfLaptop();
		await click("Save access");
		const shown = name === "the server's reason" ? "It changed." : "Couldn't confirm the change.";
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(shown);
		expect(mount.textContent).not.toContain("Access saved.");
		await click("Start again");
		expect(checkbox("Laptop").checked).toBe(true);
	});
});

const projectLines = () =>
	[...mount.querySelectorAll(".space-access-project")].map((item) => item.textContent);
const UNCHECKED = "the Projects filed in this Space weren't checked.";

describe("the Projects filed in a Space, before saving its access", () => {
	const answerWith = (projects: unknown) => {
		answers[`${PATH}/preview`] = () => Response.json({ ...PREVIEW, projects });
	};

	it("lists each Project on its own line, in quotes", async () => {
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Projects filed in this Space");
		expect(projectLines()).toEqual(['"garden"', '"orchard"']);
		expect(mount.textContent).not.toContain(UNCHECKED);
	});

	it("escapes what could make a name read as another one, or as two", async () => {
		answerWith([
			'garden", "orchard',
			"garden\norchard",
			"\u202edrahcro",
			"two\u00a0words",
			"a\u{e0041}",
		]);
		await choosePhoneInsteadOfLaptop();
		expect(projectLines()).toEqual([
			'"garden\\", \\"orchard"',
			'"garden\\norchard"',
			'"\\u202edrahcro"',
			'"two\\u00a0words"',
			'"a\\udb40\\udc41"',
		]);
	});

	it("shows a character that renders as nothing, so that two names differ", async () => {
		answerWith(["garden", "garden\u034f", "garden\ufe0f", "garden\u3164"]);
		await choosePhoneInsteadOfLaptop();
		expect(projectLines()).toEqual([
			'"garden"',
			'"garden\\u034f"',
			'"garden\\ufe0f"',
			'"garden\\u3164"',
		]);
	});

	it("says when no Projects are filed", async () => {
		answerWith([]);
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("No Projects are filed in this Space.");
		expect(mount.textContent).not.toContain(UNCHECKED);
	});

	it("says once that an older coordinator didn't check them", async () => {
		answerWith(null);
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent?.split(UNCHECKED)).toHaveLength(2);
		expect(mount.textContent).not.toContain("No Projects are filed");
		await click("Save access");
		expect(mount.textContent).toContain("Access saved.");
	});

	it.each([
		["no Project list", { projects: undefined }],
		["a list of something else", { projects: [{ name: "garden" }] }],
		["no digest of the list", { projectsDigest: undefined }],
	])("offers no save for a preview with %s", async (_name, fields) => {
		answers[`${PATH}/preview`] = () => Response.json({ ...PREVIEW, ...fields });
		await choosePhoneInsteadOfLaptop();
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
			"Couldn't review the change.",
		);
		expect(mount.textContent).not.toContain("Save access");
	});
});

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((item) => item.textContent === label);
const alertText = () => mount.querySelector('[role="alert"]')?.textContent;

/** Clicks, then lets `ms` pass while nothing more arrives. */
async function clickAndWait(label: string, ms: number) {
	vi.useFakeTimers();
	await act(async () => {
		button(label)?.click();
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

const stalled = {
	"no answer": () => new Promise<Response>(() => {}) as unknown as Response,
	"an answer whose body never ends": () => new Response(new ReadableStream({ start() {} })),
};

describe("a request about Space access that stalls", () => {
	afterEach(() => vi.useRealTimers());

	it.each(Object.entries(stalled))("ends a save with %s as unconfirmed", async (_name, answer) => {
		answers[`${PATH}/commit`] = answer;
		await choosePhoneInsteadOfLaptop();
		await clickAndWait("Save access", 90_000);
		expect(alertText()).toContain("Couldn't confirm the change.");
		expect(mount.textContent).not.toContain("Access saved.");
		expect(mount.textContent).not.toContain("Nothing was saved");
		expect(mount.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.disabled).toBe(false);
	});

	it("waits for a save longer than the server waits for the coordinator", async () => {
		answers[`${PATH}/commit`] = stalled["no answer"];
		await choosePhoneInsteadOfLaptop();
		await clickAndWait("Save access", 75_000);
		expect(button("Saving…")).toBeDefined();
	});

	it.each(Object.entries(stalled))("ends a review with %s", async (_name, answer) => {
		answers[`${PATH}/preview`] = answer;
		await open();
		await act(async () => {
			checkbox("Phone").click();
		});
		await clickAndWait("Review changes", 45_000);
		expect(alertText()).toContain("Couldn't review the change. Nothing was saved.");
	});
});

describe("a device whose ownership record changed", () => {
	it("is named, and needs a choice before the review", async () => {
		const changed = { ...device("laptop", "Laptop", false), ownershipChanged: true };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [changed] });
		await open();
		expect(mount.textContent).toContain("Ownership record changed.");
		expect(mount.textContent).not.toContain("Key changed.");
		expect(button("Review changes")?.disabled).toBe(true);
		await act(async () => {
			checkbox("Remove the old entry").click();
		});
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: [], removeOldEntries: ["laptop"] });
	});
});

describe("sharing a Space with a Team or a person", () => {
	const team = { teamId: "team-a", name: "Core", shortId: "team-a", selected: true };
	const person = { identityId: "ada", name: "Ada", shortId: "ada", selected: false };
	const withPeople = { ...ACCESS, teams: [team], people: [person] };

	it("sends the chosen Teams and people, and says what they change", async () => {
		answers[PATH] = () => Response.json(withPeople);
		answers[`${PATH}/preview`] = () =>
			Response.json({
				...PREVIEW,
				coveredNow: [label("Laptop")],
				withoutOwnershipRecord: [label("Tablet")],
				addedTeams: [
					{ ...label("Core"), people: [label("Ada")], takesReviewedOnly: true },
					{ name: "Core", shortId: "second", people: [label("Bo")], takesReviewedOnly: false },
				],
			});
		await open();
		expect([checkbox("Core").checked, checkbox("Ada").checked]).toEqual([true, false]);
		expect(mount.textContent).toContain("clears the devices it covers that were selected before.");
		for (const name of ["Core", "Ada"]) await act(async () => checkbox(name).click());
		await click("Review changes");

		expect(sent[0]?.[1]).toMatchObject({ teamIds: [], identityIds: ["ada"] });
		expect(mount.textContent).toContain(
			"People in the TeamCoreid-coreA new device of these people gets access once",
		);
		expect(mount.textContent).toContain("People in the TeamCoresecondA new device");
		expect(mount.textContent).toContain("comes from the Team or person.Laptop");
		expect(mount.textContent).toContain("They keep their own access.Tablet");
		await click("Save access");
		expect(sent[1]?.[1]).toMatchObject({ teamIds: [], identityIds: ["ada"] });
	});

	it("offers no save while a device waits for a review in its Team", async () => {
		answers[`${PATH}/preview`] = () =>
			Response.json({
				...PREVIEW,
				needsReview: [{ ...label("Laptop"), deviceId: "laptop", team: label("Core") }],
			});
		await choosePhoneInsteadOfLaptop();
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
			"Laptopid-laptopTeamCoreid-core",
		);
		expect(mount.textContent).not.toContain("Loses access for good");
		expect(button("Save access")?.disabled).toBe(true);
	});

	it("can take out a device that has access without an entry of its own", async () => {
		const waiting = { ...device("laptop", "Laptop", false), hasAccess: true, needsReview: true };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [waiting] });
		await open();
		expect(mount.textContent).toContain("Nobody has reviewed this device in its Team.");
		await act(async () => checkbox("Take this device out").click());
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: [], removeOldEntries: ["laptop"] });
	});
});

describe("a device that a newly added Team hasn't reviewed", () => {
	const team = { teamId: "team-a", name: "Core", shortId: "team-a", selected: false };
	beforeEach(() => {
		const laptop = { ...device("laptop", "Laptop", false), hasAccess: true };
		answers[PATH] = () => Response.json({ ...ACCESS, teams: [team], devices: [laptop] });
		answers[`${PATH}/preview`] = () => {
			const edit = sent.at(-1)?.[1] as { removeOldEntries: string[] };
			const isTakenOut = edit.removeOldEntries.includes("laptop");
			const waiting = { ...label("Laptop"), deviceId: "laptop", team: label("Core") };
			return Response.json({ ...PREVIEW, needsReview: isTakenOut ? [] : [waiting] });
		};
	});
	async function reviewWithTeam() {
		await open();
		expect(mount.textContent).not.toContain("Take this device out");
		await act(async () => checkbox("Core").click());
		await click("Review changes");
		await click("Back");
		await act(async () => checkbox("Take this device out").click());
	}

	it("can be taken out after the review names it, also after going back again", async () => {
		await reviewWithTeam();
		await click("Review changes");
		expect(sent.at(-1)?.[1]).toMatchObject({ teamIds: ["team-a"], removeOldEntries: ["laptop"] });
		expect(button("Save access")?.disabled).toBe(false);
		await click("Back");
		expect(checkbox("Take this device out").checked).toBe(true);
	});

	it("stays when the Team isn't added after all", async () => {
		await reviewWithTeam();
		await act(async () => checkbox("Core").click());
		expect(mount.textContent).not.toContain("Take this device out");
		await click("Review changes");
		expect(sent.at(-1)?.[1]).toMatchObject({ teamIds: [], removeOldEntries: [] });
	});
});

describe("what a change to access takes away", () => {
	it("lists losses for good, losses a Team can undo, and earlier losses apart", async () => {
		answers[`${PATH}/preview`] = () =>
			Response.json({
				...PREVIEW,
				losesForNow: [label("Tablet")],
				becomesPermanent: [label("Desktop")],
			});
		await choosePhoneInsteadOfLaptop();
		const under = (title: string) =>
			[...mount.querySelectorAll("strong")].find((node) => node.textContent === title)
				?.parentElement?.textContent;
		expect(under("Loses access for good")).toContain("Laptop");
		expect(under("Loses access because of a Team")).toContain("Tablet");
		expect(under("Can't get this Space back after saving")).toContain("Desktop");
	});
});
