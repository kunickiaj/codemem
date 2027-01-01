import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceAccessError } from "../lib/api/space-access";
import type { TeamInvitation } from "../lib/api/team-invitations";
import { TeamEmailInvitations, type TeamInvitationCalls } from "./team-email-invitations";

const LINK = "https://coordinator.test/invite#token";
const item: TeamInvitation = {
	invitationId: "one",
	email: "sam@example.test",
	expiresAt: "2027-01-08T00:00:00.000Z",
	status: "invited",
};

let mount: HTMLDivElement;
const clipboard = vi.fn();

beforeEach(() => {
	mount = document.body.appendChild(document.createElement("div"));
	clipboard.mockReset().mockResolvedValue(undefined);
	Object.defineProperty(navigator, "clipboard", {
		configurable: true,
		value: { writeText: clipboard },
	});
});

afterEach(() => {
	render(null, mount);
	mount.remove();
});

const callsWith = (overrides: Partial<TeamInvitationCalls> = {}): TeamInvitationCalls => ({
	load: vi.fn().mockResolvedValue({ canInvite: true, items: [item] }),
	create: vi.fn().mockResolvedValue(LINK),
	copy: vi.fn().mockResolvedValue(LINK),
	cancel: vi.fn().mockResolvedValue(undefined),
	review: vi.fn(),
	approve: vi.fn(),
	...overrides,
});

async function open(calls = callsWith()) {
	await act(async () => render(<TeamEmailInvitations calls={calls} teamId="team-a" />, mount));
	return calls;
}

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((node) => node.textContent === label);

/** The change runs several steps, and the screen updates after the last one. */
async function press(label: string) {
	await act(async () => button(label)?.click());
	await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function invite(address: string) {
	const input = mount.querySelector<HTMLInputElement>('input[type="email"]');
	if (!input) throw new Error("no email field");
	await act(async () => {
		input.value = address;
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await press("Invite");
}

describe("Team email invitations", () => {
	it("invites, copies the link and reads the list again", async () => {
		const calls = await open();

		await invite("  alex@example.test ");

		expect(calls.create).toHaveBeenCalledWith("team-a", "alex@example.test");
		expect(clipboard).toHaveBeenCalledWith(LINK);
		expect(mount.textContent).toContain("Link copied. Send it to alex@example.test.");
		expect(calls.load).toHaveBeenCalledTimes(2);
	});

	it("keeps the link on screen when the clipboard can't take it", async () => {
		clipboard.mockRejectedValue(new Error("denied"));
		await open();

		await press("Copy link");

		expect(mount.textContent).toContain(
			"Copy this link and send it to sam@example.test. codemem doesn't send email.",
		);
		expect(mount.querySelector<HTMLInputElement>("input[readonly]")?.value).toBe(LINK);
	});

	it("shows the refreshed list and doesn't invite twice when the answer is unclear", async () => {
		const create = vi.fn().mockRejectedValue(new SpaceAccessError("Couldn't confirm it."));
		const calls = await open(callsWith({ create }));

		await invite("alex@example.test");

		expect(mount.querySelector('[role="alert"]')?.textContent).toBe("Couldn't confirm it.");
		expect(create).toHaveBeenCalledTimes(1);
		expect(calls.load).toHaveBeenCalledTimes(2);
	});

	const address = () => mount.querySelector<HTMLInputElement>('input[type="email"]')?.value;
	const refusing = (code: string) =>
		callsWith({
			create: vi.fn().mockRejectedValue(new SpaceAccessError("Not now.", undefined, code)),
		});

	it("keeps the address after a refusal, ready to send again", async () => {
		await open(refusing("space_access_refused"));

		await invite("alex@example.test");

		expect(address()).toBe("alex@example.test");
		expect(button("Invite")?.disabled).toBe(false);
	});

	it("keeps the address of an unconfirmed invitation, but won't send it twice", async () => {
		await open(refusing("space_access_unconfirmed"));

		await invite("alex@example.test");

		expect(address()).toBe("alex@example.test");
		expect(button("Invite")?.disabled).toBe(true);
	});

	it("empties the address once the invitation is created", async () => {
		await open();

		await invite("alex@example.test");

		expect(address()).toBe("");
	});

	it("offers the link only before sign-in and after approval", async () => {
		const statuses = ["invited", "needs_approval", "waiting_for_sign_in", "signed_in"] as const;
		const items = statuses.map((status) => ({ ...item, invitationId: status, status }));
		const load = vi.fn().mockResolvedValue({ canInvite: true, items });
		await open(callsWith({ load }));

		const copying = [...mount.querySelectorAll("li")].map((row) =>
			row.textContent?.includes("Copy link"),
		);
		expect(copying).toEqual([true, false, true, false]);
	});

	it("asks away from the cancel button, with the focus on keeping", async () => {
		await open();

		await press("Cancel invitation");

		expect(button("Cancel invitation")?.disabled).toBe(true);
		expect(document.activeElement?.textContent).toBe("Keep invitation");
	});

	it("cancels only after a confirmation", async () => {
		const calls = await open();

		await press("Cancel invitation");
		expect(calls.cancel).not.toHaveBeenCalled();
		await press("Confirm cancellation");

		expect(calls.cancel).toHaveBeenCalledWith("team-a", "one");
	});

	it("shows nothing when nobody could be approved and nothing is open", async () => {
		await open(callsWith({ load: vi.fn().mockResolvedValue({ canInvite: false, items: [] }) }));

		expect(mount.textContent).toBe("");
	});

	it("offers no new invitation while nobody can be approved", async () => {
		const load = vi.fn().mockResolvedValue({ canInvite: false, items: [item] });
		await open(callsWith({ load }));

		expect(mount.textContent).toContain("sam@example.test");
		expect(button("Invite")).toBeUndefined();
		expect(button("Cancel invitation")).toBeDefined();
	});

	it("shows nothing for a Team without email invitations", async () => {
		await open(callsWith({ load: vi.fn().mockResolvedValue(null) }));

		expect(mount.textContent).toBe("");
	});
});
