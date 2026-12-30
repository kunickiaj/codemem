/* Sharing a Project in an adopted group: the Share button and the dialogs behind it. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children }: { children: preact.ComponentChildren }) => <div>{children}</div>,
}));

vi.mock("../../lib/notice", () => ({ showGlobalNotice: vi.fn() }));

import { showGlobalNotice } from "../../lib/notice";
import { PROJECT_SHARES_PAUSED_ACTION } from "../project-share-refusals";
import { ProjectRowDetails } from "./ProjectRowDetails";
import { projectRecordsState, recordDialog, splitReviewState } from "./project-record-state";

const BASE = "/api/sync/new-project";
const WORK = "/api/sync/admin-work";
const SPACE_PATH = "/api/sync/space-access/group-a/shared";
const ACCESS = {
	revision: 1,
	inventory: "keys-1",
	devices: [
		{
			deviceId: "laptop",
			name: "Laptop",
			shortId: "laptop",
			thisDevice: true,
			enabled: true,
			selected: false,
			keyChanged: false,
			hasAccess: false,
			needsReview: false,
		},
	],
	teams: [{ teamId: "team-a", name: "Core", shortId: "team-a", selected: false }],
	people: [],
};
const ACCESS_PREVIEW = {
	revision: 1,
	digest: "access-1",
	gains: [{ name: "Laptop", shortId: "laptop" }],
	loses: [],
	returning: [],
	deniedForGood: [],
	withoutAccess: [],
	staysRemoved: [],
	refusedHere: [],
	coveredNow: [],
	keptDirect: [],
	stillOnTheirOwn: [],
	withoutOwnershipRecord: [],
	addedTeams: [],
	needsReview: [],
	checkedHere: true,
	warnings: [],
	needsUpgradeConfirmation: false,
	projects: [],
	projectsDigest: "none-filed",
};
const RECORD_PREVIEW = {
	project_name: "garden",
	current: null,
	proposed: { scope_id: "space-new", approved_remotes: [] },
	source_scope_ids: [],
	unchanged: false,
	devices: [{ device_id: "laptop", name: "Laptop", access: "gains", memories: 3 }],
	people: [],
	teams: [],
	authors: [],
	uncounted_devices: [],
	older_clients: [],
	unknown: [],
	recipients_verified: true,
	review_digest: "record-1",
};

let mount: HTMLDivElement;
let sent: Array<[string, unknown]>;
/** Of each request that was sent, to see whether closing the dialog ended it. */
let signals: Array<AbortSignal | null | undefined>;
let answers: Record<string, () => Response | Promise<Response>>;

const refusal = (status: number, detail: string) => () =>
	Response.json({ error: "space_access_refused", detail }, { status });

beforeEach(() => {
	vi.mocked(showGlobalNotice).mockReset();
	sent = [];
	signals = [];
	answers = {
		"/api/sync/adopted-groups": () => Response.json({ groups: ["group-a"], all: true }),
		[BASE]: () =>
			Response.json({
				setup: {
					id: "s1",
					name: "garden",
					space: { groupId: "group-a", spaceId: "shared", name: "garden" },
				},
				access: ACCESS,
			}),
		[SPACE_PATH]: () => Response.json(ACCESS),
		[`${BASE}/s1/preview`]: () => Response.json(ACCESS_PREVIEW),
		[`${BASE}/s1/access`]: () => Response.json({ revision: 2 }),
		[`${BASE}/s1/record/preview`]: () => Response.json({ preview: RECORD_PREVIEW }),
		[`${BASE}/s1/record`]: () => Response.json({ result: "recorded" }),
		"/api/sync/project-records/v1/remotes?project=garden": () => Response.json({ remotes: [] }),
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (path: string, init?: RequestInit) => {
			if (init?.method === "POST") {
				sent.push([path, JSON.parse(String(init.body))]);
				signals.push(init.signal);
			}
			// The page makes the ID after this path up.
			const known = path.startsWith(`${WORK}/`) ? WORK : path;
			return answers[known]?.() ?? new Response("", { status: 404 });
		}),
	);
	projectRecordsState.value = {
		status: "ready",
		admin: true,
		stale: false,
		list: { records: [], scopes: [] },
	};
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	document.body.innerHTML = "";
	projectRecordsState.value = { status: "loading" };
	splitReviewState.value = { status: "hidden" };
	vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise<void>((done) => setTimeout(done, 0)));
