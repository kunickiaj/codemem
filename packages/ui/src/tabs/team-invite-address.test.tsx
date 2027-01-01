import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceAccessError } from "../lib/api/space-access";
import type { TeamInvitation } from "../lib/api/team-invitations";
import type { ManagedTeamState } from "./managed-team-devices";
import { PeoplePicker } from "./managed-team-person";
import { teamInvitationCalls } from "./team-email-invitations";

const LINK = "https://coordinator.test/invite#token";
const HINT = "Already sharing with them? Search for their name instead.";
const invited: TeamInvitation = {
	invitationId: "one",
	email: "sam@example.test",
	expiresAt: "2027-01-08T00:00:00.000Z",
	status: "invited",
};
const people = [{ identityId: "ada", name: "Ada", shortId: "ada", state: "can_add" as const }];

let mount: HTMLDivElement;

beforeEach(() => {
	mount = document.body.appendChild(document.createElement("div"));
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText: vi.fn().mockResolvedValue(undefined) },
	});
	vi.spyOn(teamInvitationCalls, "create").mockResolvedValue(LINK);
	list(true, [invited]);
});

afterEach(() => {
	render(null, mount);
	mount.remove();
	vi.restoreAllMocks();
});

const list = (canInvite: boolean, items: TeamInvitation[] = []) =>
	vi.spyOn(teamInvitationCalls, "load").mockResolvedValue({ canInvite, items });

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function open() {
	const state = { teamId: "team-a", busy: false, propose: vi.fn(), setInvitation: vi.fn() };
	await act(async () =>
		render(
			<PeoplePicker
				onBack={vi.fn()}
				onInvite={vi.fn()}
				people={people}
				state={state as unknown as ManagedTeamState}
			/>,
			mount,
		),
	);
	await settle();
	return state;
}

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((node) => node.textContent === label);
const label = () => mount.querySelector("label span")?.textContent;

async function type(text: string) {
	const input = mount.querySelector<HTMLInputElement>('input[type="search"]');
	if (!input) throw new Error("no search field");
	await act(async () => {
		input.value = text;
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function press(name: string) {
	await act(async () => button(name)?.click());
	await settle();
}

describe("Add people, by name or email address", () => {
	it("finds a person by name and offers no invitation for one", async () => {
		await open();

		await type("ad");

		expect(label()).toBe("Name or email address");
		expect(mount.textContent).toContain("Ada");
		expect(mount.textContent).not.toContain(HINT);
		expect(button("Invite a teammate")).toBeUndefined();
	});

	it("invites an address that has no open invitation, with the hint beside it", async () => {
		await open();

		await type("  alex@example.test ");
		expect(mount.textContent).toContain(HINT);
		expect(mount.textContent).not.toContain("No matching people");
		await press("Invite alex@example.test");

		expect(teamInvitationCalls.create).toHaveBeenCalledWith("team-a", "alex@example.test");
		expect(mount.textContent).toContain("Link copied. Send it to alex@example.test.");
	});

	it("offers the open invitation for an address, whatever its case", async () => {
		await open();

		await type(" SAM@Example.test ");

		expect(mount.textContent).toContain("Already invited.");
		expect(button("Copy link")).toBeDefined();
		expect(button("Invite SAM@Example.test")).toBeUndefined();
	});

	it("opens the approval when the invitation waits for it", async () => {
		const waiting: TeamInvitation = { ...invited, status: "needs_approval" };
		list(true, [waiting]);
		const state = await open();

		await type("sam@example.test");
		await press("Review");

		expect(state.setInvitation).toHaveBeenCalledWith(waiting);
	});

	it("doesn't send the same address again after an unclear answer", async () => {
		vi.spyOn(teamInvitationCalls, "create").mockRejectedValue(
			new SpaceAccessError("Couldn't confirm it."),
		);
		await open();

		await type("alex@example.test");
		await press("Invite alex@example.test");

		expect(mount.querySelector('[role="alert"]')?.textContent).toBe("Couldn't confirm it.");
		expect(button("Invite alex@example.test")?.disabled).toBe(true);
		expect(teamInvitationCalls.load).toHaveBeenCalledTimes(2);
	});

	it("remembers an unclear answer while the search changes", async () => {
		vi.spyOn(teamInvitationCalls, "create").mockRejectedValue(
			new SpaceAccessError("Couldn't confirm it."),
		);
		await open();

		await type("alex@example.test");
		await press("Invite alex@example.test");
		await type("ada");
		await type(" Alex@example.test");

		expect(button("Invite Alex@example.test")?.disabled).toBe(true);
	});

	it("drops a cancel confirmation when the address changes to another invitation", async () => {
		list(true, [invited, { ...invited, invitationId: "two", email: "kim@example.test" }]);
		await open();

		await type("sam@example.test");
		await press("Cancel invitation");
		await type("kim@example.test");

		expect(button("Confirm cancellation")).toBeUndefined();
	});
});

describe("an address that Add people has already sent", () => {
	it("doesn't offer a created invitation again when the list can't be read", async () => {
		vi.spyOn(teamInvitationCalls, "load")
			.mockResolvedValueOnce({ canInvite: true, items: [] })
			.mockRejectedValue(new SpaceAccessError("Couldn't read the invitations."));
		await open();

		await type("alex@example.test");
		await press("Invite alex@example.test");

		expect(button("Invite alex@example.test")?.disabled).toBe(true);
	});

	it("offers an address again once the list showed its invitation and it was cancelled", async () => {
		const created = { ...invited, email: "alex@example.test" };
		vi.spyOn(teamInvitationCalls, "load")
			.mockResolvedValueOnce({ canInvite: true, items: [] })
			.mockResolvedValueOnce({ canInvite: true, items: [created] })
			.mockResolvedValue({ canInvite: true, items: [] });
		vi.spyOn(teamInvitationCalls, "cancel").mockResolvedValue(undefined);
		await open();

		await type("alex@example.test");
		await press("Invite alex@example.test");
		await press("Cancel invitation");
		await press("Confirm cancellation");

		expect(button("Invite alex@example.test")?.disabled).toBe(false);
	});

	it("offers a refused address again", async () => {
		vi.spyOn(teamInvitationCalls, "create").mockRejectedValue(
			new SpaceAccessError("Not now.", undefined, "space_access_refused"),
		);
		await open();

		await type("alex@example.test");
		await press("Invite alex@example.test");

		expect(button("Invite alex@example.test")?.disabled).toBe(false);
	});

	it("asks for the whole address", async () => {
		await open();

		await type("alex@");

		expect(mount.textContent).toContain("Enter the whole email address to invite them.");
		expect(mount.querySelectorAll("button")).toHaveLength(1);
	});

	it("keeps the older invitation for a Team without email invitations", async () => {
		vi.spyOn(teamInvitationCalls, "load").mockResolvedValue(null);
		await open();

		expect(label()).toBe("Name");
		expect(button("Invite a teammate")).toBeDefined();
	});

	it("searches names only, and keeps the older invitation, where email isn't available", async () => {
		list(false);
		await open();

		await type("alex@example.test");

		expect(label()).toBe("Name");
		expect(mount.textContent).not.toContain(HINT);
		expect(button("Invite a teammate")).toBeDefined();
	});
});
