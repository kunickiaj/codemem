import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ notice: vi.fn(), close: () => {} }));
vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({
		children,
		onOpenChange,
	}: {
		children: preact.ComponentChildren;
		onOpenChange: (open: boolean) => void;
	}) => {
		mocks.close = () => onOpenChange(false);
		return <div data-dialog>{children}</div>;
	},
}));
vi.mock("../lib/notice", () => ({ showGlobalNotice: mocks.notice }));

import type { Follow } from "../lib/api/admin-work";
import {
	type ManagedSpace,
	type SpaceAccess,
	SpaceAccessError,
	type SpaceAccessPreview,
} from "../lib/api/space-access";
import { ShareSpacesDialog } from "./share-spaces-dialog";
import { SharingSpaces } from "./sharing-spaces";

const space = (name: string, groupId = "group") => ({ groupId, spaceId: `id-${name}`, name });
const [SITE, APP, DOCS] = [space("Site"), space("App"), space("Docs")];
const label = (name: string) => ({ name, shortId: `s-${name}` });
const TEAM = { ...label("Design"), teamId: "team-1", selected: false };
const refusal = (code: string, message: string) =>
	new SpaceAccessError(message, undefined, `space_access_${code}`);
const CHANGED = refusal("changed", "Access to this Space changed.");

/** What the coordinator holds: the laptop has direct access to every Space. */
let access: Record<string, Partial<SpaceAccess>>;
let previews: Record<string, Partial<SpaceAccessPreview> | Error>;
const calls = { load: vi.fn(), preview: vi.fn(), commit: vi.fn() };
const onSaved = vi.fn();
const onClose = vi.fn();
let mount: HTMLDivElement;