const text = () => document.body.textContent ?? "";
const button = (label: string) =>
	[...document.querySelectorAll("button")].find((item) => item.textContent === label);

async function click(label: string) {
	const found = button(label);
	if (!found) throw new Error(`button missing: ${label}`);
	await act(async () => {
		found.click();
	});
	await settle();
}

async function renderRow() {
	const model = {
		project: {
			project: "garden",
			display_name: "garden",
			workspace_identity: "workspace-garden",
			identity_source: "git_remote",
			memory_count: 3,
			session_count: 1,
			ambiguous_name: false,
			guardrail_warnings: [],
			sharing: [],
			worktrees: [],
		},
		pendingForgetConfirmation: null,
		recipients: [],
	};
	const view = { shareInventoryReady: true, scopeLabels: {}, recipientPolicyReady: true };
	await act(async () => {
		render(
			<table>
				<tbody>
					<ProjectRowDetails
						callbacks={{ shareProject: vi.fn() } as never}
						confirmationActionRef={{ current: null }}
						detailsId="details"
						model={model as never}
						open
						view={view as never}
					/>
				</tbody>
			</table>,
			mount,
		);
	});
	await settle();
}

async function share() {
	await renderRow();
	await click("Share");
}

async function giveLaptopAccess() {
	await act(async () => {
		document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
	});
	await click("Review changes");
	await click("Save access");
}

describe("the Share button", () => {
	it("stays as it was in a group that isn't adopted", async () => {
		answers["/api/sync/adopted-groups"] = () => Response.json({ groups: [], all: false });
		await renderRow();

		expect(button(PROJECT_SHARES_PAUSED_ACTION)).toBeDefined();
		expect(button("Share")).toBeUndefined();
		expect(sent).toEqual([]);
	});

	it("opens the Space's access dialog for a Project with a Space, listing its Projects", async () => {
		answers[BASE] = () =>
			Response.json({
				existing: {
					space: { groupId: "group-a", spaceId: "shared", name: "Docs" },
					projects: ["garden", "orch\u200bard"],
				},
			});
		answers[SPACE_PATH] = () => Response.json(ACCESS);
		await share();
		await settle();

		expect(text()).toContain("Access to Docs");
		expect(text()).toContain("Projects in this Space");
		// Quoted as the Change access dialog quotes them, so a hidden character shows.
		expect(text()).toContain('"orch\\u200bard"');
		expect(text()).toContain("A change in access applies to every Project in the Space.");
		expect(text()).toContain("TeamsCore");
	});
});

