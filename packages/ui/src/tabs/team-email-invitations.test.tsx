import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
	await act(async () =>
		render(<TeamEmailInvitations calls={calls} onReview={vi.fn()} teamId="team-a" />, mount),
	);
	return calls;
}

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((node) => node.textContent === label);

/** The change runs several steps, and the screen updates after the last one. */
async function press(label: string) {
	await act(async () => button(label)?.click());
	await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("Team email invitations", () => {
	it("keeps the link on screen when the clipboard can't take it", async () => {
		clipboard.mockRejectedValue(new Error("denied"));
		await open();

		await press("Copy link");

		expect(mount.textContent).toContain(
			"Copy this link and send it to sam@example.test. codemem doesn't send email.",
		);
		expect(mount.querySelector<HTMLInputElement>("input[readonly]")?.value).toBe(LINK);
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

	it("shows nothing when no invitation is open", async () => {
		await open(callsWith({ load: vi.fn().mockResolvedValue({ canInvite: true, items: [] }) }));

		expect(mount.textContent).toBe("");
	});

	it("lists open invitations without a form of its own", async () => {
		await open();

		expect(mount.textContent).toContain("sam@example.test");
		expect(mount.querySelector("input")).toBeNull();
		expect(button("Cancel invitation")).toBeDefined();
	});

	it("shows nothing for a Team without email invitations", async () => {
		await open(callsWith({ load: vi.fn().mockResolvedValue(null) }));

		expect(mount.textContent).toBe("");
	});
});
