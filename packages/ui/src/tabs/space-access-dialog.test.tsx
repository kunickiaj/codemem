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
	lostAccess: false,
	needsReview: false,
});
const ACCESS = {
	revision: 3,
	inventory: "keys-1",
	devices: [device("laptop", "Laptop", true), device("phone", "Phone", false)],
	teams: [],
	people: [],
};
/** No Team or person is chosen, and no lost device is added back. */
const NOBODY = { teamIds: [], identityIds: [], addBack: [], keepDirect: [] };
const label = (name: string) => ({ name, shortId: `id-${name.toLowerCase()}` });
const PREVIEW = {
	revision: 3,
	digest: "digest-1",
	gains: [label("Phone")],
	loses: [label("Laptop")],
	returning: [],
	deniedForGood: [label("Laptop")],
	withoutAccess: [],
	staysRemoved: [],
	refusedHere: [],
	coveredNow: [],
	keptDirect: [],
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
	const button = [...mount.querySelectorAll("button")].find(
		(item) => item.textContent === label || item.getAttribute("aria-label") === label,
	);
	if (!button) throw new Error(`button missing: ${label}`);
	await act(async () => {
		button.click();
	});
	await settle();
}

async function open(onInvite?: () => void) {
	await act(async () => {
		render(<SharingSpaces onInvite={onInvite} />, mount);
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

describe("adding people to a Space", () => {
	it("identifies the person in the picker and review when someone with the same name has access", async () => {
		answers[PATH] = () =>
			Response.json({
				...ACCESS,
				people: [
					{ name: "Alex", shortId: "alex-a", identityId: "alex-already-shared", selected: true },
					{ name: "Alex", shortId: "alex-b", identityId: "alex-new-share", selected: false },
				],
			});
		await open(vi.fn());
		await click("Add people");
		await click("Add Alex (alex-b)");

		expect(mount.querySelector("h3 code")?.textContent).toBe("alex-b");
		expect(sent[0]?.[1]).toMatchObject({
			identityIds: ["alex-already-shared", "alex-new-share"],
		});
	});

	it("adds a known person through the Space preview and reviewed save", async () => {
		answers[PATH] = () =>
			Response.json({
				...ACCESS,
				people: [{ ...label("Grace"), identityId: "grace", selected: false }],
			});
		await open(vi.fn());
		await click("Add people");
		await click("Add");
		expect(mount.textContent).toContain("Add Grace (id-grace) to this Space");
		expect(sent).toEqual([
			[
				`${PATH}/preview`,
				expect.objectContaining({ identityIds: ["grace"], deviceIds: ["laptop"] }),
			],
		]);

		await click("Save access");

		expect(sent[1]).toEqual([
			`${PATH}/commit`,
			expect.objectContaining({
				identityIds: ["grace"],
				digest: PREVIEW.digest,
				projectsDigest: PREVIEW.projectsDigest,
			}),
		]);
	});

	it("opens the invitation fallback from a Space without writing access", async () => {
		const onInvite = vi.fn();
		await open(onInvite);
		await click("Add people");
		expect(mount.textContent).toContain("No matching people.");
		expect(mount.textContent).toContain("An invitation is for a Team.");
		await click("Invite a teammate");
		expect(onInvite).toHaveBeenCalledOnce();
		expect(mount.textContent).not.toContain("Access to Team code");
		expect(sent).toEqual([]);
	});

	it("blocks a known-person save when the Space preview refuses their device", async () => {
		answers[PATH] = () =>
			Response.json({
				...ACCESS,
				people: [{ ...label("Grace"), identityId: "grace", selected: false }],
			});
		answers[`${PATH}/preview`] = () => Response.json({ ...PREVIEW, refusedHere: [label("Phone")] });
		await open(vi.fn());
		await click("Add people");
		await click("Add Grace");
		await click("Save access");

		expect(mount.textContent).toContain("This device refuses to give access to");
		expect(sent.map(([path]) => path)).toEqual([`${PATH}/preview`]);
	});
});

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

	it("reviews the chosen devices and saves the reviewed change", async () => {
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Gets accessPhoneid-phone");
		expect(mount.textContent).toContain("Loses accessLaptopid-laptop");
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
			checkbox("Remove outdated access").click();
		});
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: [], removeOldEntries: ["laptop"] });
		expect(mount.textContent).toContain(
			"To give one access again, go back and select it, or choose Give access again if it is already selected.Tabletid-tablet",
		);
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

const saveDisabled = () =>
	[...mount.querySelectorAll("button")].find((b) => b.textContent === "Save access")?.disabled;
const previewing = (invitations: unknown) => {
	answers[`${PATH}/preview`] = () => Response.json({ ...PREVIEW, invitations });
};
const checked = (cancelled: number, { mayBeOthers = false } = {}) => ({
	checked: true,
	cancelled,
	mayBeOthers,
});

const listed = () => [...mount.querySelectorAll(".team-email-address")].map((i) => i.textContent);
const cancels = (addresses: unknown, cancelled = 3) => ({ ...checked(cancelled), addresses });

describe("the email invitations after a save whose answer was lost", () => {
	const savedWithoutAnswer = async (invitations: unknown) => {
		previewing(invitations);
		answers[`${PATH}/commit`] = () => Response.json({ revision: 4, withoutAnswer: true });
		await choosePhoneInsteadOfLaptop();
		await click("Save access");
		expect(mount.textContent).toContain("Access saved.");
		expect(sent.filter(([path]) => path.endsWith("/commit"))).toHaveLength(1);
	};

	it.each([
		[
			["a@example.test"],
			"The invitation to this Space for this address may have been cancelled. Send it again",
		],
		[
			["a@example.test", "b@example.test"],
			"Invitations to this Space for these addresses may have been cancelled. Send them again",
		],
	])("keeps the reviewed addresses after a lost answer (%j)", async (addresses, said) => {
		await savedWithoutAnswer(cancels(addresses, addresses.length));
		expect(mount.textContent).toContain(said);
		expect(mount.textContent).toContain(
			"Invitations created after your review may have been cancelled too.",
		);
		expect(listed()).toEqual(addresses);
		expect(mount.textContent).not.toContain("Cancelled ");
		expect(mount.textContent).not.toContain("other people");
	});

	it("says after a lost answer that some of the addresses may be other people's", async () => {
		await savedWithoutAnswer({ ...cancels(["a@example.test"], 1), mayBeOthers: true });
		expect(mount.textContent).toContain("so some of these may be for other people.");
	});

	it.each([
		[checked(2), "2 pending email invitations to this Space may have been cancelled."],
		[{ checked: false, mayBeOthers: false }, "Pending ones to this Space may stay open."],
	])("warns after a lost answer without addresses to list (%j)", async (invitations, said) => {
		await savedWithoutAnswer(invitations);
		expect(mount.textContent).toContain(said);
		expect(listed()).toEqual([]);
	});

	it("warns of newer invitations after a lost answer when the review listed none", async () => {
		await savedWithoutAnswer({ ...cancels([], 0), mayBeOthers: true });
		expect(mount.textContent).toContain(
			"Invitations created after your review may have been cancelled.",
		);
		expect(listed()).toEqual([]);
	});

	it("says nothing after a lost answer when the save takes nobody out", async () => {
		await savedWithoutAnswer(null);
		expect(mount.textContent).not.toMatch(/invitation/i);
		expect(mount.querySelector("ul")).toBeNull();
	});
});

describe("the email invitations that saving Space access cancels", () => {
	it("says how many before the save and after it", async () => {
		previewing(checked(2));
		answers[`${PATH}/commit`] = () => Response.json({ revision: 4, invitations: checked(2) });
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Saving cancels 2 pending email invitations");
		expect(mount.textContent).not.toContain("Send those again");
		await click("Save access");
		expect(mount.textContent).toContain(
			"Access saved. Cancelled 2 pending email invitations to this Space.",
		);
	});

	it("lists the addresses before the save, and keeps those that it cancelled", async () => {
		previewing(cancels(["a@example.test", "b@example.test", "c@example.test"]));
		answers[`${PATH}/commit`] = () =>
			Response.json({
				revision: 4,
				invitations: cancels(["a@example.test", "a@example.test", "d\u202e@example.test"]),
			});
		await choosePhoneInsteadOfLaptop();
		expect(listed()).toEqual(["a@example.test", "b@example.test", "c@example.test"]);
		await click("Save access");
		expect(listed()).toEqual(["a@example.test", "d\\u{202e}@example.test"]);
		expect(mount.textContent).not.toContain("couldn't list");
	});

	it.each([
		[["a@example.test", "b@example.test"], "codemem couldn't list the address of 1 of them."],
		[[], "codemem couldn't list the addresses of 3 of them."],
	])("says how many addresses it couldn't list (%j)", async (addresses, said) => {
		previewing(cancels(addresses));
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain(said);
	});

	it.each([
		["more addresses than invitations", ["a@b.test", "c@d.test"]],
		["something that isn't a list of addresses", [1]],
	])("shows no review with %s", async (_name, addresses) => {
		previewing(cancels(addresses, 1));
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Couldn't review the change.");
		expect(listed()).toEqual([]);
	});

	it("says when some may have been meant for other people", async () => {
		previewing(checked(1, { mayBeOthers: true }));
		answers[`${PATH}/commit`] = () =>
			Response.json({ revision: 4, invitations: checked(1, { mayBeOthers: true }) });
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Saving cancels 1 pending email invitation to");
		expect(mount.textContent).toContain("may be for other people. Send those again.");
		await click("Save access");
		expect(mount.textContent).toContain("may have been for other people. Send those again.");
	});

	it.each([
		["a change that takes nobody out", null],
		["no invitation to cancel", checked(0, { mayBeOthers: true })],
	])("says nothing for %s", async (_name, invitations) => {
		previewing(invitations);
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).not.toContain("invitation");
		expect(saveDisabled()).toBe(false);
	});

	it("warns that unchecked invitations may stay open, and still offers the save", async () => {
		previewing({ checked: false, mayBeOthers: false });
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Pending ones to this Space may stay open.");
		expect(saveDisabled()).toBe(false);
	});

	it("offers no save when the coordinator would refuse it unchecked", async () => {
		previewing({ checked: false, mayBeOthers: true });
		await choosePhoneInsteadOfLaptop();
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
			"This change can't be saved.",
		);
		expect(saveDisabled()).toBe(true);
		await click("Back");
		expect(checkbox("Phone").checked).toBe(true);
	});
});

