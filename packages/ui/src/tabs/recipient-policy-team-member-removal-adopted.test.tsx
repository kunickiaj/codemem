import { type ComponentChildren, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children, open }: { children?: ComponentChildren; open: boolean }) =>
		open ? <div role="dialog">{children}</div> : null,
}));

import * as api from "../lib/api/team-member-removal";
import { RecipientPolicyTeamMemberRemoval } from "./recipient-policy-team-member-removal";

const space = (label: string, holdsTeamProjects: boolean, owners: string[] = []) => ({
	scopeId: `space-${label}`,
	label,
	holdsTeamProjects,
	devices: [
		{
			deviceId: "device-casey",
			displayName: "Casey's laptop",
			otherOwners: owners.map((displayName) => ({ identityId: displayName, displayName })),
		},
	],
	gains: [],
	loses: ["device-casey", "device-bea"],
	refusedHere: [],
	projects: [] as unknown,
});
const PREVIEW = {
	state: "ready",
	teamName: "Product",
	identityId: "identity-casey",
	displayName: "Casey",
	devices: [],
	pendingInvitations: [],
	expectedDigest: "digest-1",
	ownEntries: {
		spaces: [space("Team notes", true), space("Personal", false)],
		withoutOwner: [{ deviceId: "device-old", displayName: "Old laptop", scopeIds: ["space-x"] }],
		archivedSpaces: [{ scopeId: "space-gone", label: "Gone" }],
	},
};
const COMMIT = {
	state: "removed",
	appliedHere: true,
	invitations: [],
	ownEntries: { checked: true, kept: [], remaining: [] },
};

let mount: HTMLElement;
let answers: Record<string, Response[]>;
let sent: Array<Record<string, unknown>>;

beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
	answers = { preview: [], commit: [] };
	sent = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		if (url.endsWith("/people")) return Response.json({ state: "listed", people: null });
		sent.push(JSON.parse(String(init.body)));
		const answer = answers[url.split("/").at(-1) ?? ""]?.shift();
		if (!answer) throw new Error(`unexpected request: ${url}`);
		return answer;
	});
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

const button = (label: string) => {
	const match = [...mount.querySelectorAll("button")].find((b) => b.textContent === label);
	if (!match) throw new Error(`button missing: ${label}`);
	return match;
};
/** Clicks, then waits for the answer to be read. */
const pressPrimary = async (label: string) => {
	const button = [...document.querySelectorAll("button")].find(
		(item) => item.textContent === label,
	);
	expect(button?.classList).toContain("sync-dialog-confirm");
	await press(label);
};

