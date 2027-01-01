import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const confirm = vi.hoisted(() => vi.fn());
vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: (props: { children?: preact.ComponentChildren; contentId: string }) => (
		<div id={props.contentId} role="dialog">
			{props.children}
		</div>
	),
}));
vi.mock("./sync/sync-dialogs", () => ({ openSyncConfirmDialog: confirm }));
const links = vi.hoisted(() => ({ accepted: true }));
vi.mock("@codemem/core/recipient-policy-contract", async (importOriginal) => ({
	...(await importOriginal<typeof import("@codemem/core/recipient-policy-contract")>()),
	get PERSON_INVITATION_LINKS_ACCEPTED() {
		return links.accepted;
	},
}));
vi.mock("./project-sharing", () => ({ openProjectShareFlow: vi.fn() }));

import type { TeamInvitationView } from "../lib/api/team-invitation";
import { RecipientPolicyInvitations } from "./recipient-policy-invitations";

const ROOT = "/api/account/team-invitation";
const COORDINATOR = "https://coordinator.example.test";
const LINK = `${COORDINATOR}/person-invitations/v1#${"t".repeat(43)}`;
const KEY = "a".repeat(64);
const NO_INTENT = {
	version: 1 as const,
	identities: [],
	teams: [],
	teamMemberships: [],
	identityDevices: [],
	projectRecipients: [],
};
type State = NonNullable<TeamInvitationView["invitation"]>["state"];
const viewOf = (state: State | null, changes: Partial<TeamInvitationView> = {}) => ({
	version: 1,
	device: state && { name: "Laptop", shortKey: "SHA256:12345678...90abcdef" },
	invitation: state && {
		key: KEY,
		coordinator: COORDINATOR,
		state,
		expiresAt: state === "waiting" ? "2099-01-01T00:00:00.000Z" : null,
	},
	problem: null,
	joining: false,
	joined: null,
	restartNeeded: false,
	...changes,
});

type Answer = { status?: number; body: unknown; after?: Promise<void> };
let answers: Record<string, Answer[]>;
let sent: Array<[string, unknown]>;
let mount: HTMLDivElement;

/** The last answer of a path repeats. */
function answer(path: string): Answer {
	const queue = answers[path];
	if (!queue?.length) return { status: 404, body: {} };
	return (queue.length > 1 ? queue.shift() : queue[0]) as Answer;
}