describe("sharing a Project that has no Space", () => {
	it("saves access, then adds the Project, and only then says so", async () => {
		await share();
		expect(text()).toContain("Every Project named garden uses this Space.");

		await giveLaptopAccess();
		expect(text()).toContain("Saved on the coordinator: the Space garden and who has access");
		expect(text()).not.toContain("added to");

		await click("Preview change");
		expect(text()).toContain("Laptop · 3 memories");
		await click("Add garden");

		expect(text()).toContain("garden added to garden.");
		expect(sent.map(([path]) => path)).toEqual([
			BASE,
			`${BASE}/s1/preview`,
			`${BASE}/s1/access`,
			`${BASE}/s1/record/preview`,
			`${BASE}/s1/record`,
		]);
		expect(sent.at(-1)?.[1]).toEqual({ approved_remotes: [], review_digest: "record-1" });
	});

	it("says which steps were saved when adding the Project fails", async () => {
		answers[`${BASE}/s1/record`] = refusal(502, "The coordinator didn't confirm it.");
		await share();
		await giveLaptopAccess();
		await click("Preview change");
		await click("Add garden");

		expect(text()).toContain("The coordinator didn't confirm it.");
		expect(text()).toContain("Saved on the coordinator: the Space garden and who has access");
		expect(text()).not.toContain("added to");
	});

	it("says that the Space exists when saving access fails", async () => {
		answers[`${BASE}/s1/access`] = refusal(502, "The coordinator didn't confirm the change.");
		await share();
		await giveLaptopAccess();

		expect(text()).toContain("The coordinator didn't confirm the change.");
		expect(text()).toContain("Saved on the coordinator: the Space garden.");
		expect(text()).not.toContain("Approved remotes");
	});

	it("shows why it can't start, and offers no change", async () => {
		answers[BASE] = refusal(409, "Update the coordinator before sharing a new Project.");
		await share();

		expect(text()).toContain("Update the coordinator before sharing a new Project.");
		expect(document.querySelector('input[type="checkbox"]')).toBeNull();
		expect(sent.map(([path]) => path)).toEqual([BASE]);
	});

	it("doesn't take a success that isn't the server's own as added", async () => {
		answers[`${BASE}/s1/record`] = () => Response.json({ ok: true });
		await share();
		await giveLaptopAccess();
		await click("Preview change");
		await click("Add garden");

		expect(text()).toContain("Couldn't confirm whether the Project was added.");
		expect(text()).not.toContain("added to");
	});

	it.each([
		["the access preview", `${BASE}/s1/preview`, async () => {}],
		["the record preview", `${BASE}/s1/record/preview`, () => click("Preview change")],
	])("lists the Projects that %s was refused for", async (_name, path, further) => {
		answers[path] = () =>
			Response.json(
				{ error: "space_access_space_taken", detail: "A Project was added.", projects: ["yard"] },
				{ status: 409 },
			);
		await share();
		await giveLaptopAccess().catch(() => {});
		await further();

		expect(text()).toContain("A Project was added.");
		expect(text()).toContain("Projects in this Space");
		expect(text()).toContain('"yard"');
	});
});