const press = async (label: string) => {
	await act(async () => {
		button(label).click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
};
/** The radio with this label in the Space. */
const radio = (spaceName: string, label: string) => {
	const fieldset = [...mount.querySelectorAll("fieldset")].find(
		(f) => f.querySelector("legend")?.textContent === spaceName,
	);
	const match = [...(fieldset?.querySelectorAll("label") ?? [])].find(
		(l) => l.textContent === label,
	);
	const input = match?.querySelector("input");
	if (!input) throw new Error(`radio missing: ${spaceName} ${label}`);
	return input;
};

async function reviewRemoval(preview: unknown = PREVIEW, onRemoved?: () => void) {
	answers.preview?.push(Response.json(preview));
	act(() =>
		render(
			<RecipientPolicyTeamMemberRemoval
				disabled={false}
				members={[{ identityId: "identity-casey", displayName: "Casey" }]}
				onRemoved={onRemoved}
				teamId="team-product"
				teamName="Product"
			/>,
			mount,
		),
	);
	act(() => button("Remove member").click());
	act(() => mount.querySelector<HTMLInputElement>('input[type="radio"]')?.click());
	await press("Review removal");
}

describe("removing a person in an adopted group", () => {
	it("waits for a choice where the Space doesn't hold the Team's Projects", async () => {
		await reviewRemoval();
		expect(radio("Team notes", "Remove direct access").checked).toBe(true);
		expect(radio("Personal", "Remove direct access").checked).toBe(false);
		expect(radio("Personal", "Keep direct access").checked).toBe(false);
		expect(button("Remove Casey").disabled).toBe(true);
		expect(mount.textContent).toContain("also ends access for: Unnamed device (device-b)");
		expect(mount.textContent).toContain("Old laptop (device-o)");
		expect(mount.textContent).toContain("reusing them: Gone");

		act(() => radio("Personal", "Keep direct access").click());
		answers.commit?.push(Response.json(COMMIT));
		await press("Remove Casey");

		expect(sent.at(-1)?.ownEntryDecisions).toEqual([
			{ scopeId: "space-Team notes", deviceId: "device-casey", decision: "take_out" },
			{ scopeId: "space-Personal", deviceId: "device-casey", decision: "keep" },
		]);
		expect(mount.textContent).toContain("Casey was removed from the Team.");
		expect(mount.textContent).not.toContain("isn't finished");
	});

	it("sends the review of kept access back, and names what the coordinator didn't save", async () => {
		const kept = [{ scopeId: "space-Personal", deviceId: "device-casey" }];
		const outcome = { ...COMMIT, ownEntries: { ...COMMIT.ownEntries, kept } };
		await reviewRemoval({ ...PREVIEW, keepReview: "review-1" });
		act(() => radio("Personal", "Keep direct access").click());
		answers.commit?.push(Response.json({ ...outcome, stillListed: kept }));
		await press("Remove Casey");

		expect(sent.at(-1)?.keepReview).toBe("review-1");
		expect(mount.querySelector('[role="alert"]')?.textContent).toBe(
			"The coordinator couldn't save that you kept this access, so it's still listed under Devices:Casey's laptop (device-c) in Personal",
		);
	});

	it("says nothing about the list when the coordinator saved what was kept", async () => {
		await reviewRemoval();
		act(() => radio("Personal", "Keep direct access").click());
		answers.commit?.push(Response.json({ ...COMMIT, stillListed: [] }));
		await press("Remove Casey");

		expect(sent.at(-1)).not.toHaveProperty("keepReview");
		expect(mount.textContent).not.toContain("still listed");
	});

	it("asks about a device that a record gives another owner", async () => {
		const spaces = [space("Team notes", true, ["Bea"])];
		await reviewRemoval({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces } });

		expect(mount.textContent).toContain("Also recorded as a device of Bea.");
		expect(radio("Team notes", "Remove direct access").checked).toBe(false);
		expect(button("Remove Casey").disabled).toBe(true);
	});

	it("lists what may still have access, and reviews again on request", async () => {
		const spaces = [space("Team notes", true)];
		await reviewRemoval({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces } });
		const remaining = [
			{ scopeId: "space-Team notes", deviceId: "device-casey", problem: "outcome_unknown" },
		];
		answers.commit?.push(
			Response.json({
				...COMMIT,
				state: "incomplete",
				ownEntries: { checked: false, kept: [], remaining },
			}),
		);
		await press("Remove Casey");

		expect(mount.textContent).toContain("access to Spaces isn't finished");
		expect(mount.textContent).not.toContain("codemem coordinator");
		expect(mount.textContent).toContain("Couldn't read the Spaces again");
		expect(mount.textContent).toContain(
			"Casey's laptop (device-c) in Team notes: the coordinator didn't respond",
		);
		answers.preview?.push(Response.json({ ...PREVIEW, alreadyRemoved: true }));
		await pressPrimary("Review remaining access");
		expect(mount.textContent).toContain("was already removed from Product");
		expect(button("Finish removal").disabled).toBe(true);
	});

	it("refreshes Sharing when a follow-up review of a recorded removal is closed", async () => {
		const onRemoved = vi.fn();
		await reviewRemoval({ ...PREVIEW, ownEntries: undefined }, onRemoved);
		answers.commit?.push(Response.json({ ...COMMIT, state: "incomplete", ownEntries: null }));
		await press("Remove Casey");
		answers.preview?.push(Response.json({ ...PREVIEW, alreadyRemoved: true }));
		await press("Review remaining access");
		expect(onRemoved).not.toHaveBeenCalled();

		act(() => document.querySelector<HTMLButtonElement>('button[aria-label^="Close"]')?.click());
		expect(onRemoved).toHaveBeenCalledOnce();
	});

	it("says when no access is left after an incomplete removal", async () => {
		await reviewRemoval({ ...PREVIEW, ownEntries: undefined });
		answers.commit?.push(Response.json({ ...COMMIT, state: "incomplete", ownEntries: null }));
		await press("Remove Casey");
		expect(mount.textContent).toContain("direct access to Spaces wasn't checked");

		const error = { error: "member_already_removed", accessChecked: true };
		answers.preview?.push(Response.json(error, { status: 409 }));
		await press("Review remaining access");
		expect(mount.textContent).toContain("no Space names them or one of their known devices");
	});
});

