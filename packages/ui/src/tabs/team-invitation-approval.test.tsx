import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceAccessError } from "../lib/api/space-access";
import type { InvitedPersonReview, TeamInvitation } from "../lib/api/team-invitations";
import { type ApprovalCalls, TeamInvitationApproval } from "./team-invitation-approval";

const item: TeamInvitation = {
	invitationId: "one",
	email: "sam@example.test",
	expiresAt: "2027-01-08T00:00:00.000Z",
	status: "needs_approval",
};

const view = (overrides: Partial<InvitedPersonReview> = {}): InvitedPersonReview => ({
	person: "first_time",
	identityId: "identity-new",
	name: null,
	device: { name: "Laptop", shortKey: "SHA256:aaaa...bbbb" },
	digest: "digest",
	approval: null,
	replaces: null,
	reviewedDevicesOnly: false,
	spaces: [
		{
			spaceId: "space-a",
			name: "Research",
			gains: [{ name: "Laptop", shortId: "aaaa" }],
			loses: [],
			projects: ["garden"],
		},
	],
	currentSpaces: [],
	archivedSpaces: [],
	warnings: [],
	needsUpgradeConfirmation: false,
	...overrides,
});

const approved = { approvedAt: "2027-01-01T00:00:00.000Z", needsApprovalAgain: false };

let mount: HTMLDivElement;

beforeEach(() => {
	mount = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
	render(null, mount);
	mount.remove();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function open(calls: Partial<ApprovalCalls> = {}, onAdded = vi.fn()) {
	const all: ApprovalCalls = {
		review: vi.fn().mockResolvedValue(view()),
		approve: vi.fn().mockResolvedValue("waiting_for_sign_in"),
		...calls,
	};
	await act(async () =>
		render(
			<TeamInvitationApproval
				calls={all}
				item={item}
				onAdded={onAdded}
				onBack={vi.fn()}
				teamId="team-a"
			/>,
			mount,
		),
	);
	await settle();
	return all;
}

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((node) => node.textContent === label);

async function press(label: string) {
	await act(async () => button(label)?.click());
	await settle();
}

describe("approving an invited person", () => {
	it("shows the email, the device to compare and what the approval gives", async () => {
		const calls = await open();

		for (const text of ["sam@example.test", "SHA256:aaaa...bbbb", "Research", "garden", "new"])
			expect(mount.textContent).toContain(text);
		await press("Approve");

		expect(calls.approve).toHaveBeenCalledWith("team-a", "one", {
			digest: "digest",
			replaces: null,
			adminDevicesUpgraded: false,
		});
		expect(mount.textContent).toContain("sign in again");
		expect(button("Approve")).toBeUndefined();
	});

	it("tells the admin what to do instead for a new person they already know", async () => {
		await open();

		expect(mount.textContent).toContain("If you already know this person here, don't approve.");
	});

	it("doesn't say that about a known person", async () => {
		await open({ review: vi.fn().mockResolvedValue(view({ person: "known", name: "Sam" })) });

		expect(mount.textContent).not.toContain("If you already know this person here");
	});

	it("says that a known person's name is from this device", async () => {
		const known = view({ person: "known", name: "Sam", identityId: "identity-sam" });
		await open({ review: vi.fn().mockResolvedValue(known) });

		expect(mount.textContent).toContain("This device's records call them Sam identity-sam");
	});

	it("says when this device has no name for a known person", async () => {
		await open({ review: vi.fn().mockResolvedValue(view({ person: "known", name: null })) });

		expect(mount.textContent).toContain(
			"You already share with this person, but this device has no name for them: identity-new.",
		);
	});

	it("offers no button for an approval that still matches", async () => {
		await open({ review: vi.fn().mockResolvedValue(view({ approval: approved })) });

		expect(mount.textContent).toContain("Approved");
		expect(button("Approve")).toBeUndefined();
	});

	it("approves again, replacing the earlier approval, when access changed", async () => {
		const stale = view({
			approval: { ...approved, needsApprovalAgain: true },
			replaces: "approval",
		});
		const calls = await open({ review: vi.fn().mockResolvedValue(stale) });

		expect(mount.textContent).toContain("approve again");
		await press("Approve");

		expect(calls.approve).toHaveBeenCalledWith(
			"team-a",
			"one",
			expect.objectContaining({ replaces: "approval" }),
		);
	});

	it("waits for the other admin devices to be confirmed", async () => {
		const upgrade = view({ needsUpgradeConfirmation: true });
		await open({ review: vi.fn().mockResolvedValue(upgrade) });

		expect(button("Approve")?.disabled).toBe(true);
	});

	it.each([
		["saved", view({ approval: approved }), "The approval was saved."],
		["not saved", view(), "The approval isn't saved so far."],
	])("reads again and says %s after an unconfirmed answer", async (_name, after, text) => {
		const review = vi.fn().mockResolvedValueOnce(view()).mockResolvedValue(after);
		const approve = vi
			.fn()
			.mockRejectedValue(new SpaceAccessError("Lost.", undefined, "space_access_unconfirmed"));
		await open({ review, approve });

		await press("Approve");

		expect(mount.textContent).toContain(text);
		expect(review).toHaveBeenCalledTimes(2);
		expect(approve).toHaveBeenCalledTimes(1);
	});

	it("has the Team read again when an unconfirmed approval may have added them", async () => {
		const onAdded = vi.fn();
		const lost = new SpaceAccessError("Lost.", undefined, "space_access_unconfirmed");
		await open({ approve: vi.fn().mockRejectedValue(lost) }, onAdded);
		await press("Approve");

		expect(onAdded).toHaveBeenCalledTimes(1);
	});

	it("shows why the coordinator refused and offers to review again", async () => {
		const review = vi
			.fn()
			.mockRejectedValue(
				new SpaceAccessError("Send a new invitation.", undefined, "space_access_refused"),
			);
		await open({ review });

		expect(mount.querySelector('[role="alert"]')?.textContent).toBe("Send a new invitation.");
		expect(button("Review again")).toBeDefined();
		expect(button("Approve")).toBeUndefined();
	});
});