beforeEach(() => {
	access = {};
	previews = {};
	const device = { ...label("Laptop"), deviceId: "laptop", selected: true, hasAccess: true };
	calls.load.mockReset().mockImplementation(async ({ name }: ManagedSpace) => ({
		revision: 3,
		inventory: `keys-${name}`,
		devices: [device],
		teams: [TEAM],
		people: [{ ...label("Ben"), identityId: "ben", selected: true }],
		...access[name],
	}));
	calls.preview.mockReset().mockImplementation(async ({ name }: ManagedSpace) => {
		const own = previews[name];
		if (own instanceof Error) throw own;
		const empty = ["loses", "returning", "deniedForGood", "withoutAccess", "staysRemoved"];
		const more = ["refusedHere", "stillOnTheirOwn", "withoutOwnershipRecord", "needsReview"];
		return {
			...Object.fromEntries([...empty, ...more, "warnings", "keptDirect"].map((key) => [key, []])),
			revision: 3,
			digest: `digest-${name}`,
			projectsDigest: `projects-${name}`,
			gains: [label("Phone")],
			coveredNow: [{ ...label("Laptop"), deviceId: "laptop" }],
			addedTeams: [{ ...label("Design"), people: [label("Ana")], takesReviewedOnly: false }],
			checkedHere: true,
			needsUpgradeConfirmation: false,
			projects: [`project-${name}`],
			...own,
		};
	});
	calls.commit.mockReset().mockResolvedValue(undefined);
	mocks.notice.mockReset();
	onSaved.mockReset();
	onClose.mockReset();
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise((done) => setTimeout(done, 0)));
const buttons = () => [...mount.querySelectorAll("button")];
async function click(text: string) {
	const button = buttons().find((item) => item.textContent === text);
	if (!button) throw new Error(`button missing: ${text}`);
	await act(async () => button.click());
	await settle();
}
const hasButton = (text: string) => buttons().some((item) => item.textContent === text);
const field = (text: string) => {
	const found = [...mount.querySelectorAll("label")].find((item) =>
		item.textContent?.startsWith(text),
	);
	const input = found?.querySelector("input");
	if (!input) throw new Error(`field missing: ${text}`);
	return input;
};
async function toggle(...names: string[]) {
	for (const name of names) await act(async () => field(name).click());
}
const text = () => mount.textContent ?? "";
/** The part of the review about one Space. */
const section = (name: string) =>
	[...mount.querySelectorAll("section")].find(
		(item) => item.querySelector("h4")?.textContent === name,
	)?.textContent ?? "";
const committed = () => calls.commit.mock.calls.map(([{ name }]) => name);

async function open(spaces: ManagedSpace[] = [SITE, APP, DOCS]) {
	await act(async () => {
		render(
			<ShareSpacesDialog calls={calls} onClose={onClose} onSaved={onSaved} spaces={spaces} />,
			mount,
		);
	});
	await settle();
}
async function review(...names: string[]) {
	await open();
	await toggle(...names);
	await click("Review changes");
}

it("reviews each Space on its own, and saves each with its own review", async () => {
	await review("Site", "App");

	expect(section("Site")).toContain("project-Site");
	expect(section("App")).toContain("project-App");
	expect(text().match(/People in the Team/gu)).toHaveLength(1);
	expect(calls.commit).not.toHaveBeenCalled();

	await click("Share 2 Spaces");
	expect(calls.commit.mock.calls.map(([target, change]) => [target, change])).toEqual(
		[SITE, APP].map((target) => [
			target,
			{
				revision: 3,
				inventory: `keys-${target.name}`,
				deviceIds: ["laptop"],
				addBack: [],
				removeOldEntries: [],
				keepDirect: [],
				teamIds: ["team-1"],
				identityIds: ["ben"],
				digest: `digest-${target.name}`,
				projectsDigest: `projects-${target.name}`,
				adminDevicesUpgraded: false,
			},
		]),
	);
	expect(text()).toContain("SharedSiteApp");
	expect(onSaved).toHaveBeenCalledOnce();
	expect(hasButton("Review remaining Spaces")).toBe(false);
});

it("says that a covered device keeps access through the Team, and not that it loses access", async () => {
	await review("Site");
	expect(section("Site")).toContain("Keeps access, now through the TeamIf you stop sharing");
	expect(section("Site")).not.toContain("Loses access");
});

it("doesn't say that a covered device without access keeps it", async () => {
	const device = { ...label("Laptop"), deviceId: "laptop", selected: true, hasAccess: false };
	access.Site = { devices: [device] as SpaceAccess["devices"] };
	await review("Site");
	expect(section("Site")).not.toContain("Keeps access");
});

it("starts without a Space in which a device would lose access", async () => {
	previews.App = { loses: [label("Old desktop")] };
	await review("Site", "App");

	expect(section("App")).toContain("A device would lose access. To share this Space anyway");
	expect(field("App").checked).toBe(false);
	const reviewed = calls.preview.mock.calls.length;
	await toggle("App");
	expect(hasButton("Share 2 Spaces")).toBe(true);
	await toggle("App");
	await click("Share 1 Space");

	expect(calls.preview).toHaveBeenCalledTimes(reviewed);
	expect(committed()).toEqual(["Site"]);
	expect(text()).toContain("Not includedApp: A device would lose access.");
});

it("saves another Space with the same review after the selection changed", async () => {
	await review("Site", "App", "Docs");
	await toggle("Site");
	await click("Share 2 Spaces");
	expect(calls.commit.mock.calls.map(([, { digest }]) => digest)).toEqual([
		"digest-App",
		"digest-Docs",
	]);
});

it.each([
	["this device refuses a device", { refusedHere: [label("Phone")] }],
	[
		"a device needs a review in its Team",
		{
			loses: [label("Tablet")],
			needsReview: [
				{ ...label("Tablet"), deviceId: "tablet", team: { ...label("Ops"), teamId: "team-2" } },
			],
		},
	],
])("can't select a Space while %s", async (_when, preview) => {
	previews.App = preview;
	await review("Site", "App");
	expect(section("App")).toContain("Can't share this Space:");
	expect(section("App")).not.toContain("Loses access");
	expect(section("App")).toContain("Sharing it would change:Gets access");
	expect(section("Site")).not.toContain("Sharing it would change:");
	expect(() => field("App")).toThrow("field missing");
	await click("Share 1 Space");
	expect(committed()).toEqual(["Site"]);
	expect(text()).toContain("Not includedApp: ");
});

it("offers no save when no Space is left", async () => {
	access.Site = { teams: [{ ...TEAM, selected: true }] };
	previews.App = refusal("refused", "Its owner has to sign in first.");
	await review("Site", "App");
	expect(section("Site")).toBe("SiteAlready shared with this Team.");
	expect(section("App")).toContain("Can't share this Space: Its owner has to sign in first.");
	expect(text()).toContain("No Space selected to share.");
	expect(buttons().map((button) => button.textContent)).not.toContainEqual(
		expect.stringMatching(/^Share \d/u),
	);
});

it("stops at a Space that isn't saved, and reviews only the remaining ones again", async () => {
	await review("Site", "App", "Docs");
	calls.commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(CHANGED);
	await click("Share 3 Spaces");
	expect(text()).toContain("SharedSiteNot sharedApp: Access to this Space changed.Not startedDocs");
	expect(committed()).toEqual(["Site", "App"]);

	calls.preview.mockClear();
	calls.commit.mockClear();
	await click("Review remaining Spaces");
	expect(calls.preview.mock.calls.map(([{ name }]) => name)).toEqual(["App", "Docs"]);
	expect(calls.commit).not.toHaveBeenCalled();
	await click("Share 2 Spaces");
	expect(committed()).toEqual(["App", "Docs"]);
});

it("doesn't start the next Space while it can't confirm one", async () => {
	await review("Site", "App");
	calls.commit.mockRejectedValueOnce(refusal("unavailable", "The coordinator is away."));
	await click("Share 2 Spaces");
	expect(text()).toContain(
		"May or may not be sharedSite: Couldn't confirm the change.Not startedApp",
	);
	expect(committed()).toEqual(["Site"]);
	expect(onSaved).toHaveBeenCalledOnce();
});

it("asks for a new review when the Team changed between two reviews", async () => {
	previews.App = {
		addedTeams: [{ ...label("Design"), people: [label("Eve")], takesReviewedOnly: false }],
	};
	await review("Site", "App");
	expect(text()).toContain("The Team changed while you were reviewing the Spaces.");
	await click("Back");
	expect(field("Site").checked).toBe(true);
});

it("ends the review when the coordinator doesn't answer", async () => {
	previews.App = refusal("unavailable", "The coordinator couldn't be reached. Try again.");
	await review("Site", "App", "Docs");
	expect(text()).toContain("The coordinator couldn't be reached. Try again.");
	expect(calls.preview).toHaveBeenCalledTimes(2);
	expect(hasButton("Share 1 Space")).toBe(false);
});

it("asks about the other admin devices once, for all Spaces", async () => {
	previews.App = { needsUpgradeConfirmation: true };
	await review("Site", "App");
	const share = () => buttons().find((button) => button.textContent === "Share 2 Spaces");
	expect(share()?.disabled).toBe(true);
	await toggle("Every admin device");
	await click("Share 2 Spaces");
	expect(calls.commit.mock.calls.map(([, change]) => change.adminDevicesUpgraded)).toEqual([
		true,
		true,
	]);
});

it("says what it knows when it closes while a save waits", async () => {
	await review("Site", "App", "Docs");
	calls.commit.mockResolvedValueOnce(undefined).mockImplementationOnce(
		(_space, _change, { onProgress }: Follow) =>
			new Promise(() => {
				onProgress?.({ step: null, done: 0, total: 0, isWaiting: false, requests: 1 });
				setTimeout(
					() => onProgress?.({ step: null, done: 0, total: 0, isWaiting: true, requests: 2 }),
					20,
				);
			}),
	);
	await click("Share 3 Spaces");
	expect(text()).toContain("Saving 2 of 3 Spaces");
	mocks.close();
	expect(onClose).not.toHaveBeenCalled();

	await act(async () => new Promise((done) => setTimeout(done, 30)));
	mocks.close();
	expect(onClose).toHaveBeenCalledOnce();
	expect(onSaved).toHaveBeenCalledOnce();
	expect(mocks.notice).toHaveBeenCalledWith(
		'Shared with the Team: "Site". Couldn\'t confirm: "App". Check the Space on the Sharing tab. Not started: "Docs".',
		"warning",
	);
});

it("shows the Teams of another group's Spaces after the group changes", async () => {
	await open([SITE, space("Far", "group-2")]);
	expect(text()).not.toContain("Far");
	const select = mount.querySelector("select");
	if (!select) throw new Error("group missing");
	await act(async () => {
		select.value = "group-2";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
	expect(text()).toContain("Far");
	expect(text()).not.toContain("Site");
	expect(calls.load.mock.lastCall?.[0]).toMatchObject({ groupId: "group-2" });
});

it.each([
	[1, false],
	[2, true],
])("offers it with %i Spaces: %s", async (count, isOffered) => {
	vi.stubGlobal("fetch", async (path: string) =>
		path.endsWith("/space-access")
			? Response.json({ spaces: [SITE, APP].slice(0, count) })
			: Response.json({ spaces: [], localLabel: "Only me", localProjects: [] }),
	);
	await act(async () => render(<SharingSpaces />, mount));
	await settle();
	expect(hasButton("Share Spaces with a Team")).toBe(isOffered);
});

it("does nothing more after it closed while a save waited", async () => {
	await review("Site", "App");
	calls.commit.mockImplementationOnce(
		(_space, _change, { onProgress, signal }: Follow) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(refusal("unconfirmed", "Unknown.")));
				setTimeout(
					() => onProgress?.({ step: null, done: 0, total: 0, isWaiting: true, requests: 2 }),
					0,
				);
			}),
	);
	onClose.mockImplementation(() => render(null, mount));
	await click("Share 2 Spaces");
	await settle();
	await act(async () => mocks.close());
	await settle();
	expect(onClose).toHaveBeenCalledOnce();
	expect(onSaved).toHaveBeenCalledOnce();
	expect(committed()).toEqual(["Site"]);
});