describe("what an unfinished removal says is left", () => {
	const left = (deviceId: string, label: string) => ({
		scopeId: `space-${label}`,
		deviceId,
		problem: "coordinator_unavailable",
	});
	it.each([
		[
			"one device",
			[left("device-casey", "Team notes")],
			"1 device may still have access in 1 Space:",
		],
		[
			"several devices",
			[
				left("device-casey", "Team notes"),
				left("device-casey", "Personal"),
				left("device-old", "Personal"),
			],
			"2 devices may still have access in 2 Spaces:",
		],
	])("counts %s and says what finishes the removal", async (_name, remaining, title) => {
		await reviewRemoval({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces: [] } });
		const ownEntries = { checked: true, kept: [], remaining };
		answers.commit?.push(Response.json({ ...COMMIT, state: "incomplete", ownEntries }));
		await press("Remove Casey");

		expect(mount.textContent).toContain(title);
		expect(mount.textContent).toContain("To finish the removal, select Review remaining access.");
	});

	it("gives no count when the Spaces couldn't be read again", async () => {
		await reviewRemoval({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces: [] } });
		const ownEntries = { checked: false, kept: [], remaining: [left("device-casey", "Personal")] };
		answers.commit?.push(Response.json({ ...COMMIT, state: "incomplete", ownEntries }));
		await press("Remove Casey");

		expect(mount.textContent).toContain("May still have access:");
		expect(mount.textContent).not.toMatch(/devices? may still have access in/);
		expect(mount.textContent).toContain("To finish the removal, select Review remaining access.");
	});
});

