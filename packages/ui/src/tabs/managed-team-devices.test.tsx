import { render } from "preact";
import { useEffect } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Follow } from "../lib/api/admin-work";
import { SpaceAccessError } from "../lib/api/space-access";
import type { ManagedTeam, TeamAccessPreview } from "../lib/api/team-access";
import { ManagedTeamBody, type ManagedTeamCalls, useManagedTeam } from "./managed-team-devices";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";
import { teamInvitationCalls } from "./team-email-invitations";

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
		},
	],
	people: [
		{ identityId: "grace", name: "Grace", shortId: "grace", state: "can_add" },
		{ identityId: "alan", name: "Alan", shortId: "alan", state: "removed" },
		{ identityId: "mary", name: "Mary", shortId: "mary", state: "not_signed_in" },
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
			returning: [],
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
		loadCopy: vi.fn().mockResolvedValue(null),
		preview: vi.fn().mockResolvedValue(preview()),
		commit: vi.fn().mockResolvedValue({
			...{ saved: true, ownEntriesDone: true, ownEntriesLeft: [] },
			ownEntriesUnread: [],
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

		expect(mount.textContent).toContain("Loses access: Laptop (device-l)");
		expect(mount.textContent).toContain("Also remove Laptop (device-l)'s direct access to Docs");
		expect(mount.textContent).toContain("Removing it also gives access to Phone (device-p).");
		expect(mount.textContent).toContain("this device keeps access through a person or Team");
		expect(calls.commit).not.toHaveBeenCalled();
	});

	it("reviews an included device for Spaces that it lost, and shows how it lost them", async () => {
		const [space] = preview().spaces;
		const lost = {
			...{ name: "Laptop", shortId: "device-l", person: null, endedAt: "then" },
			...{ keyFingerprint: "key-now", earlierKeyFingerprint: "key-then" },
			...{ reasons: [{ text: "a Team excluded it", team: null }], removal: null },
			teamRemovals: [],
		};
		const gains = [{ name: "Pho\u200bne", shortId: "device-p" }];
		const spaces = [{ ...space, gains, loses: [], returning: [lost] }];
		const calls = await open({
			preview: vi.fn().mockResolvedValue(preview({ spaces, ownEntries: [] } as never)),
		});
		act(() => button("Back")?.click());
		act(() => button("Review lost access Laptop (device-l)")?.click());
		await flush();
		expect(calls.preview).toHaveBeenLastCalledWith(
			"team-a",
			[{ deviceId: "device-l", decision: "included" }],
			undefined,
			expect.anything(),
		);
		expect(mount.textContent).toContain("Gets access again");
		expect(mount.textContent).toContain("Lost access then: a Team excluded it.");
		expect(mount.textContent).toContain("New key key-now. Earlier key key-then.");
		expect(mount.textContent).toContain("Gets access: Pho\\u{200b}ne (device-p)");
		expect(mount.textContent).not.toContain("No access changes.");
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

		expect(calls.commit).toHaveBeenCalledWith(
			"team-a",
			{
				choices: [{ deviceId: "device-l", decision: "excluded" }],
				digest: "digest-1",
				takeOut: [{ spaceId: "space-b", deviceId: "device-l" }],
				adminDevicesUpgraded: false,
			},
			expect.anything(),
		);
		expect(mount.textContent).toContain("Saved.");
	});

	it("stops reading the saved Team when it closes", async () => {
		const load = vi.fn((_teamId: string, _follow?: Follow) => new Promise<never>(() => {}));
		await open({ load });
		act(() => button("Save and remove direct access")?.click());
		await flush();
		act(() => render(null, mount));

		expect(load.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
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
			expect.anything(),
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

describe("when a save leaves direct access", () => {
	const [docs] = preview().ownEntries;
	if (!docs) throw new Error("fixture");
	const notes = { ...docs, spaceId: "space-c", spaceName: "Notes" };
	const only = (...ownEntries: TeamAccessPreview["ownEntries"]) =>
		preview({ spaces: [], changesTeam: false, ownEntries });
	const saved = { saved: true, ownEntriesDone: true, ownEntriesLeft: [], ownEntriesUnread: [] };
	const box = (space: string) =>
		[...mount.querySelectorAll("label")]
			.find((label) => label.textContent?.includes(`direct access to ${space}`))
			?.querySelector("input");
	const failed = (problem: string | null) => ({
		...{ ...saved, ownEntriesDone: false },
		ownEntriesLeft: [{ spaceId: "space-b", deviceId: "device-l", problem }],
	});
	const UNREAD =
		"Couldn't check for remaining direct access. To check, choose Review direct access on the device.";
	const NOW = "Saved. Devices get the change the next time they sync.";
	async function save(
		first: TeamAccessPreview,
		answer: unknown,
		second: unknown,
		load = vi.fn().mockResolvedValue(team),
	) {
		const calls = await open({
			load,
			preview: vi
				.fn()
				.mockResolvedValueOnce(first)
				.mockImplementationOnce(async () => second),
			commit: vi.fn().mockResolvedValue(answer),
		});
		act(() => (button("Save and remove direct access") ?? button("Save"))?.click());
		await flush();
		await flush();
		return calls;
	}

	it("opens the review of what couldn't be read before, and removes nothing by itself", async () => {
		const unread = { ownEntries: [], ownEntriesUnread: [laptop] };
		const calls = await save(preview(unread), { ...saved, ...unread }, only(docs));

		expect(calls.preview).toHaveBeenLastCalledWith(
			"team-a",
			[{ deviceId: "device-l", decision: "excluded" }],
			undefined,
			expect.anything(),
		);
		expect(calls.commit).toHaveBeenCalledOnce();
		expect(mount.textContent).toContain(NOW);
		expect(mount.textContent).toContain("Remaining direct access");
		expect(mount.textContent).toContain("Remove Laptop (device-l)'s direct access to Docs");
		expect(mount.textContent).not.toContain("No access changes.");
		expect(button("Save and remove direct access")?.disabled).toBe(false);
	});

	it("says why an entry is still there, and keeps the choice not to remove one", async () => {
		const kept = { ...notes, suggested: false };
		const both = only(docs, { ...notes, suggested: true });
		await save(only(docs, kept), failed("audience_revision_conflict"), both);

		expect(mount.textContent).toContain("Not removed: someone else changed the Space.");
		expect(box("Docs")?.checked).toBe(true);
		expect(box("Notes")?.checked).toBe(false);
	});

	it("doesn't say saved when only direct access was to be removed and it is still there", async () => {
		await save(only(docs), { ...failed(null), saved: false }, only(docs));
		expect(mount.textContent).toContain("Couldn't confirm the removal.");
		expect(mount.textContent).not.toContain("Saved.");
	});

	it("asks again when another owner is recorded for the device since", async () => {
		const claimed = { ...docs, otherOwners: ["Bea"], suggested: false };
		await save(only(docs), failed("device_owner_changed"), only(claimed));
		expect(box("Docs")?.checked).toBe(false);
	});

	it("shows no review when nothing is left except what the admin kept", async () => {
		const kept = { ...notes, suggested: false };
		const unconfirmed = { ...saved, saved: false, ownEntriesDone: false };
		await save(only(docs, kept), unconfirmed, only(kept));
		expect(mount.textContent).toContain(NOW);
		expect(button("Exclude Laptop (device-l)")).toBeDefined();
	});

	it("says how to check when the direct access can't be read", async () => {
		await save(only(docs), failed(null), Promise.reject(new Error("offline")));
		expect(mount.textContent).toContain(NOW);
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(UNREAD);
	});

	it("doesn't take an entry for removed when the second review leaves it out", async () => {
		const left = { ...failed("audience_plan_changed"), saved: false };
		await save(only(docs, notes), left, only(notes));
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(UNREAD);
		expect(mount.textContent).not.toContain("Saved.");
	});

	it("says so too when the second review couldn't check the device either", async () => {
		const unread = { ownEntries: [], ownEntriesUnread: [laptop] };
		await save(only(docs), { ...saved, ...unread }, { ...only(), ...unread });
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(UNREAD);
	});

	it("says so too when the coordinator's limit also ends the reads after the save", async () => {
		const limit = new SpaceAccessError("Try again.");
		const reload = vi.fn().mockRejectedValue(limit);
		await save(only(docs), failed(null), Promise.reject(limit), reload);
		expect(reload).toHaveBeenCalledOnce();
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(UNREAD);
	});
});

describe("Adding a person", () => {
	async function openPicker(onInvite = vi.fn()) {
		const calls: ManagedTeamCalls = {
			load: vi.fn().mockResolvedValue(team),
			loadCopy: vi.fn().mockResolvedValue(null),
			preview: vi
				.fn()
				.mockImplementation(async (_team, choices) =>
					addingGrace(choices.length > 0 ? "chosen" : "waiting"),
				),
			commit: vi.fn().mockResolvedValue({
				...{ saved: true, ownEntriesDone: true, ownEntriesLeft: [] },
				ownEntriesUnread: [],
			}),
		};
		function Harness() {
			const state = useManagedTeam("team-a", calls);
			return <ManagedTeamBody onInvite={onInvite} state={state} team={state.team ?? team} />;
		}
		act(() => render(<Harness />, mount));
		act(() => button("Add people")?.click());
		return calls;
	}

	const choose = async () => {
		act(() => button("Add Grace")?.click());
		await flush();
	};

	it("lists people by name, and says why a removed person can't be added", async () => {
		await openPicker();

		expect(mount.textContent).toContain("Grace");
		expect(mount.textContent).toContain("They can rejoin as a new person with a new invitation.");
		expect(button("Add Alan")).toBeUndefined();
		expect(mount.textContent).toContain("You can add them once they sign in");
		expect(button("Add Mary")).toBeUndefined();
	});

	it("filters people by name and offers an invitation when nobody matches", async () => {
		const onInvite = vi.fn();
		// A Team without email invitations, where the older way to invite stays.
		vi.spyOn(teamInvitationCalls, "load").mockResolvedValue(null);
		const calls = await openPicker(onInvite);
		await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
		const input = mount.querySelector<HTMLInputElement>('input[type="search"]');
		if (!input) throw new Error("people search missing");
		expect(document.activeElement).toBe(input);
		act(() => {
			input.value = "  GRAC ";
			input.dispatchEvent(new Event("input"));
		});
		expect(button("Add Grace")).toBeDefined();
		expect(mount.textContent).not.toContain("Alan");
		act(() => {
			input.value = "Not found";
			input.dispatchEvent(new Event("input"));
		});
		expect(mount.textContent).toContain("No matching people.");
		act(() => button("Invite a teammate")?.click());
		expect(onInvite).toHaveBeenCalledOnce();
		expect(calls.preview).not.toHaveBeenCalled();
		expect(calls.commit).not.toHaveBeenCalled();
	});

	it("returns focus to Add people when going back to the Team", async () => {
		await openPicker();

		act(() => button("Back")?.click());

		await vi.waitFor(() => expect(document.activeElement).toBe(button("Add people")));
	});

	it("shows what joining gives before anything is saved", async () => {
		const calls = await openPicker();
		await choose();

		expect(calls.preview).toHaveBeenCalledWith("team-a", [], "grace", expect.anything());
		expect(mount.textContent).toContain("Add Grace to the Team");
		expect(mount.textContent).toContain("Removing Grace from this Team is permanent.");
		expect(mount.textContent).toContain("Loses access:");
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
		expect(calls.preview).toHaveBeenLastCalledWith("team-a", choices, "grace", expect.anything());
		expect(calls.commit).toHaveBeenCalledWith(
			"team-a",
			{
				choices,
				addIdentityId: "grace",
				digest: "digest-1",
				takeOut: [],
				adminDevicesUpgraded: false,
			},
			expect.anything(),
		);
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
			loadCopy: vi.fn(),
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
			expect.anything(),
		);
		expect(button("Save and remove direct access")?.disabled).toBe(false);
	});
});

describe("Devices dialog of a Team", () => {
	const loadDevices = vi.fn();
	const unreachable = () =>
		vi.fn().mockRejectedValue(new SpaceAccessError("The coordinator couldn't be reached."));
	const copy = { ...team, readAt: "2026-12-29T10:00:00.000Z" };

	async function openDialog(
		calls: Pick<ManagedTeamCalls, "load" | "loadCopy">,
		onChanged?: () => void,
	) {
		const managedCalls = { ...calls, preview: vi.fn(), commit: vi.fn() };
		const shown = { disabled: false, displayName: "SRE", teamId: "team-a" };
		const props = { ...shown, loadDevices, onChanged };
		act(() => render(<RecipientPolicyTeamDevices {...props} managedCalls={managedCalls} />, mount));
		act(() => button("People and devices in SRE")?.click());
		await flush();
	}

	it("can be closed before an approval is answered, and then reads the page again", async () => {
		const item = { invitationId: "one", email: "sam@example.test", status: "needs_approval" };
		const review = {
			...{ person: "first_time", name: null, shortId: "p-1234", digest: "d", approval: null },
			device: { name: "Laptop", shortKey: "SHA256:aaaa" },
			...{ spaces: [], currentSpaces: [], archivedSpaces: [], warnings: [] },
		};
		const answer = {} as { resolve: (result: "added") => void; reject: (cause: Error) => void };
		const answered = new Promise<"added">((resolve, reject) =>
			Object.assign(answer, { resolve, reject }),
		);
		vi.spyOn(teamInvitationCalls, "load").mockResolvedValue({ items: [item] } as never);
		vi.spyOn(teamInvitationCalls, "review").mockResolvedValue(review as never);
		const approve = vi.spyOn(teamInvitationCalls, "approve").mockReturnValue(answered);
		const load = vi.fn().mockResolvedValue(team);
		const onChanged = vi.fn();
		await openDialog({ load, loadCopy: vi.fn().mockResolvedValue(null) }, onChanged);
		const press = async (label: string) => {
			act(() => button(label)?.click());
			await flush();
		};

		await press("Review");
		await press("Approve");
		await press("Close");
		expect(document.body.textContent).not.toContain("Invitation for sam@example.test");
		expect(onChanged).not.toHaveBeenCalled();

		answer.resolve("added");
		await flush();

		expect(onChanged).toHaveBeenCalledOnce();
		expect(load).toHaveBeenCalledOnce();
		expect(approve).toHaveBeenCalledOnce();
		vi.restoreAllMocks();
	});

	it("says why a managed Team can't be loaded, and doesn't show this device's own review", async () => {
		const load = unreachable();
		await openDialog({ load, loadCopy: vi.fn().mockResolvedValue(null) });

		expect(document.body.textContent).toContain("The coordinator couldn't be reached.");
		expect(loadDevices).not.toHaveBeenCalled();

		load.mockResolvedValue(team);
		act(() => button("Try again")?.click());
		await flush();
		expect(document.body.textContent).toContain("Laptop");
	});

	it("shows this device's copy without changes, until the coordinator has answered", async () => {
		let answer = (_team: ManagedTeam) => {};
		const load = () => new Promise<ManagedTeam>((resolve) => (answer = resolve));
		await openDialog({ load, loadCopy: vi.fn().mockResolvedValue(copy) });

		expect(document.body.textContent).toContain("Checking with the coordinator…");
		expect(button("Exclude Laptop (device-l)")?.disabled).toBe(true);
		expect(button("Add people")?.disabled).toBe(true);

		answer(team);
		await flush();
		expect(document.body.textContent).not.toContain("Checking with the coordinator…");
		expect(button("Exclude Laptop (device-l)")?.disabled).toBe(false);
	});

	it("keeps the copy with its time when the coordinator can't be reached", async () => {
		await openDialog({ load: unreachable(), loadCopy: vi.fn().mockResolvedValue(copy) });

		const alert = document.querySelector('[role="alert"]')?.textContent;
		expect(alert).toContain("The coordinator couldn't be reached.");
		expect(alert).toContain(`Last updated ${new Date(copy.readAt).toLocaleString()}.`);
		expect(document.body.textContent).toContain("Laptop");
		expect(button("Exclude Laptop (device-l)")?.disabled).toBe(true);
		expect(button("Try again")).toBeDefined();
	});

	it("doesn't put a slow copy over the coordinator's answer", async () => {
		let answer = (_team: ManagedTeam) => {};
		const loadCopy = () => new Promise<ManagedTeam>((resolve) => (answer = resolve));
		await openDialog({ load: vi.fn().mockResolvedValue(team), loadCopy });

		answer(copy);
		await flush();
		expect(button("Exclude Laptop (device-l)")?.disabled).toBe(false);
	});
});

const invitedPerson = {
	person: "known" as const,
	shortId: "identity",
	name: "Grace",
	device: { name: "Tablet", shortKey: "SHA256:aaaa...bbbb" },
	digest: "digest",
	approval: null,
	replaces: null,
	reviewedDevicesOnly: false,
	spaces: [],
	currentSpaces: [],
	archivedSpaces: [],
	warnings: [],
	needsUpgradeConfirmation: false,
};

describe("approving an invited person from the Team", () => {
	afterEach(() => vi.restoreAllMocks());

	it("reads the Team's devices again once they are added", async () => {
		const item = { invitationId: "one", email: "grace@example.test" };
		vi.spyOn(teamInvitationCalls, "load").mockResolvedValue({
			canInvite: true,
			items: [{ ...item, expiresAt: "2027-01-08T00:00:00.000Z", status: "needs_approval" }],
		});
		vi.spyOn(teamInvitationCalls, "review").mockResolvedValue(invitedPerson);
		vi.spyOn(teamInvitationCalls, "approve").mockResolvedValue("added");
		const tablet = { ...team.devices[0], deviceId: "device-t", name: "Tablet", shortId: "t" };
		const load = vi
			.fn()
			.mockResolvedValueOnce(team)
			.mockResolvedValue({ ...team, devices: [...team.devices, tablet] });
		function Harness() {
			const state = useManagedTeam("team-a", { load } as unknown as ManagedTeamCalls);
			useEffect(() => void state.reload(), []);
			return state.team ? <ManagedTeamBody state={state} team={state.team} /> : null;
		}
		await act(async () => render(<Harness />, mount));
		const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
		// The Team is read first, and its invitations after that.
		await settle();
		await settle();
		act(() => button("Review for grace@example.test")?.click());
		await settle();
		act(() => button("Approve")?.click());
		await settle();

		expect(load).toHaveBeenCalledTimes(2);
		// The review takes the place of the Team, which is back once the admin leaves it.
		expect(button("Add people")).toBeUndefined();
		act(() => button("Back")?.click());
		expect(button("Add people")).toBeDefined();
		expect(button("Exclude Tablet (t)")).toBeDefined();
	});
});