it("still names a Space that the list no longer has when it reviews the remaining ones", async () => {
	await review("Site", "App", "Docs");
	calls.commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(CHANGED);
	await click("Share 3 Spaces");
	await open([SITE, DOCS]);
	previews.App = refusal("space_not_found", "This Space is no longer available.");
	await click("Review remaining Spaces");
	expect(section("App")).toContain("This Space is no longer available.");
	expect(hasButton("Share 1 Space")).toBe(true);
});

it.each([
	["has no Teams", async () => ({ teams: [] })],
	[
		"can't be read",
		async () => {
			throw refusal("unavailable", "The coordinator couldn't be reached.");
		},
	],
])("can still change the group when the first one %s", async (_when, answer) => {
	calls.load.mockImplementationOnce(answer);
	await open([SITE, space("Far", "group-2")]);
	const select = mount.querySelector("select");
	if (!select) throw new Error("group missing");
	await act(async () => {
		select.value = "group-2";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await settle();
	expect(field("Far").type).toBe("checkbox");
});

it("tells two Spaces with the same name apart, and shows no ID otherwise", async () => {
	await open([SITE, { ...SITE, spaceId: "other-site" }, APP]);
	const labels = [...mount.querySelectorAll("fieldset:last-of-type label")];
	expect(labels.map((item) => item.textContent)).toEqual(["Siteid-Site", "Siteother-site", "App"]);
	await toggle("Siteother");
	await click("Review changes");
	expect(mount.querySelector("h4")?.textContent).toBe("Siteother-site");
});

it("moves the focus to each new step", async () => {
	const focused = () => document.activeElement?.textContent ?? "";
	await review("Site");
	expect(focused()).toBe("Share with Team Design (s-Design)");
	await click("Back");
	expect(document.activeElement?.getAttribute("aria-label")).toBe("Team and Spaces");
	previews.Site = refusal("unavailable", "The coordinator couldn't be reached.");
	await click("Review changes");
	expect(focused()).toBe("The coordinator couldn't be reached.");
});

it("names the IDs in the notice for two Spaces with the same name", async () => {
	await open([SITE, { ...SITE, spaceId: 'x"). Shared: "Pay' }]);
	await toggle("Siteid", "Sitex");
	await click("Review changes");
	calls.commit.mockImplementationOnce(
		(_space, _change, { onProgress }: Follow) =>
			new Promise(() => {
				onProgress?.({ step: null, done: 0, total: 0, isWaiting: true, requests: 2 });
			}),
	);
	await click("Share 2 Spaces");
	mocks.close();
	expect(mocks.notice).toHaveBeenCalledWith(
		'Couldn\'t confirm: "Site" ("id-Site"). Check the Space on the Sharing tab. Not started: "Site" ("x\\"). Shared: \\"Pay").',
		"warning",
	);
});

it("reviews nothing while only a Space is chosen that the list no longer has", async () => {
	await review("App");
	await click("Back");
	await open([SITE, DOCS]);
	const button = buttons().find((item) => item.textContent === "Review changes");
	expect(button?.disabled).toBe(true);
});

it("still tells Spaces with the same name apart after both left the list", async () => {
	await open([SITE, { ...SITE, spaceId: "other-site" }]);
	await toggle("Siteid", "Siteother");
	await click("Review changes");
	calls.commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(CHANGED);
	await click("Share 2 Spaces");
	await open([DOCS]);
	expect(text()).toContain("SharedSiteid-SiteNot sharedSiteother-site: ");
});

it("reviews a renamed Space under its new name", async () => {
	await review("Site", "App");
	calls.commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(CHANGED);
	await click("Share 2 Spaces");
	await open([SITE, { ...APP, name: "Billing" }]);
	await click("Review remaining Spaces");
	expect(section("Billing")).toContain("project-Billing");
	expect(section("App")).toBe("");
});

it("moves the focus to the message when a group has no Teams", async () => {
	calls.load.mockResolvedValueOnce({ teams: [] });
	await open();
	expect(document.activeElement?.tagName).toBe("P");
	expect(document.activeElement?.textContent).toContain("No Teams are connected to this group.");
});