describe("what the removal review remembers and claims", () => {
	const notesAndOther = [space("Team notes", true), space("Other notes", true)];
	const twoSpaces = { ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces: notesAndOther } };
	const failedInOther = {
		...COMMIT,
		state: "incomplete",
		ownEntries: {
			checked: true,
			kept: [{ scopeId: "space-Team notes", deviceId: "device-casey" }],
			remaining: [{ scopeId: "space-Other notes", deviceId: "device-casey", problem: null }],
		},
	};

	it("keeps the choice not to remove when the removal is reviewed again", async () => {
		await reviewRemoval(twoSpaces);
		act(() => radio("Team notes", "Keep direct access").click());
		answers.commit?.push(Response.json(failedInOther));
		await press("Remove Casey");
		answers.preview?.push(Response.json({ ...twoSpaces, alreadyRemoved: true }));
		await press("Review remaining access");

		expect(radio("Team notes", "Keep direct access").checked).toBe(true);
		expect(radio("Other notes", "Remove direct access").checked).toBe(true);
	});

	it("asks again when a kept device's recorded owners changed", async () => {
		await reviewRemoval(twoSpaces);
		act(() => radio("Team notes", "Keep direct access").click());
		answers.commit?.push(Response.json(failedInOther));
		await press("Remove Casey");
		const spaces = [space("Team notes", true, ["Bea"]), space("Other notes", true)];
		answers.preview?.push(
			Response.json({ ...twoSpaces, ownEntries: { ...PREVIEW.ownEntries, spaces } }),
		);
		await press("Review remaining access");

		expect(radio("Team notes", "Keep direct access").checked).toBe(false);
		expect(radio("Team notes", "Remove direct access").checked).toBe(false);
	});

	it("shows what ends through the Team, also for a device that isn't removed", async () => {
		const casey = { deviceId: "device-casey", displayName: "Casey's laptop" };
		const loss = {
			scopeId: "space-Team notes",
			deviceId: casey.deviceId,
			problems: ["device_not_reviewed"],
		};
		const inSpace = (label: string) => ({ scopeId: `space-${label}`, label });
		await reviewRemoval({
			...twoSpaces,
			teamAccess: {
				ended: 2,
				spaces: [
					{ ...inSpace("Shared"), ends: [casey], throughOthers: [] },
					{ ...inSpace("Two Teams"), ends: [], throughOthers: [casey] },
				],
				otherTeamsKeep: true,
				lost: [{ ...loss, ...casey, label: "Team notes" }],
				isTruncated: false,
				sharedDirectly: [inSpace("Family")],
			},
		});
		expect(mount.textContent).toContain("only the Team gives it:Shared: Casey's laptop");
		expect(mount.textContent).toContain("another Team gives it:Two Teams: Casey's laptop");
		expect(mount.textContent).toContain("Casey directly. This removal doesn't change that:Family");
		act(() => radio("Team notes", "Keep direct access").click());
		answers.commit?.push(
			Response.json({
				...failedInOther,
				teamAccess: { ended: 2, lost: [loss], isTruncated: true },
			}),
		);
		await press("Remove Casey");

		expect(mount.textContent).toContain(
			"you chose Keep direct access:Casey's laptop in Team notes: a Team hasn't reviewed it",
		);

		expect(mount.textContent).toContain("There may be more. Check each Space's access.");
		expect(mount.textContent).toContain("Direct access kept, as you chose:");
		expect(mount.textContent).not.toContain("Access you kept");
	});

	it("counts a loss that another Team doesn't prevent, and that can't be named", async () => {
		const casey = { deviceId: "device-casey", displayName: "Casey's laptop" };
		const inTwoTeams = { scopeId: "both", label: "Two Teams", ends: [], throughOthers: [casey] };
		await reviewRemoval({
			...twoSpaces,
			teamAccess: {
				ended: 1,
				spaces: [inTwoTeams],
				otherTeamsKeep: false,
				lost: [],
				isTruncated: false,
				sharedDirectly: [],
			},
		});
		expect(mount.textContent).toContain("Access also ends in 1 more case.");
	});

	it("tells Spaces with the same name apart by ID", async () => {
		const spaces = [space("Notes", true), { ...space("Notes", true), scopeId: "space-second" }];
		await reviewRemoval({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces } });

		expect([...mount.querySelectorAll("legend")].map((legend) => legend.textContent)).toEqual(
			expect.arrayContaining(["Notes (space-Notes)", "Notes (space-second)"]),
		);
	});

	it("rejects an answer whose Spaces it can't read", async () => {
		answers.preview?.push(Response.json({ ...PREVIEW, ownEntries: { spaces: [{}] } }));
		await expect(
			api.previewTeamMemberRemoval({ teamId: "team-product", identityId: "identity-casey" }),
		).rejects.toThrow("team_member_removal_failed");
	});
});

const projectLines = () =>
	[...mount.querySelectorAll(".team-removal-project")].map((item) => item.textContent);
const UNCHECKED = "the Projects in these Spaces weren't checked.";

