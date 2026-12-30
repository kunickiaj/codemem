import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

import { SpaceAccessDialog } from "./space-access-dialog";

const PATH = "/api/sync/space-access/group-a/space-1";
const label = (id: string, name: string) => ({ deviceId: id, name, shortId: `id-${id}` });
const LAPTOP = label("laptop", "Laptop");
const PHONE = label("phone", "Phone");
const listed = (device: typeof LAPTOP) => ({
	...device,
	thisDevice: false,
	enabled: true,
	selected: true,
	keyChanged: false,
	ownershipChanged: false,
	hasAccess: true,
	lostAccess: false,
	needsReview: false,
});
const ACCESS = {
	revision: 3,
	inventory: "keys-1",
	devices: [listed(LAPTOP), listed(PHONE)],
	teams: [
		{ teamId: "core", name: "Core", shortId: "id-core", selected: false },
		{ teamId: "crew", name: "Crew", shortId: "id-crew", selected: false },
	],
	people: [],
};
interface Edit {
	keepDirect: string[];
	teamIds: string[];
}
const isKept = (ids: string[]) => (device: { deviceId: string }) => ids.includes(device.deviceId);

let mount: HTMLDivElement;
let sent: Array<[string, Edit]>;
let hold: Promise<void> | null;

/** As the server does: the digest stands for the choice, and a kept device isn't replaced. */
const previewOf = ({ keepDirect, teamIds }: Edit) => ({
	revision: 3,
	digest: `keeps ${keepDirect.join()}`,
	gains: [],
	loses: [],
	returning: [],
	deniedForGood: [],
	withoutAccess: [],
	staysRemoved: [],
	refusedHere: [],
	coveredNow: [LAPTOP, PHONE].filter(
		(device) => teamIds.includes("core") && !isKept(keepDirect)(device),
	),
	keptDirect: teamIds.includes("core") ? [LAPTOP, PHONE].filter(isKept(keepDirect)) : [],
	stillOnTheirOwn: teamIds.includes("core") ? [] : [LAPTOP, PHONE],
	withoutOwnershipRecord: [],
	addedTeams: [],
	needsReview: [],
	checkedHere: true,
	warnings: [],
	needsUpgradeConfirmation: false,
	projects: [],
	projectsDigest: "projects-1",
});

beforeEach(async () => {
	sent = [];
	hold = null;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (path: string, init?: RequestInit) => {
			if (init?.method !== "POST") return Response.json(ACCESS);
			const body = JSON.parse(String(init.body)) as Edit;
			sent.push([path.slice(PATH.length + 1), body]);
			if (hold) await hold;
			return Response.json(path.endsWith("/commit") ? { revision: 4 } : previewOf(body));
		}),
	);
	mount = document.createElement("div");
	document.body.append(mount);
	const target = { groupId: "group-a", spaceId: "space-1", name: "Team code" };
	await act(async () => {
		render(<SpaceAccessDialog onClose={vi.fn()} onSaved={vi.fn()} target={target} />, mount);
	});
	await settle();
	await toggle("Core");
	await click("Review changes");
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));
const button = (text: string) => {
	const found = [...mount.querySelectorAll("button")].find((item) => item.textContent === text);
	if (!found) throw new Error(`button missing: ${text}`);
	return found;
};
const checkbox = (name: string) => {
	const rows = [...mount.querySelectorAll("label")];
	const input = rows.find((row) => row.textContent?.startsWith(name))?.querySelector("input");
	if (!input) throw new Error(`checkbox missing: ${name}`);
	return input;
};
async function click(text: string) {
	await act(async () => button(text).click());
	await settle();
}
async function toggle(name: string) {
	await act(async () => checkbox(name).click());
	await settle();
}
const checked = () => ["Laptop", "Phone"].map((name) => checkbox(name).checked);

describe("choosing which devices keep direct access", () => {
	it("keeps none unless the admin says so", async () => {
		expect(checked()).toEqual([false, false]);
		await click("Save access");
		expect(sent.at(-1)).toMatchObject(["commit", { keepDirect: [], digest: "keeps " }]);
	});

	it("reviews a changed choice again, and saves that review", async () => {
		await toggle("Laptop");

		expect(checked()).toEqual([true, false]);
		expect(sent.map(([call, { keepDirect }]) => [call, keepDirect])).toEqual([
			["preview", []],
			["preview", ["laptop"]],
		]);
		await click("Save access");
		expect(sent.at(-1)).toMatchObject([
			"commit",
			{ keepDirect: ["laptop"], digest: "keeps laptop", deviceIds: ["laptop", "phone"] },
		]);
	});

	it("takes the choice back", async () => {
		await toggle("Laptop");
		await toggle("Laptop");
		expect(checked()).toEqual([false, false]);
		expect(sent.at(-1)).toMatchObject(["preview", { keepDirect: [] }]);
	});

	it("saves nothing while the changed choice is under review", async () => {
		let release = () => {};
		hold = new Promise((done) => {
			release = done;
		});
		await toggle("Laptop");

		expect(button("Reviewing…").disabled).toBe(true);
		await toggle("Phone");
		expect(sent).toHaveLength(2);

		release();
		await settle();
		expect(checked()).toEqual([true, false]);
		expect(button("Save access").disabled).toBe(false);
	});

	it("offers no choice for a device that another Team doesn't cover", async () => {
		await toggle("Laptop");
		await click("Back");
		await toggle("Core");
		await toggle("Crew");
		await click("Review changes");
		expect(sent.at(-1)).toMatchObject(["preview", { teamIds: ["crew"] }]);
		expect(mount.textContent).not.toContain("Covered by the new Team or person");
		expect(mount.textContent).toContain("They keep access when their owner leaves a Team.Laptop");
	});

	it("doesn't keep the direct access of a device that is unselected later", async () => {
		await toggle("Laptop");
		await click("Back");
		await toggle("Laptop");
		await click("Review changes");
		expect(sent.at(-1)).toMatchObject(["preview", { keepDirect: [], deviceIds: ["phone"] }]);
	});
});
