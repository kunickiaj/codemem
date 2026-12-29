import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceAccessError } from "../lib/api/space-access";
import type { ManagedTeam, TeamAccessPreview } from "../lib/api/team-access";
import { ManagedTeamBody, type ManagedTeamCalls, useManagedTeam } from "./managed-team-devices";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";

const laptop = { name: "Laptop", shortId: "device-l" };
const team: ManagedTeam = {
	takesReviewedOnly: true,
	devices: [
		{
			deviceId: "device-l",
			...laptop,
			person: "Ada",
			enabled: true,
			state: "included",
			recordedHere: true,
		},
	],
	people: [
		{ identityId: "grace", name: "Grace", state: "can_add" },
		{ identityId: "alan", name: "Alan", state: "removed" },
		{ identityId: "mary", name: "Mary", state: "not_signed_in" },
	],
	withoutOwner: [],
};

const preview = (changes: Partial<TeamAccessPreview> = {}): TeamAccessPreview => ({
	digest: "digest-1",
	person: null,
	nothingToSave: false,
	changesTeam: true,
	spaces: [
		{
			spaceId: "space-a",
			name: "Engineering",
			gains: [],
			loses: [laptop],
			losesForNow: [],
			staysRemoved: [],
			refusedHere: [],
			projects: ["codemem"],
		},
	],
	onThisDevice: [],
	ownEntries: [
		{
			spaceId: "space-b",
			spaceName: "Docs",
			deviceId: "device-l",
			device: laptop,
			otherOwners: [],
			suggested: true,
			endsForGood: [],
			access: "keeps",
			alsoGains: [{ name: "Phone", shortId: "device-p" }],
			alsoLoses: [],
			projects: null,
		},
	],
	ownEntriesUnread: [],
	missingReviews: [],
	refusedHere: [],
	checkedHere: true,
	warnings: [],
	needsUpgradeConfirmation: false,
	...changes,
});

let mount: HTMLElement;

beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	render(null, mount);
	mount.remove();
});

const flush = () =>
	act(async () => {
		for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
	});

const button = (label: string) =>
	[...document.querySelectorAll("button")].find(
		(candidate) =>
			candidate.textContent === label || candidate.getAttribute("aria-label") === label,
	) as HTMLButtonElement | undefined;

async function open(changes: Partial<ManagedTeamCalls> = {}) {
	const calls: ManagedTeamCalls = {
		load: vi.fn().mockResolvedValue(team),
		preview: vi.fn().mockResolvedValue(preview()),
		commit: vi.fn().mockResolvedValue({
			ownEntriesDone: true,
			ownEntriesUnread: [],
			unrecorded: [],
			unrecordedPerson: null,
		}),
		...changes,
	};
	function Harness() {
		const state = useManagedTeam("team-a", calls);
		return <ManagedTeamBody state={state} team={state.team ?? team} />;
	}
	act(() => render(<Harness />, mount));
	act(() => button("Exclude Laptop (device-l)")?.click());
	await flush();
	return calls;
}