const projectLines = () =>
	[...mount.querySelectorAll(".space-access-project")].map((item) => item.textContent);
const UNCHECKED = "the Projects in this Space weren't checked.";

describe("the Projects filed in a Space, before saving its access", () => {
	const answerWith = (projects: unknown) => {
		answers[`${PATH}/preview`] = () => Response.json({ ...PREVIEW, projects });
	};

	it("lists each Project on its own line, in quotes", async () => {
		await choosePhoneInsteadOfLaptop();
		expect(mount.textContent).toContain("Projects in this Space");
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
		expect(mount.textContent).toContain("No Projects in this Space.");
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
		expect(mount.textContent).toContain("Sign-in changed.");
		expect(mount.textContent).not.toContain("Key changed.");
		expect(button("Review changes")?.disabled).toBe(true);
		await act(async () => {
			checkbox("Remove outdated access").click();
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
				coveredNow: [{ ...label("Laptop"), deviceId: "laptop" }],
				withoutOwnershipRecord: [label("Tablet")],
				addedTeams: [
					{ ...label("Core"), people: [label("Ada")], takesReviewedOnly: true },
					{ name: "Core", shortId: "second", people: [label("Bo")], takesReviewedOnly: false },
				],
			});
		await open();
		expect([checkbox("Core").checked, checkbox("Ada").checked]).toEqual([true, false]);
		expect(mount.textContent).toContain("unless you keep it in the review.");
		for (const name of ["Core", "Ada"]) await act(async () => checkbox(name).click());
		await click("Review changes");

		expect(sent[0]?.[1]).toMatchObject({ teamIds: [], identityIds: ["ada"] });
		expect(mount.textContent).toContain(
			"People in the TeamCoreid-coreNew devices of these people get access once",
		);
		expect(mount.textContent).toContain("People in the TeamCoresecondNew devices");
		expect(mount.textContent).toContain("Laptopid-laptopKeep direct access");
		expect(mount.textContent).toContain("They keep their direct access.Tablet");
		await click("Save access");
		expect(sent[1]?.[1]).toMatchObject({ teamIds: [], identityIds: ["ada"] });
	});

	it("offers no save while a device waits for a review in its Team", async () => {
		answers[`${PATH}/preview`] = () =>
			Response.json({
				...PREVIEW,
				needsReview: [
					{ ...label("Laptop"), deviceId: "laptop", team: { ...label("Core"), teamId: "core" } },
				],
			});
		await choosePhoneInsteadOfLaptop();
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
			"Laptopid-laptopTeamCoreid-core",
		);
		expect(mount.textContent).not.toContain("Loses access");
		expect(button("Save access")?.disabled).toBe(true);
	});

	it("can take out a device that has access without an entry of its own", async () => {
		const waiting = { ...device("laptop", "Laptop", false), hasAccess: true, needsReview: true };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [waiting] });
		await open();
		expect(mount.textContent).toContain("Not reviewed in its Team.");
		await act(async () => checkbox("Remove from this Space").click());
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
			const waiting = {
				...label("Laptop"),
				deviceId: "laptop",
				team: { ...label("Core"), teamId: "core" },
			};
			return Response.json({ ...PREVIEW, needsReview: isTakenOut ? [] : [waiting] });
		};
	});
	async function reviewWithTeam() {
		await open();
		expect(mount.textContent).not.toContain("Remove from this Space");
		await act(async () => checkbox("Core").click());
		await click("Review changes");
		await click("Back");
		await act(async () => checkbox("Remove from this Space").click());
	}

	it("can be taken out after the review names it, also after going back again", async () => {
		await reviewWithTeam();
		await click("Review changes");
		expect(sent.at(-1)?.[1]).toMatchObject({ teamIds: ["team-a"], removeOldEntries: ["laptop"] });
		expect(button("Save access")?.disabled).toBe(false);
		await click("Back");
		expect(checkbox("Remove from this Space").checked).toBe(true);
	});

	it("stays when the Team isn't added after all", async () => {
		await reviewWithTeam();
		await act(async () => checkbox("Core").click());
		expect(mount.textContent).not.toContain("Remove from this Space");
		await click("Review changes");
		expect(sent.at(-1)?.[1]).toMatchObject({ teamIds: [], removeOldEntries: [] });
	});
});