beforeEach(() => {
	links.accepted = true;
	sent = [];
	answers = {};
	confirm.mockReset();
	mount = document.createElement("div");
	document.body.append(mount);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (path: string, init?: RequestInit) => {
			if (path === "/api/account/session") return Response.json({ version: 1, csrfToken: "c" });
			if (init?.body) sent.push([path, JSON.parse(String(init.body))]);
			const { status = 200, body, after } = answer(path);
			await after;
			return Response.json(body, { status });
		}),
	);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const settle = () =>
	act(async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
const show = async () => {
	act(() => render(<RecipientPolicyInvitations intent={NO_INTENT} />, mount));
	await settle();
};
const button = (name: string) =>
	[...mount.querySelectorAll("button")].find(({ textContent }) => textContent?.trim() === name);
const click = async (name: string) => {
	const found = button(name);
	if (!found) throw new Error(`No button "${name}" in: ${mount.textContent}`);
	act(() => found.click());
	await settle();
};
async function paste(link = LINK) {
	await click("Review an invite");
	const field = mount.querySelector("textarea") as HTMLTextAreaElement;
	act(() => {
		field.value = link;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await click("Review invitation");
}
const opened = async (view: unknown) => {
	answers[ROOT] = [{ body: view }];
	await show();
	await click("Open invitation");
};
const dialog = () => mount.querySelector("#teamInvitationDialog")?.textContent ?? "";

describe("opening a Team invitation link", () => {
	it("asks each question once, then shows where and with which device to sign in", async () => {
		answers[ROOT] = [{ body: viewOf(null) }];
		answers[`${ROOT}/open`] = [
			{ body: { question: "replace_open" } },
			{ body: { question: "join_coordinator", detail: "Joining stops it.", pairedDevices: [] } },
			{ body: viewOf("sign_in_needed") },
		];
		confirm.mockResolvedValue(true);
		await show();
		await paste();
		expect(confirm.mock.calls.map(([request]) => request.title)).toEqual([
			"Replace the open invitation?",
			"Join this coordinator?",
		]);
		expect(sent.map(([, body]) => body)).toEqual([
			{ link: LINK },
			{ link: LINK, replaceOpen: true },
			{ link: LINK, replaceOpen: true, confirmCoordinatorJoin: true },
		]);
		for (const text of ["Accept your invitation", "coordinator.example.test", "Laptop", "SHA256:"])
			expect(dialog()).toContain(text);
		expect(mount.textContent).not.toContain("t".repeat(43));
	});

	it("opens nothing when the person says no", async () => {
		answers[ROOT] = [{ body: viewOf(null) }];
		answers[`${ROOT}/open`] = [{ body: { question: "replace_open" } }];
		confirm.mockResolvedValue(false);
		await show();
		await paste();
		expect(sent).toHaveLength(1);
		expect(dialog()).toBe("");
	});

	it.each([
		["account_invalid_request", "This isn’t a complete invitation link."],
		["local_identity_override_set", "CODEMEM_ACTOR_ID or CODEMEM_DEVICE_ID is set"],
		["team_invitation_not_opened", "It may already use another coordinator."],
	])("explains the refusal %s", async (error, text) => {
		answers[ROOT] = [{ body: viewOf(null) }];
		answers[`${ROOT}/open`] = [{ status: 409, body: { error } }];
		await show();
		await paste();
		expect(mount.querySelector('[role="alert"]')?.textContent).toContain(text);
	});

	it("sends nothing about a Team invitation while links are off", async () => {
		links.accepted = false;
		await show();
		expect(fetch).not.toHaveBeenCalled();
		expect(button("Open invitation")).toBeUndefined();
		await paste();
		expect(sent.map(([path]) => path)).toEqual(["/api/sync/invites/inspect"]);
	});
});

describe("a Team invitation that this device follows", () => {
	it.each([
		["wrong_account", "Use the account you were invited with.", "Sign in again"],
		["waiting", "this device doesn’t get any of the Team’s memories", "Check again"],
		["approved", "Sign in once more to join the Team.", "Sign in and join"],
		["cancelled", "Ask the admin what to do next.", "Done"],
		["expired", "Ask the admin for a new invitation.", "Done"],
		["unavailable", "accepted on another device", "Done"],
	] as const)("explains the state %s", async (state, text, action) => {
		await opened(viewOf(state));
		expect(dialog()).toContain(text);
		expect(button(action)).toBeDefined();
		expect(dialog()).not.toMatch(/Identity|Group|undefined/u);
	});

	it.each(["waiting", "cancelled", "unavailable"] as const)(
		"says in the state %s how someone the admin already knows connects this device",
		async (state) => {
			await opened(viewOf(state));
			expect(dialog()).toContain("use Add a device there to connect this one");
			expect(dialog()).toContain("sign in with Google on both");
		},
	);

	it("names the Team once this device joined, and says what comes next", async () => {
		const joined = { teamName: "<b>Design</b>", access: "some" as const };
		await opened(viewOf("joined", { joined, restartNeeded: true }));
		expect(dialog()).toContain("You joined <b>Design</b>");
		expect(dialog()).toContain("some of the Team’s Spaces");
		expect(dialog()).toContain("Restart codemem to start syncing.");
	});

	it("offers another check, not another sign-in, when only the setup is missing", async () => {
		answers[`${ROOT}/refresh`] = [{ body: viewOf("joined") }];
		await opened(viewOf("approved", { problem: "setup_failed" }));
		expect(dialog()).toContain("Finish setting up this device");
		expect(dialog()).not.toContain("Your browser shows");
		await click("Check again");
		expect(dialog()).toContain("You joined the Team");
	});

	it("opens the sign-in page only at the invitation's coordinator", async () => {
		const target = { opener: {}, close: vi.fn(), location: { replace: vi.fn() } };
		vi.spyOn(window, "open").mockReturnValue(target as never);
		const url = `${COORDINATOR}/auth/person-invitations/start?attempt_id=a&start_code=b`;
		answers[`${ROOT}/sign-in`] = [
			{ body: { url: url.replace("coordinator", "evil") } },
			{ body: { url } },
		];
		await opened(viewOf("sign_in_needed"));
		await click("Sign in with Google");
		expect(target.location.replace).not.toHaveBeenCalled();
		expect(target.close).toHaveBeenCalledOnce();
		expect(dialog()).toContain("codemem didn’t answer.");
		await click("Sign in with Google");
		expect(target.location.replace).toHaveBeenCalledWith(url);
		expect(target.opener).toBeNull();
		expect(dialog()).toContain("Finish the sign-in in your browser.");
	});

	it("opens no sign-in page after the person closed the dialog", async () => {
		const target = { opener: {}, close: vi.fn(), location: { replace: vi.fn() } };
		vi.spyOn(window, "open").mockReturnValue(target as never);
		let arrive = () => {};
		const after = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const url = `${COORDINATOR}/auth/person-invitations/start?attempt_id=a&start_code=b`;
		answers[`${ROOT}/sign-in`] = [{ body: { url }, after }];
		await opened(viewOf("sign_in_needed"));
		await click("Sign in with Google");
		const close = mount.querySelector<HTMLButtonElement>('[aria-label="Close invitation"]');
		act(() => close?.click());
		arrive();
		await settle();
		expect(target.close).toHaveBeenCalledOnce();
		expect(target.location.replace).not.toHaveBeenCalled();
	});

	it("shows what this device follows now when another invitation took the place", async () => {
		const other = viewOf("waiting");
		const next = { ...other, invitation: { ...other.invitation, key: "b".repeat(64) } };
		const changed = { status: 409, body: { error: "team_invitation_changed" } };
		answers[`${ROOT}/refresh`] = [changed];
		answers[ROOT] = [{ body: viewOf("waiting") }, { body: { ...next, problem: "unknown" } }];
		await show();
		await click("Open invitation");
		await click("Check again");
		expect(dialog()).toContain("codemem couldn’t reach the coordinator.");
	});

	it("offers the sign-in page as a link when the browser blocks the window", async () => {
		vi.spyOn(window, "open").mockReturnValue(null);
		const url = `${COORDINATOR}/auth/link/start?attempt_id=a&start_code=b`;
		answers[`${ROOT}/sign-in`] = [{ body: { url } }];
		await opened(viewOf("approved"));
		answers[ROOT] = [{ body: viewOf("approved", { joining: true }) }];
		await click("Sign in and join");
		expect(mount.querySelector<HTMLAnchorElement>("#teamInvitationDialog a")?.href).toBe(url);
	});

	it("asks before it removes an open invitation, but not an ended one", async () => {
		answers[`${ROOT}/forget`] = [{ body: viewOf(null) }];
		confirm.mockResolvedValue(false);
		await opened(viewOf("waiting"));
		await click("Remove invitation");
		expect(sent).toEqual([]);
		confirm.mockResolvedValue(true);
		await click("Remove invitation");
		expect(sent).toEqual([[`${ROOT}/forget`, { key: KEY }]]);
		expect(dialog()).toBe("");
		expect(button("Open invitation")).toBeUndefined();
	});

	it("notices the approval by itself while the dialog is open", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		answers[`${ROOT}/refresh`] = [{ body: viewOf("approved") }];
		await opened(viewOf("waiting"));
		act(() => {
			vi.advanceTimersByTime(15_000);
		});
		await settle();
		expect(dialog()).toContain("Your invitation was approved");
	});
});

describe("answers after the person closed the dialog", () => {
	it("keeps another invitation open when the answer about a removed one is late", async () => {
		let arrive = () => {};
		const after = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		answers[`${ROOT}/forget`] = [{ body: viewOf(null), after }];
		confirm.mockResolvedValue(true);
		await opened(viewOf("waiting"));
		await click("Remove invitation");
		const close = mount.querySelector<HTMLButtonElement>('[aria-label="Close invitation"]');
		act(() => close?.click());
		const other = { body: viewOf("approved") };
		answers[`${ROOT}/open`] = [other];
		answers[ROOT] = [other];
		await paste();
		arrive();
		await settle();
		expect(dialog()).toContain("Your invitation was approved");
	});

	it("shows the result of the second sign-in also after the person closed the dialog", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		await opened(viewOf("approved", { joining: true }));
		const close = mount.querySelector<HTMLButtonElement>('[aria-label="Close invitation"]');
		act(() => close?.click());
		answers[ROOT] = [{ body: viewOf("joined", { joined: { teamName: "Design", access: "all" } }) }];
		act(() => {
			vi.advanceTimersByTime(15_000);
		});
		await settle();
		expect(dialog()).toBe("");
		expect(mount.textContent).toContain("You joined Design");
	});
});
