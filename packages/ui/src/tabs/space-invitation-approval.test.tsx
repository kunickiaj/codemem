import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceAccessError } from "../lib/api/space-access";
import type { InvitedSpaceReview, SpaceInvitation } from "../lib/api/space-invitations";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

const notice = vi.hoisted(() => vi.fn());
vi.mock("../lib/notice", () => ({ showGlobalNotice: notice }));

import { SpaceAccessDialog } from "./space-access-dialog";
import {
	SpaceEmailInvitations,
	SpaceInvitationApproval,
	type SpaceInvitationCalls,
} from "./space-invitation-approval";

const SPACE = { groupId: "group-a", spaceId: "space-a", name: "Research" };
const item: SpaceInvitation = {
	invitationId: "one",
	email: "sam@example.test",
	expiresAt: "2027-01-08T00:00:00.000Z",
	status: "needs_approval",
};

const lost = (deviceId: string, name: string, picked: boolean) => ({
	deviceId,
	name,
	shortId: `id-${deviceId}`,
	picked,
	person: null,
	endedAt: "2026-12-01T00:00:00.000Z",
	reasons: [{ text: "removed from the Space", team: null }],
	removal: null,
	teamRemovals: [],
	keyFingerprint: "a".repeat(64),
	earlierKeyFingerprint: null,
});
const device = (name: string, access: InvitedSpaceReview["devices"][number]["access"]) => ({
	name,
	shortId: `id-${name.toLowerCase()}`,
	access,
});

const view = (overrides: Partial<InvitedSpaceReview> = {}): InvitedSpaceReview => ({
	person: "known",
	shortId: "5e5e5e5e",
	name: "Sam",
	email: "sam@example.test",
	accountName: "Sam Jones",
	device: { name: "Laptop", shortKey: "SHA256:aaaa...bbbb" },
	spaceName: "Research",
	digest: "digest",
	approval: null,
	replaces: null,
	projects: ["garden"],
	devices: [
		device("Laptop", "gains"),
		device("Desk", "has"),
		device("Phone", "lost_earlier"),
		device("Tablet", "removed_or_blocked"),
		device("Server", "turned_off"),
		device("Watch", "kept_out"),
	],
	lost: [lost("laptop", "Laptop", true), lost("phone", "Phone", false)],
	returning: ["laptop"],
	withoutAccess: [{ name: "Printer", shortId: "id-printer" }],
	teamRemovals: [
		{ team: { name: "Field", shortId: "id-field" }, removedAt: "2026-11-01T00:00:00.000Z" },
	],
	currentSpaces: [],
	warnings: ["A warning"],
	needsUpgradeConfirmation: false,
	...overrides,
});

let mount: HTMLDivElement;