/** A preview whose Spaces list these filed Projects. */
const previewWith = (...lists: unknown[]) => ({
	...PREVIEW,
	ownEntries: {
		...PREVIEW.ownEntries,
		spaces: lists.map((names, at) => ({
			...space(`Notes ${at}`, true),
			projects: Array.isArray(names)
				? names.map((projectName) => ({ projectName, revision: 1 }))
				: names,
		})),
	},
});

describe("the Projects filed in each Space, before removing a person", () => {
	it("lists each Project on its own line under its Space, in quotes", async () => {
		await reviewRemoval(previewWith(["garden", "orchard"], ["pond"]));

		const lists = [...mount.querySelectorAll("fieldset")]
			.map((fieldset) => fieldset.querySelectorAll(".team-removal-project"))
			.filter((items) => items.length > 0)
			.map((items) => [...items].map((item) => item.textContent));
		expect(lists).toEqual([['"garden"', '"orchard"'], ['"pond"']]);
		expect(mount.textContent).toContain("Projects in this Space");
		expect(mount.textContent).not.toContain(UNCHECKED);
	});

	it("writes out what could make a name read as another one, or as two", async () => {
		await reviewRemoval(
			previewWith([
				'garden", "orchard',
				"garden\norchard",
				"\u202edrahcro",
				"two\u00a0words",
				"garden\u034f",
				"a\u{e0041}",
				"back\\slash",
				"two words",
			]),
		);

		expect(projectLines()).toEqual([
			'"garden\\", \\"orchard"',
			'"garden\\u{a}orchard"',
			'"\\u{202e}drahcro"',
			'"two\\u{a0}words"',
			'"garden\\u{34f}"',
			'"a\\u{e0041}"',
			'"back\\\\slash"',
			'"two words"',
		]);
	});

	it("says when no Projects are filed", async () => {
		await reviewRemoval(previewWith([]));

		expect(mount.textContent).toContain("No Projects in this Space.");
		expect(mount.textContent).not.toContain(UNCHECKED);
	});

	it("says once that an older coordinator didn't check them", async () => {
		await reviewRemoval(previewWith(null, null));

		expect(mount.textContent?.split(UNCHECKED)).toHaveLength(2);
		expect(mount.textContent).not.toContain("No Projects are filed");
		expect(button("Remove Casey").disabled).toBe(false);
	});

	it.each([
		["no Project list", undefined],
		["a list of something else", [7]],
	])("rejects a preview with %s", async (_name, projects) => {
		const spaces = [{ ...space("Notes", true), projects }];
		answers.preview?.push(
			Response.json({ ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces } }),
		);
		await expect(
			api.previewTeamMemberRemoval({ teamId: "team-product", identityId: "identity-casey" }),
		).rejects.toThrow("team_member_removal_failed");
	});

	it.each([
		["audience_projects_changed", "the Projects in the Space changed since your review"],
		["codemem_update_required", "update codemem on this device, then try again"],
	])("says %s in words", async (problem, words) => {
		await reviewRemoval(previewWith(["garden"]));
		const remaining = [{ scopeId: "space-Notes 0", deviceId: "device-casey", problem }];
		answers.commit?.push(
			Response.json({
				...COMMIT,
				state: "incomplete",
				ownEntries: { checked: true, kept: [], remaining },
			}),
		);
		await press("Remove Casey");

		expect(mount.textContent).toContain(`in Notes 0: ${words}`);
		expect(mount.textContent).not.toContain(problem);
	});
});