describe("sharing a new Project while it waits for the coordinator's request limit", () => {
	const close = () => document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
	beforeEach(() => {
		const progress = { step: null, done: 0, total: 0, isWaiting: true, requests: 3 };
		answers[WORK] = () => Response.json({ progress });
	});

	/** Presses the button, whose request gets no answer, and lets the page ask how far it is. */
	async function pressAndWait(label: string) {
		vi.useFakeTimers();
		try {
			act(() => button(label)?.click());
			await act(async () => void (await vi.advanceTimersByTimeAsync(1_500)));
			expect(close()?.disabled).toBe(true);
			await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
		} finally {
			vi.useRealTimers();
		}
	}

	it.each(["when it starts", "when it reviews the Project"])("can close %s", async (moment) => {
		const isStart = moment === "when it starts";
		answers[isStart ? BASE : `${BASE}/s1/record/preview`] = () => new Promise(() => {});
		if (isStart) await renderRow();
		else {
			await share();
			await giveLaptopAccess();
		}

		await pressAndWait(isStart ? "Share" : "Preview change");

		expect(text()).toContain("This continues in about a minute.");
		expect(close()?.disabled).toBe(false);
		act(() => close()?.click());
		expect(close()).toBeNull();
		expect(signals.at(-1)?.aborted).toBe(true);
		expect(showGlobalNotice).not.toHaveBeenCalled();
	});

	it.each([
		[
			"Save access",
			"access",
			"Couldn't confirm that the change to Space garden was saved. Check the Space on the Sharing tab.",
		],
		[
			"Add garden",
			"record",
			"Couldn't confirm whether the change to garden was saved. Check the Space column.",
		],
	])("says what it can't confirm when it closes during %s", async (label, path, said) => {
		answers[`${BASE}/s1/${path}`] = () => new Promise(() => {});
		await share();
		if (path === "record") await giveLaptopAccess();
		else act(() => document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
		await click(path === "record" ? "Preview change" : "Review changes");
		await pressAndWait(label);
		act(() => close()?.click());

		expect(vi.mocked(showGlobalNotice).mock.calls).toEqual([[said, "warning"]]);
	});
});

describe("a record that an earlier, unanswered save made with other remotes", () => {
	const earlier = () =>
		Response.json({ result: "recorded_earlier", approved_remotes: ["example.com/team/garden"] });

	it.each([
		["the preview", `${BASE}/s1/record/preview`, ["Preview change"]],
		["the confirmation", `${BASE}/s1/record`, ["Preview change", "Add garden"]],
	])("is reported with its own remotes at %s", async (_name, path, clicks) => {
		answers[path] = earlier;
		await share();
		await giveLaptopAccess();
		for (const label of clicks) await click(label);

		expect(text()).toContain("Your earlier save added garden to garden");
		expect(text()).toContain("example.com/team/garden");
		expect(text()).toContain("The remotes you just chose weren't saved.");
		expect(text()).toContain("To change the approved remotes, choose Edit approved remotes.");
		expect(button("Preview change")).toBeUndefined();
	});

	it("opens Choose Space for the Project from the message", async () => {
		answers[`${BASE}/s1/record/preview`] = earlier;
		answers["/api/sync/project-records/v1"] = () =>
			Response.json({ coordinator: true, admin: true, records: [], scopes: [] });
		await share();
		await giveLaptopAccess();
		await click("Preview change");

		await click("Edit approved remotes");

		expect(document.querySelector("#shareProjectDialog")).toBeNull();
		await vi.waitFor(() =>
			expect(recordDialog.value).toMatchObject({
				kind: "choose",
				draft: { projectName: "garden" },
			}),
		);
		recordDialog.value = null;
	});

	it("says so when the record has no approved remotes", async () => {
		answers[`${BASE}/s1/record/preview`] = () =>
			Response.json({ result: "recorded_earlier", approved_remotes: [] });
		await share();
		await giveLaptopAccess();
		await click("Preview change");

		expect(text()).toContain("with no approved remotes.");
		expect(text()).toContain("The remotes you just chose weren't saved.");
	});
});

describe("a refusal that only the Space's access dialog can settle", () => {
	const refused = (code: string) => () =>
		Response.json(
			{ error: `space_access_${code}`, detail: "Check who has access." },
			{ status: 409 },
		);

	it.each([
		["destination_changed", `${BASE}/s1/record/preview`, ["Preview change"]],
		["access_unconfirmed", `${BASE}/s1/access`, []],
	])("opens that dialog after %s", async (code, path, clicks) => {
		answers[path] = refused(code);
		await share();
		await giveLaptopAccess().catch(() => {});
		for (const label of clicks) await click(label);

		await click("Check who has access");

		expect(document.querySelector("#shareProjectDialog")).toBeNull();
		expect(text()).toContain("Access to garden");
		expect(button("Review changes")).toBeDefined();
	});

	it("offers no such button after another refusal", async () => {
		answers[`${BASE}/s1/record/preview`] = refused("record_conflict");
		await share();
		await giveLaptopAccess();
		await click("Preview change");

		expect(button("Check who has access")).toBeUndefined();
	});
});

describe("the chosen remotes", () => {
	const approved = "example.com/team/garden";
	const typed = "git@example.com:team/orchard.git";

	/** Approves a detected remote, types another, and previews the record. */
	async function previewTwoRemotes() {
		answers["/api/sync/project-records/v1/remotes?project=garden"] = () =>
			Response.json({ remotes: [{ remote: approved, memories: 3 }] });
		await share();
		await giveLaptopAccess();
		await settle();
		await click("Approve");
		const input = document.querySelector<HTMLInputElement>(".sync-dialog-input");
		if (!input) throw new Error("remote input missing");
		await act(async () => {
			input.value = typed;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await click("Preview change");
	}

	/** Previews again from the remotes step, and returns what was sent. */
	async function previewAgain() {
		await click("Preview change");
		return sent.filter(([path]) => path === `${BASE}/s1/record/preview`).at(-1)?.[1];
	}

	it("are kept after Back", async () => {
		await previewTwoRemotes();
		await click("Back");

		expect(text()).toContain(typed);
		expect(await previewAgain()).toEqual({ approved_remotes: [approved, typed] });
	});

	it("are kept when adding the Project fails", async () => {
		answers[`${BASE}/s1/record`] = refusal(409, "Access changed since the preview.");
		await previewTwoRemotes();
		await click("Add garden");

		expect(text()).toContain("Access changed since the preview.");
		expect(await previewAgain()).toEqual({ approved_remotes: [approved, typed] });
	});
});