beforeEach(() => {
	mount = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
	render(null, mount);
	mount.remove();
	vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const callsOf = (overrides: Partial<SpaceInvitationCalls> = {}): SpaceInvitationCalls => ({
	load: vi.fn().mockResolvedValue([item]),
	review: vi.fn().mockResolvedValue(view()),
	approve: vi.fn().mockResolvedValue("added"),
	...overrides,
});

async function open(overrides: Partial<SpaceInvitationCalls> = {}) {
	const calls = callsOf(overrides);
	const onAdded = vi.fn();
	await act(async () =>
		render(
			<SpaceInvitationApproval
				calls={calls}
				item={item}
				onAdded={onAdded}
				onBack={vi.fn()}
				space={SPACE}
			/>,
			mount,
		),
	);
	await settle();
	return { calls, onAdded };
}

const button = (label: string) =>
	[...mount.querySelectorAll("button")].find((node) => node.textContent === label);

async function press(label: string) {
	await act(async () => button(label)?.click());
	await settle();
}

const box = (name: string) =>
	mount.querySelector<HTMLInputElement>(`input[aria-label="Give access again: ${name}"]`);

async function tick(name: string) {
	await act(async () => box(name)?.click());
	await settle();
}

describe("approving someone to a Space", () => {
	it("shows the account, the Space and what happens to each device", async () => {
		await open();

		for (const text of [
			"sam@example.test",
			"Sam Jones",
			"SHA256:aaaa...bbbb",
			"Projects in this Space: garden",
			"Gets access: Laptop (id-laptop)",
			"Already has access: Desk (id-desk)",
			"Lost access earlier, and stays without it: Phone",
			"No access, removed or blocked in this group: Tablet",
			"No access, turned off: Server",
			"No access, excluded by this Space or one of its Teams: Watch",
			"removed from the Space",
			"removed from Team Field (id-field)",
			"still without access: Printer",
			"A warning",
		])
			expect(mount.textContent).toContain(text);
	});

	it("picks what the coordinator picked, and reviews again when the admin picks", async () => {
		const review = vi
			.fn()
			.mockResolvedValueOnce(view())
			.mockResolvedValueOnce(view({ digest: "two", returning: ["laptop", "phone"] }));
		const { calls, onAdded } = await open({ review });

		expect(box("Laptop (id-laptop)")?.checked).toBe(true);
		expect(box("Phone (id-phone)")?.checked).toBe(false);
		await tick("Phone (id-phone)");
		expect(review).toHaveBeenLastCalledWith(SPACE, "one", ["laptop", "phone"]);
		await press("Approve");

		expect(calls.approve).toHaveBeenCalledWith(SPACE, "one", {
			digest: "two",
			replaces: null,
			adminDevicesUpgraded: false,
			returning: ["laptop", "phone"],
		});
		expect(onAdded).toHaveBeenCalled();
		expect(mount.textContent).toContain("Added to the Space.");
	});

	it("leaves out a picked device that the admin unticks", async () => {
		const { calls } = await open();

		await tick("Laptop (id-laptop)");

		expect(calls.review).toHaveBeenLastCalledWith(SPACE, "one", []);
	});

	it("lets go of a picked device that can't be reviewed", async () => {
		const review = vi
			.fn()
			.mockResolvedValueOnce(view())
			.mockRejectedValueOnce(new SpaceAccessError("Can't return.", undefined, "refused"))
			.mockResolvedValueOnce(view());
		await open({ review });

		await tick("Phone (id-phone)");
		await press("Review again");

		expect(review).toHaveBeenLastCalledWith(SPACE, "one", undefined);
	});

	it("can't be left while the approval has no answer", async () => {
		let answer: (result: "added") => void = () => {};
		const approve = vi.fn(() => new Promise<"added">((resolve) => (answer = resolve)));
		await open({ approve });

		await press("Approve");

		expect(button("Back")?.disabled).toBe(true);
		await act(async () => answer("added"));
		await settle();
		expect(button("Back")?.disabled).toBe(false);
	});

	it("doesn't send an unconfirmed approval again, and reads the review", async () => {
		const review = vi
			.fn()
			.mockResolvedValueOnce(view({ person: "first_time" }))
			.mockResolvedValueOnce(
				view({
					person: "first_time",
					approval: { approvedAt: "2027-01-01T00:00:00.000Z", needsApprovalAgain: false },
				}),
			);
		const approve = vi.fn().mockRejectedValue(new SpaceAccessError("Lost."));
		await open({ review, approve });

		await press("Approve");

		expect(approve).toHaveBeenCalledOnce();
		expect(mount.textContent).toContain("The approval was saved.");
	});

	it("tells the admin to add a person they already know to this Space by name", async () => {
		await open({ review: vi.fn().mockResolvedValue(view({ person: "first_time" })) });

		expect(mount.textContent).toContain("Then add them to this Space by name.");
	});
});

describe("who signed in from a Space's invitations", () => {
	async function list(load: SpaceInvitationCalls["load"], onReview = vi.fn()) {
		const calls = callsOf({ load });
		await act(async () =>
			render(<SpaceEmailInvitations calls={calls} onReview={onReview} space={SPACE} />, mount),
		);
		await settle();
		return onReview;
	}

	it("offers only the review", async () => {
		const onReview = await list(vi.fn().mockResolvedValue([item]));

		expect([...mount.querySelectorAll("button")].map((node) => node.textContent)).toEqual([
			"Review",
		]);
		await press("Review");
		expect(onReview).toHaveBeenCalledWith(item);
	});

	it("shows nothing when there are none", async () => {
		await list(vi.fn().mockResolvedValue([]));

		expect(mount.textContent).toBe("");
	});

	it("says why they couldn't be read, and reads them again", async () => {
		const load = vi
			.fn()
			.mockRejectedValueOnce(new SpaceAccessError("The coordinator couldn't be reached."))
			.mockResolvedValueOnce([item]);
		await list(load);

		expect(mount.textContent).toContain(
			"Couldn't load email invitations. The coordinator couldn't be reached.",
		);
		await press("Try again");

		expect(mount.textContent).toContain("sam@example.test");
		expect(button("Try again")).toBeUndefined();
	});

	it("is reached from the Space's access, which is read again after an approval", async () => {
		const read = vi.fn(async () =>
			Response.json({ revision: 1, inventory: "keys", devices: [], teams: [], people: [] }),
		);
		vi.stubGlobal("fetch", read);
		const onSaved = vi.fn();
		await act(async () =>
			render(
				<SpaceAccessDialog
					emailInvitations={callsOf()}
					onClose={vi.fn()}
					onSaved={onSaved}
					target={SPACE}
				/>,
				mount,
			),
		);
		// The invitations are read once the Space's access has been.
		await settle();
		await settle();

		await press("Review");
		expect(mount.textContent).toContain("Invitation for sam@example.test");
		await press("Approve");
		await press("Back");

		expect(onSaved).toHaveBeenCalled();
		expect(read).toHaveBeenCalledTimes(2);
		expect(mount.textContent).toContain("Email invitations");
	});
});

describe("a Space's access dialog that was closed during an approval", () => {
	it.each([
		["added", "success", "Added to the Space."],
		["lost", "warning", "Couldn't confirm the approval. Review it again"],
		["refused", "warning", "Somebody else approved it."],
	])(
		"can be closed before an approval is answered, and says what came of it (%s)",
		async (outcome, type, said) => {
			vi.stubGlobal("fetch", async () =>
				Response.json({ revision: 1, inventory: "keys", devices: [], teams: [], people: [] }),
			);
			const answer = {} as { resolve: (result: "added") => void; reject: (cause: Error) => void };
			const answered = new Promise<"added">((resolve, reject) =>
				Object.assign(answer, { resolve, reject }),
			);
			const approve = vi.fn(() => answered);
			const onClose = vi.fn(() => render(null, mount));
			const onSaved = vi.fn();
			await act(async () =>
				render(
					<SpaceAccessDialog
						emailInvitations={callsOf({ approve })}
						onClose={onClose}
						onSaved={onSaved}
						target={SPACE}
					/>,
					mount,
				),
			);
			await settle();
			await settle();

			await press("Review");
			await press("Approve");
			await act(async () =>
				mount.querySelector<HTMLButtonElement>('[aria-label="Close"]')?.click(),
			);
			expect(onClose).toHaveBeenCalledOnce();
			expect(onSaved).not.toHaveBeenCalled();

			if (outcome === "added") answer.resolve("added");
			else if (outcome === "lost") answer.reject(new SpaceAccessError("Lost."));
			else answer.reject(new SpaceAccessError("Somebody else approved it.", undefined, "refused"));
			await settle();

			expect(notice).toHaveBeenCalledExactlyOnceWith(
				expect.stringContaining(`Invitation for sam@example.test: ${said}`),
				type,
			);
			expect(onSaved).toHaveBeenCalledOnce();
			expect(approve).toHaveBeenCalledOnce();
		},
	);
});