describe("a removed person's email invitations", () => {
	const LINK = { inviteId: "invite-1", createdAt: "2026-11-01", expiresAt: "2026-12-01" };
	const noSpaces = { ...PREVIEW, ownEntries: { ...PREVIEW.ownEntries, spaces: [] } };
	const BY_HAND = "Revoke any that Casey could still use to rejoin.";
	const removeWith = async (before: unknown, after: unknown, more = {}) => {
		const named = { emailInvitations: before, ...more };
		const preview = { ...noSpaces, pendingInvitations: [LINK], ...named };
		await reviewRemoval(preview);
		const reviewed = mount.textContent;
		answers.commit?.push(Response.json({ ...COMMIT, emailInvitations: after }));
		await press("Remove Casey");
		return [reviewed, mount.textContent] as const;
	};

	it("says how many will be cancelled, then how many were", async () => {
		const [reviewed, done] = await removeWith(
			{ checked: true, cancelled: 2, spacesOpen: 1 },
			{ checked: true, cancelled: 1, spacesOpen: 2 },
		);
		expect(reviewed).toContain(
			"2 email invitations for Casey will be cancelled, including any to other Teams. 1 email invitation to a Space stays open.",
		);
		expect(reviewed).toContain(BY_HAND);
		expect(done).toContain(
			"1 email invitation was cancelled. 2 email invitations to Spaces are still open.",
		);
	});

	const NONE = { checked: true, cancelled: 0, spacesOpen: 0 };

	it("says nothing about them when none was found", async () => {
		const [reviewed, done] = await removeWith(NONE, NONE);
		expect(reviewed).toContain(BY_HAND);
		expect(`${reviewed}${done}`).not.toMatch(/email invitation|isn't connected to/iu);
	});

	it("says which ones stay open when the coordinator offers email invitations", async () => {
		const [reviewed, done] = await removeWith(NONE, NONE, { canInviteByEmail: true });
		expect(reviewed).toContain(
			"An invitation to an address that isn't connected to Casey's account stays open.",
		);
		expect(`${reviewed}${done}`).not.toMatch(/email invitation/iu);
	});

	it("names those to Spaces that an older coordinator leaves open", async () => {
		const open = { ...NONE, spacesOpen: 2 };
		const [reviewed, done] = await removeWith(open, open);
		expect(reviewed).toContain(
			"No email invitations for Casey will be cancelled. 2 email invitations to Spaces stay open.",
		);
		expect(done).toContain(
			"No email invitations were cancelled. 2 email invitations to Spaces are still open.",
		);
	});

	it("says when they couldn't be checked", async () => {
		const [reviewed, done] = await removeWith({ checked: false }, { checked: false });
		const unchecked =
			"The coordinator couldn't check email invitations for Casey. Pending ones may";
		expect(reviewed).toContain(`${unchecked} stay open.`);
		expect(reviewed).toContain(BY_HAND);
		expect(done).toContain(`${unchecked} still be open.`);
		expect(done).toMatch(/run codemem coordinator team remove-person \S+ \S+ on this device\./);
	});

	it("says nothing about them when the coordinator didn't", async () => {
		const [reviewed, done] = await removeWith(undefined, undefined);
		expect(reviewed).toContain(BY_HAND);
		expect(`${reviewed}${done}`.toLowerCase()).not.toContain("email invitation");
	});

	it("names them as what an earlier removal left open", async () => {
		const emailInvitations = { checked: true, cancelled: 1, spacesOpen: 0 };
		await reviewRemoval({ ...noSpaces, alreadyRemoved: true, emailInvitations });
		expect(mount.textContent).toContain(
			"Casey was already removed from Product, but still has pending email invitations.",
		);
	});

	it("says that an earlier removal may have left some open when they couldn't be checked", async () => {
		const emailInvitations = { checked: false };
		await reviewRemoval({ ...noSpaces, alreadyRemoved: true, emailInvitations });
		expect(mount.textContent).toContain(
			"Casey was already removed from Product, but may still have pending email invitations.",
		);
		expect(button("Finish removal").disabled).toBe(false);
	});

	it("rejects an answer whose numbers it can't read", async () => {
		const emailInvitations = { checked: true, cancelled: "2", spacesOpen: 0 };
		answers.preview?.push(Response.json({ ...PREVIEW, emailInvitations }));
		await expect(
			api.previewTeamMemberRemoval({ teamId: "team-product", identityId: "identity-casey" }),
		).rejects.toThrow("team_member_removal_failed");
	});
});