describe("a device that lost access", () => {
	const ended = { ...device("laptop", "Laptop", true), hasAccess: false, lostAccess: true };
	const back = {
		...label("Laptop"),
		person: label("Ada"),
		endedAt: "then",
		reasons: [{ text: "a Team excluded it", team: label("Core") }],
		removal: { removedAt: "Monday", liftedAt: "Tuesday" },
		teamRemovals: [{ team: label("Garden"), person: label("Ada"), removedAt: "Sunday" }],
		keyFingerprint: "key-now",
		earlierKeyFingerprint: "key-then",
	};

	it("gets it again only when the admin says so, and the review shows what is on record", async () => {
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [ended] });
		answers[`${PATH}/preview`] = () =>
			Response.json({ ...PREVIEW, gains: [], loses: [], returning: [back] });
		await open();
		expect(mount.textContent).toContain("Lost access");
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: ["laptop"], addBack: [] });
		await click("Back");
		await act(async () => checkbox("Give access again").click());
		await click("Review changes");
		expect(sent[1]?.[1]).toMatchObject({ deviceIds: ["laptop"], addBack: ["laptop"] });

		expect(mount.textContent).toContain(
			"Gets access againThey get the whole Space, including earlier memories.Laptopid-laptopAda (id-ada)",
		);
		expect(mount.textContent).toContain("Lost access then: a Team excluded it (Core (id-core)).");
		expect(mount.textContent).toContain("Removed from the group Monday, back since Tuesday.");
		expect(mount.textContent).toContain(
			"Ada (id-ada) was removed from Team Garden (id-garden) Sunday, and stays out of it.",
		);
		expect(mount.textContent).toContain("New key key-now. Earlier key key-then.");
		expect(mount.textContent).not.toContain("No access changes.");
	});

	it.each([
		["key-now", "Key key-now"],
		[null, "Key key-now. The key it had before isn't on record."],
	])("shows its key when the earlier one was %s", async (earlierKeyFingerprint, text) => {
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [ended] });
		answers[`${PATH}/preview`] = () =>
			Response.json({ ...PREVIEW, returning: [{ ...back, earlierKeyFingerprint }] });
		await open();
		await click("Review changes");
		const lines = [...mount.querySelectorAll("p")].map(({ textContent }) => textContent);
		expect(lines).toContain(text);
	});

	it("shows hidden characters in every name, and keeps each name apart from its ID", async () => {
		const odd = (name: string) => ({ name, shortId: "id" });
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [ended] });
		answers[`${PATH}/preview`] = () =>
			Response.json({
				...PREVIEW,
				gains: [odd("Pho\u200bne")],
				returning: [
					{
						...back,
						...odd("Lap\u200btop"),
						person: odd("Ada\u202e"),
						reasons: [{ text: "a Team excluded it", team: odd("Co\u00adre") }],
						teamRemovals: [
							{ team: odd("Gar\u2066den"), person: odd("B\u00a0b"), removedAt: "then" },
						],
					},
				],
			});
		await open();
		await click("Review changes");
		const names = [...mount.querySelectorAll("bdi")].map(({ textContent }) => textContent);
		expect(names).toEqual(
			expect.arrayContaining([
				"Pho\\u{200b}ne",
				"Lap\\u{200b}top",
				"Ada\\u{202e}",
				"Co\\u{ad}re",
				"Gar\\u{2066}den",
				"B\\u{a0}b",
			]),
		);
	});

	it("names the device in the control that gives it access again", async () => {
		const second = { ...ended, deviceId: "tablet", name: "Tablet", shortId: "id-tablet" };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [ended, second] });
		await open();
		const labels = [...mount.querySelectorAll("input")].map((input) => input.ariaLabel);
		expect(labels).toContain("Give access again: Laptop (id-laptop)");
		expect(labels).toContain("Give access again: Tablet (id-tablet)");
	});

	it("isn't added back once it is unselected, and a turned off one can't be", async () => {
		const off = { ...ended, deviceId: "tablet", name: "Tablet", enabled: false };
		answers[PATH] = () => Response.json({ ...ACCESS, devices: [ended, off] });
		await open();
		await act(async () => checkbox("Give access again").click());
		await act(async () => checkbox("Laptop").click());
		expect(mount.textContent).not.toContain("Give access again");
		await click("Review changes");
		expect(sent[0]?.[1]).toMatchObject({ deviceIds: ["tablet"], addBack: [] });
	});
});