describe("Devices of a Team that the coordinator manages", () => {
	it("shows who loses access before anything is saved", async () => {
		const calls = await open();

		expect(mount.textContent).toContain("Loses access for good: Laptop (device-l)");
		expect(mount.textContent).toContain("Also remove Laptop (device-l)'s direct access to Docs");
		expect(mount.textContent).toContain("Removing it also gives access to Phone (device-p).");
		expect(mount.textContent).toContain("this device keeps access through a person or Team");
		expect(calls.commit).not.toHaveBeenCalled();
	});

	it("saves a Team change that no Space shows, with its own entry kept", async () => {
		await open({ preview: vi.fn().mockResolvedValue(preview({ spaces: [] })) });

		act(() => mount.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
		await flush();

		expect(button("Save")?.disabled).toBe(false);
	});

	it("saves the previewed change with the own entries that are selected", async () => {
		const calls = await open();

		act(() => button("Save and remove direct access")?.click());
		await flush();

		expect(calls.commit).toHaveBeenCalledWith("team-a", {
			choices: [{ deviceId: "device-l", decision: "excluded" }],
			digest: "digest-1",
			takeOut: [{ spaceId: "space-b", deviceId: "device-l" }],
			adminDevicesUpgraded: false,
		});
		expect(mount.textContent).toContain("Saved.");
	});

	it("can't save while a device would lose access for want of a review", async () => {
		const missing = { deviceId: "device-p", device: { name: "Phone", shortId: "device-p" } };
		const calls = await open({
			preview: vi
				.fn()
				.mockResolvedValue(preview({ missingReviews: [{ ...missing, space: "Engineering" }] })),
		});

		expect(button("Save and remove direct access")?.disabled).toBe(true);
		act(() => button("Include these devices and review again")?.click());
		await flush();

		expect(calls.preview).toHaveBeenLastCalledWith(
			"team-a",
			[
				{ deviceId: "device-l", decision: "excluded" },
				{ deviceId: "device-p", decision: "included" },
			],
			undefined,
		);
	});

	it("can't save before the other admin devices are confirmed as updated", async () => {
		await open({
			preview: vi.fn().mockResolvedValue(preview({ needsUpgradeConfirmation: true })),
		});

		expect(button("Save and remove direct access")?.disabled).toBe(true);
	});

	it("shows the server's reason and asks for a new review after a refused save", async () => {
		await open({
			commit: vi.fn().mockRejectedValue(new SpaceAccessError("This Team changed.")),
		});

		act(() => button("Save and remove direct access")?.click());
		await flush();

		expect(document.querySelector('[role="alert"]')?.textContent).toBe("This Team changed.");
		expect(button("Save and remove direct access")).toBeUndefined();
	});
});

const tablet = { deviceId: "device-t", name: "Tablet", shortId: "device-t", enabled: true };

/** The preview of adding Grace, with her tablet as the server says it stands. */
const addingGrace = (state: "waiting" | "chosen") =>
	preview({
		ownEntries: [],
		person: { name: "Grace", devices: [{ ...tablet, state }] },
	});

describe("Adding a person", () => {
	async function openPicker(changes: Partial<ManagedTeamCalls> = {}) {
		const calls: ManagedTeamCalls = {
			load: vi.fn().mockResolvedValue(team),
			preview: vi
				.fn()
				.mockImplementation(async (_team, choices) =>
					addingGrace(choices.length > 0 ? "chosen" : "waiting"),
				),
			commit: vi.fn().mockResolvedValue({
				ownEntriesDone: true,
				ownEntriesUnread: [],
				unrecorded: [],
				unrecordedPerson: null,
			}),
			...changes,
		};
		function Harness() {
			const state = useManagedTeam("team-a", calls);
			return <ManagedTeamBody state={state} team={state.team ?? team} />;
		}
		act(() => render(<Harness />, mount));
		act(() => button("Add person")?.click());
		return calls;
	}

	const choose = async () => {
		act(() => button("Add Grace")?.click());
		await flush();
	};

	it("lists people by name, and says why a removed person can't be added", async () => {
		await openPicker();

		expect(mount.textContent).toContain("Grace");
		expect(mount.textContent).toContain("You can't add them again.");
		expect(button("Add Alan")).toBeUndefined();
		expect(mount.textContent).toContain("You can add them once they sign in");
		expect(button("Add Mary")).toBeUndefined();
	});

	it("shows what joining gives before anything is saved", async () => {
		const calls = await openPicker();
		await choose();

		expect(calls.preview).toHaveBeenCalledWith("team-a", [], "grace");
		expect(mount.textContent).toContain("Add Grace to the Team");
		expect(mount.textContent).toContain("from this Team is permanent");
		expect(mount.textContent).toContain("Loses access for good:");
		expect(calls.commit).not.toHaveBeenCalled();
	});

	it("includes a waiting device by reviewing again, and saves what was reviewed", async () => {
		const calls = await openPicker();
		await choose();

		act(() => mount.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
		await flush();
		act(() => button("Add to Team")?.click());
		await flush();

		const choices = [{ deviceId: "device-t", decision: "included" }];
		expect(calls.preview).toHaveBeenLastCalledWith("team-a", choices, "grace");
		expect(calls.commit).toHaveBeenCalledWith("team-a", {
			choices,
			addIdentityId: "grace",
			digest: "digest-1",
			takeOut: [],
			adminDevicesUpgraded: false,
		});
	});

	it("says when this device couldn't record the person", async () => {
		await openPicker({
			commit: vi.fn().mockResolvedValue({
				ownEntriesDone: true,
				ownEntriesUnread: [],
				unrecorded: [],
				unrecordedPerson: "Grace",
			}),
		});
		await choose();

		act(() => button("Add to Team")?.click());
		await flush();

		expect(mount.textContent).toContain("Couldn't update this device's Team list for Grace.");
	});
});

describe("An inclusion that this device doesn't have yet", () => {
	it("updates this device only, and says so without promising access", async () => {
		const unrecorded: ManagedTeam = {
			...team,
			devices: team.devices.map((device) => ({ ...device, recordedHere: false })),
		};
		const calls: ManagedTeamCalls = {
			load: vi.fn(),
			preview: vi.fn().mockResolvedValue(preview({ spaces: [], onlyThisDevice: true })),
			commit: vi.fn().mockResolvedValue({
				onlyThisDevice: true,
				ownEntriesDone: true,
				ownEntriesUnread: [],
				unrecorded: [],
				unrecordedPerson: null,
			}),
		};
		function Harness() {
			const state = useManagedTeam("team-a", calls);
			return <ManagedTeamBody state={state} team={unrecorded} />;
		}
		act(() => render(<Harness />, mount));
		expect(mount.textContent).toContain("Out of date on this device");
		act(() => button("Update this device Laptop (device-l)")?.click());
		await flush();

		expect(calls.preview).toHaveBeenCalledWith(
			"team-a",
			[{ deviceId: "device-l", decision: "included" }],
			undefined,
		);
		expect(mount.textContent).toContain("Nothing changes on the coordinator or on other devices.");
		act(() => button("Update this device")?.click());
		await flush();

		expect(mount.textContent).toContain("Updated this device's Team list.");
		expect(mount.textContent).not.toContain("the next time they sync");
	});
});

describe("A device that is excluded already", () => {
	it("can have its remaining own entries previewed", async () => {
		const out: ManagedTeam = {
			...team,
			devices: team.devices.map((device) => ({ ...device, state: "excluded" })),
		};
		const calls: ManagedTeamCalls = {
			load: vi.fn(),
			preview: vi.fn().mockResolvedValue(preview({ spaces: [], changesTeam: false })),
			commit: vi.fn(),
		};
		function Harness() {
			const state = useManagedTeam("team-a", calls);
			return <ManagedTeamBody state={state} team={out} />;
		}
		act(() => render(<Harness />, mount));
		act(() => button("Review direct access Laptop (device-l)")?.click());
		await flush();

		expect(calls.preview).toHaveBeenCalledWith(
			"team-a",
			[{ deviceId: "device-l", decision: "excluded" }],
			undefined,
		);
		expect(button("Save and remove direct access")?.disabled).toBe(false);
	});
});

describe("Devices dialog of a Team", () => {
	it("says why a managed Team can't be loaded, and doesn't show this device's own review", async () => {
		const loadDevices = vi.fn();
		const managedCalls: ManagedTeamCalls = {
			load: vi.fn().mockRejectedValue(new SpaceAccessError("The coordinator couldn't be reached.")),
			preview: vi.fn(),
			commit: vi.fn(),
		};
		act(() =>
			render(
				<RecipientPolicyTeamDevices
					disabled={false}
					displayName="SRE"
					loadDevices={loadDevices}
					managedCalls={managedCalls}
					teamId="team-a"
				/>,
				mount,
			),
		);
		act(() => button("People and devices in SRE")?.click());
		await flush();

		expect(document.body.textContent).toContain("The coordinator couldn't be reached.");
		expect(loadDevices).not.toHaveBeenCalled();
	});
});
