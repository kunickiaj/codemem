/* ADR 0009 slice 4: the Projects tab's Space column, Choose Space and preview dialogs. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../lib/notice", () => ({ showGlobalNotice: notice }));

import type { ProjectRecordPreview } from "../../lib/api/project-records";
import { ProjectRecordDialogHost } from "./ProjectRecordDialogs";
import {
	openChooseSpace as openSpaceDialog,
	ProjectSpaceCell,
	spaceColumnNote,
} from "./ProjectSpaceCell";
import {
	projectRecordsState,
	recordDialog,
	recordFor,
	refreshProjectRecords,
	splitReviewState,
} from "./project-record-state";

const PATH = "/api/sync/project-records/v1";
const LIST = {
	coordinator: true,
	admin: true,
	records: [
		{
			project_name: "garden",
			scope_id: "space-personal",
			approved_remotes: ["example.com/team/garden"],
			revision: 3,
		},
	],
	scopes: [
		{ scope_id: "space-personal", label: "Personal" },
		{ scope_id: "space-team", label: "Garden team" },
	],
};

function preview(overrides: Partial<ProjectRecordPreview> = {}): ProjectRecordPreview {
	return {
		project_name: "garden",
		current: { scope_id: "space-personal", approved_remotes: [], revision: 3 },
		proposed: { scope_id: "space-team", approved_remotes: [] },
		unchanged: false,
		devices: [
			{ device_id: "studio", name: "studio", access: "gains", memories: 6 },
			{ device_id: "laptop", name: "laptop", access: "loses", memories: 7 },
		],
		people: [
			{ identity_id: "Bob", access: "gains", devices: ["studio"] },
			{ identity_id: "Alice", access: "loses", devices: ["laptop"] },
		],
		teams: [{ team_id: "docs", name: "Docs", gains: ["Bob"], loses: ["Alice"] }],
		authors: [
			{ device_id: "laptop", name: "laptop", memories: 2, status: "online" },
			{ device_id: "tablet", name: "tablet", memories: 1, status: "offline" },
			{ device_id: "phone", name: "phone", memories: 1, status: "retired" },
		],
		uncounted_devices: [
			{ device_id: "studio", name: "studio" },
			{ device_id: "legacy", name: "legacy" },
		],
		older_clients: [],
		unknown: [],
		source_scope_ids: ["space-shared"],
		recipients_verified: true,
		review_digest: "digest-1",
		...overrides,
	};
}

type Reply = { status?: number; body: unknown };
let routes: Record<string, Reply>;
let requests: Array<{ key: string; body: unknown }>;
let mount: HTMLDivElement;

beforeEach(() => {
	notice.mockReset();
	routes = {
		[`GET ${PATH}`]: { body: LIST },
		[`GET ${PATH}/remotes?project=garden`]: {
			body: { remotes: [{ remote: "example.com/fork/garden", memories: 4 }] },
		},
	};
	requests = [];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const key = `${init?.method ?? "GET"} ${url}`;
		requests.push({ key, body: init?.body ? JSON.parse(String(init.body)) : null });
		const reply = routes[key] ?? { status: 503, body: { error: "coordinator_unavailable" } };
		return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
	});
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	recordDialog.value = null;
	projectRecordsState.value = { status: "loading" };
	splitReviewState.value = { status: "hidden" };
	vi.unstubAllGlobals();
});

const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function renderTab() {
	await act(async () => {
		await refreshProjectRecords();
	});
	act(() =>
		render(
			<>
				<ProjectRecordDialogHost scopeLabels={{ "space-local": "Workshop" }} />
				<table>
					<tbody>
						<tr>
							<ProjectSpaceCell projectName="garden" scopeLabels={{ "space-local": "Workshop" }} />
						</tr>
					</tbody>
				</table>
			</>,
			mount,
		),
	);
}

const button = (name: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.textContent === name,
	);

async function click(name: string) {
	const target = button(name);
	if (!target) throw new Error(`no button ${name}`);
	act(() => target.click());
	await settle();
}

const spaceTrigger = () =>
	mount.querySelector<HTMLButtonElement>(".project-inventory-space [data-project-space-trigger]");

/** Opens Choose Space from the Space name, as an admin does. */
async function openChooseSpace() {
	const target = spaceTrigger();
	if (!target) throw new Error("no Space name button");
	act(() => target.click());
	await settle();
}

async function openPreview(reply: ProjectRecordPreview) {
	routes[`POST ${PATH}/preview`] = { body: { preview: reply } };
	await renderTab();
	await openChooseSpace();
	await click("Preview change");
}

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

describe("the Space column", () => {
	it("makes the record's Space name the admin's Choose Space button", async () => {
		await renderTab();

		const cell = mount.querySelector(".project-inventory-space");
		expect(cell?.textContent).toBe("Personal");
		const trigger = spaceTrigger();
		expect(trigger?.tagName).toBe("BUTTON");
		expect(trigger?.type).toBe("button");
		expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
		expect(trigger?.getAttribute("aria-label")).toBe("Personal, choose Space for garden");
		expect(button("Choose Space")).toBeUndefined();
		expect(spaceColumnNote()).toBeNull();
	});

	it("opens Choose Space from the focused Space name and returns focus to it on close", async () => {
		await renderTab();
		const trigger = spaceTrigger();
		if (!trigger) throw new Error("no Space name button");
		trigger.focus();

		act(() => trigger.click());
		await settle();
		expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe(
			"Choose Space for garden",
		);
		await click("Cancel");
		await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("shows nothing without a coordinator", async () => {
		routes[`GET ${PATH}`] = { body: { coordinator: false } };

		await renderTab();

		expect(mount.querySelector(".project-inventory-space")).toBeNull();
		expect(spaceTrigger()).toBeNull();
		expect(spaceColumnNote()).toBeNull();
	});

	it("returns focus to the Space name after the preview that followed Choose Space closes", async () => {
		await openPreview(preview());
		const trigger = spaceTrigger();

		await click("Cancel");

		await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("shows a member the cached record's Space as plain text with one header note", async () => {
		routes[`GET ${PATH}`] = {
			body: {
				coordinator: true,
				admin: false,
				records: [
					{ project_name: "garden", scope_id: "space-team", approved_remotes: [], revision: 2 },
				],
				scopes: [{ scope_id: "space-team", label: "Garden team" }],
			},
		};

		await renderTab();

		expect(mount.querySelector(".project-inventory-space")?.textContent).toBe("Garden team");
		expect(mount.querySelector(".project-inventory-space button")).toBeNull();
		expect(spaceTrigger()).toBeNull();
		expect(spaceColumnNote()).toBe("Only a coordinator admin can change a Project's Space.");
	});

	it("shows a member This device only without a cached record", async () => {
		routes[`GET ${PATH}`] = {
			body: { coordinator: true, admin: false, records: [], scopes: [] },
		};

		await renderTab();

		expect(mount.querySelector(".project-inventory-space")?.textContent).toBe("This device only");
	});

	it("shows an admin's stale Spaces as plain text with the reload note", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, stale: true } };
		await renderTab();

		expect(mount.querySelector(".project-inventory-space")?.textContent).toBe("Personal");
		expect(spaceTrigger()).toBeNull();
		expect(spaceColumnNote()).toBe("Can't reach the coordinator. Reload to update Spaces.");
	});

	it("says the coordinator can't be reached when the records go stale as Choose Space opens", async () => {
		await renderTab();
		routes[`GET ${PATH}`] = { body: { ...LIST, stale: true } };

		await openChooseSpace();

		expect(notice).toHaveBeenCalledWith("Can't reach the coordinator. Try again.", "warning");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("shows No Space chosen for a Project with shared memories and no record", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, records: [] } };
		routes[`GET ${PATH}/review`] = {
			body: {
				items: [
					{
						project_name: "garden",
						record_scope_id: null,
						spaces: [{ scope_id: "space-team", label: "Garden team", memories: 4 }],
						remotes: [],
					},
				],
			},
		};

		await renderTab();

		expect(spaceTrigger()?.textContent).toBe("No Space chosen");
		expect(spaceTrigger()?.getAttribute("aria-label")).toBe(
			"No Space chosen, choose Space for garden",
		);
	});

	it("shows This device only for a Project without a record", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, records: [] } };

		await renderTab();

		expect(spaceTrigger()?.textContent).toBe("This device only");
	});
});

describe("Choose Space", () => {
	it("lists the Spaces, approved remotes and detected remotes with their counts", async () => {
		await renderTab();
		await openChooseSpace();

		expect(document.querySelector("h2")?.textContent).toBe("Choose Space for garden");
		const options = [...document.querySelectorAll("#projectRecordSpace option")];
		expect(options.map((option) => option.textContent)).toEqual([
			"This device only",
			"Personal",
			"Garden team",
		]);
		// The detected remotes arrive after the dialog opens.
		await vi.waitFor(() =>
			expect(
				[...document.querySelectorAll(".project-record-remotes li")].map((row) => row.textContent),
			).toEqual(["example.com/team/gardenRemove", "example.com/fork/garden · 4 memoriesApprove"]),
		);

		await click("Remove");
		expect(dialogText()).toContain("No approved remotes");
		await click("Approve");
		expect(dialogText()).toContain("example.com/fork/gardenRemove");
	});

	it("reads the records again before it opens", async () => {
		await renderTab();
		routes[`GET ${PATH}`] = {
			body: {
				...LIST,
				records: [{ ...LIST.records[0], scope_id: "space-team", revision: 4 }],
			},
		};

		await openChooseSpace();

		expect(document.querySelector<HTMLSelectElement>("#projectRecordSpace")?.value).toBe(
			"space-team",
		);
	});

	it("refuses a typed remote that is not a Git remote URL", async () => {
		await renderTab();
		await openChooseSpace();
		const input = document.querySelector<HTMLInputElement>(
			'input[placeholder="git@example.com:team/garden.git"]',
		);
		if (!input) throw new Error("remote field missing");

		act(() => {
			input.value = "not a remote";
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});

		expect(document.querySelector('[role="alert"]')?.textContent).toBe("Not a Git remote URL");
	});

	it("sends the chosen Space and remotes for a preview", async () => {
		await openPreview(preview());

		expect(requests.find((request) => request.key === `POST ${PATH}/preview`)?.body).toEqual({
			project_name: "garden",
			scope_id: "space-personal",
			approved_remotes: ["example.com/team/garden"],
		});
	});

	it("says the Project is already there when nothing would change", async () => {
		await openPreview(preview({ unchanged: true }));

		expect(notice).toHaveBeenCalledWith("garden is already in Personal");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});
});

describe("the preview", () => {
	it("shows each section and moves the Project on confirmation", async () => {
		routes[`POST ${PATH}/apply`] = { body: { result: "recorded" } };
		await openPreview(preview());

		expect(document.querySelector("h2")?.textContent).toBe("Move garden to Garden team?");
		const sections = [...document.querySelectorAll('[role="dialog"] section')].map((section) => [
			section.querySelector("h3")?.textContent,
			[...section.querySelectorAll("li")].map((item) => item.textContent),
		]);
		expect(sections).toEqual([
			["Start receiving", ["studio · 6 memories"]],
			["Stop receiving", ["laptop · 7 memories"]],
			["People", ["Bob · gains access", "Alice · loses access"]],
			["Teams", ["Docs · Bob gains access, Alice loses access"]],
			[
				"Memories moving",
				["laptop · 2 memories", "tablet · 1 memory · offline", "phone · 1 memory · retired"],
			],
			["Not counted", ["studio, legacy"]],
		]);
		expect(dialogText()).toContain("Personal → Garden team");

		await click("Move garden");

		expect(requests.find((request) => request.key === `POST ${PATH}/apply`)?.body).toEqual({
			project_name: "garden",
			scope_id: "space-team",
			approved_remotes: [],
			expected_revision: 3,
			source_scope_ids: ["space-shared"],
			review_digest: "digest-1",
		});
		expect(notice).toHaveBeenCalledWith("garden moved to Garden team");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("waits for older clients and says when counts are incomplete", async () => {
		await openPreview(
			preview({
				older_clients: [{ device_id: "legacy", name: "legacy", scope_id: "space-team" }],
				unknown: ["old_space_not_counted"],
				devices: [{ device_id: "studio", name: "studio", access: "gains", memories: null }],
			}),
		);

		expect(
			[...document.querySelectorAll(".project-record-warning")].map((item) => item.textContent),
		).toEqual([
			"Waiting for update: legacy (Garden team)",
			"Counts incomplete: this device isn't in Personal",
		]);
		expect(dialogText()).toContain("studio · not counted");
		expect(button("Waiting for updates")?.disabled).toBe(true);
	});

	it("titles adding and stopping sharing", async () => {
		await openPreview(preview({ current: null }));
		expect(document.querySelector("h2")?.textContent).toBe("Add garden to Garden team?");
		expect(button("Add garden")).toBeDefined();
		recordDialog.value = null;

		await openPreview(preview({ proposed: { scope_id: null, approved_remotes: [] } }));
		expect(document.querySelector("h2")?.textContent).toBe("Stop sharing garden?");
		routes[`POST ${PATH}/apply`] = { body: { result: "recorded" } };
		await click("Stop sharing garden");
		expect(notice).toHaveBeenCalledWith("garden is no longer shared");
	});

	it.each([
		[409, "project_record_conflict", "garden changed since the preview. Preview again."],
		[
			409,
			"project_record_recipients_changed",
			"Access to garden changed since the preview. Preview again.",
		],
		[
			409,
			"project_record_recipients_unverified",
			"Can't confirm who would receive garden. Preview again for details.",
		],
		[409, "coordinator_outdated", "Update the coordinator before changing a Project's Space."],
		[404, "space_not_found", "Garden team no longer exists. Choose another Space."],
		[
			409,
			"codemem_update_required",
			"Update codemem before changing a Project's Space. The coordinator manages access.",
		],
		[503, "coordinator_unavailable", "Can't reach the coordinator. Try again."],
		[
			502,
			"project_record_unconfirmed",
			"Couldn't confirm whether the change to garden was saved. Check the Space column.",
		],
	])("reports a %i %s from the coordinator", async (status, error, message) => {
		routes[`POST ${PATH}/apply`] = { status, body: { error } };
		await openPreview(preview());

		await click("Move garden");

		expect(notice).toHaveBeenCalledWith(message, "warning");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("names an older client that joined after the preview and waits for it", async () => {
		routes[`POST ${PATH}/apply`] = { status: 409, body: { error: "older_clients" } };
		await openPreview(preview());
		routes[`POST ${PATH}/preview`] = {
			body: {
				preview: preview({
					older_clients: [{ device_id: "legacy", name: "legacy", scope_id: "space-team" }],
				}),
			},
		};

		await click("Move garden");

		expect(notice).toHaveBeenCalledWith("Waiting for legacy to update", "warning");
		expect(button("Waiting for updates")?.disabled).toBe(true);
	});
});

describe("a remote typed but not added with Enter", () => {
	async function typeRemote(text: string) {
		await renderTab();
		await openChooseSpace();
		const input = document.querySelector<HTMLInputElement>(
			'input[placeholder="git@example.com:team/garden.git"]',
		);
		if (!input) throw new Error("remote field missing");
		act(() => {
			input.value = text;
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}

	it("goes into the preview", async () => {
		routes[`POST ${PATH}/preview`] = { body: { preview: preview() } };
		await typeRemote("git@example.com:team/orchard.git");

		await click("Preview change");

		expect(requests.find((request) => request.key === `POST ${PATH}/preview`)?.body).toEqual({
			project_name: "garden",
			scope_id: "space-personal",
			approved_remotes: ["example.com/team/garden", "git@example.com:team/orchard.git"],
		});
	});

	it("stops the preview when it is not a Git remote URL", async () => {
		routes[`POST ${PATH}/preview`] = { body: { preview: preview() } };
		await typeRemote("not a remote");

		await click("Preview change");

		expect(document.querySelector('[role="alert"]')?.textContent).toBe("Not a Git remote URL");
		expect(requests.some((request) => request.key === `POST ${PATH}/preview`)).toBe(false);
	});
});

it("can't confirm a change whose recipients the coordinator can't list", async () => {
	await openPreview(preview({ unknown: ["device_not_listed:ghost"], recipients_verified: false }));

	expect(
		[...document.querySelectorAll(".project-record-warning")].map((item) => item.textContent),
	).toEqual(["Can't confirm who would receive garden", "Unknown device: ghost"]);
	expect(button("Move garden")).toBeUndefined();
	expect(button("Change unavailable")?.disabled).toBe(true);
});

it("says once that an older coordinator doesn't check other access changes", async () => {
	await openPreview(preview({ access_unchecked: true }));

	const warnings = [...document.querySelectorAll(".project-record-warning")].filter((item) =>
		item.textContent?.startsWith("This coordinator is older."),
	);
	expect(warnings).toHaveLength(1);
	expect(button("Move garden")?.disabled).toBe(false);
});

it("says the coordinator is waiting when the preview can't name the older device", async () => {
	routes[`POST ${PATH}/apply`] = { status: 409, body: { error: "older_clients" } };
	await openPreview(
		preview({
			proposed: { scope_id: null, approved_remotes: [] },
			unknown: ["device_not_listed:ghost"],
		}),
	);

	await click("Stop sharing garden");

	expect(notice).toHaveBeenCalledWith(
		"The coordinator is waiting for a device to update or leave the Space.",
		"warning",
	);
});

describe("incomplete counts for a Space other than the record's", () => {
	const warnings = () =>
		[...document.querySelectorAll(".project-record-warning")].map((item) => item.textContent);

	it("says this device isn't in a Space the memories sit in", async () => {
		await openPreview(preview({ unknown: ["space_not_counted:space-team"] }));

		expect(warnings()).toEqual(["Counts incomplete: this device isn't in Garden team"]);
	});

	it("names a Space whose members could not be read", async () => {
		await openPreview(preview({ unknown: ["memberships_unreadable:space-team"] }));

		expect(warnings()).toEqual(["Counts incomplete: can't read Garden team"]);
	});
});

describe("a Project whose new memories stay on this device", () => {
	const kept = {
		project_name: "garden",
		memories: 2,
		newest_at: "2026-12-29T10:00:00.000Z",
		reason: "no_record",
		name_source: "remote",
		remote: "example.com/team/garden",
	};
	const cell = () => mount.querySelector(".project-inventory-space")?.textContent;

	it.each([
		["admin", true, "Choose its Space and approve example.com/team/garden."],
		["member", false, "An admin chooses its Space and approves example.com/team/garden."],
	])("says so in the %s's row, with the step", async (_role, admin, step) => {
		routes[`GET ${PATH}`] = { body: { ...LIST, admin, records: [] } };
		routes[`GET ${PATH}/kept-local`] = { body: { items: [kept] } };

		await renderTab();

		expect(cell()).toContain(`New memories stay on this device${step}`);
	});

	it("says nothing for another Project, or once the report can't be read", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, records: [] } };
		routes[`GET ${PATH}/kept-local`] = { body: { items: [{ ...kept, project_name: "notes" }] } };
		await renderTab();
		expect(cell()).not.toContain("New memories");

		routes[`GET ${PATH}/kept-local`] = { body: { items: [kept] } };
		await act(async () => {
			await refreshProjectRecords();
		});
		expect(cell()).toContain("New memories stay on this device");

		delete routes[`GET ${PATH}/kept-local`];
		await act(async () => {
			await refreshProjectRecords();
		});
		expect(cell()).not.toContain("New memories");
	});

	it.each([
		[
			"a record that doesn't approve the remote",
			{ reason: "no_record" },
			[],
			"Choose Space to approve example.com/team/garden.",
		],
		[
			"a record that covers it",
			{ reason: "remote_not_approved" },
			["example.com/team/garden"],
			"This device applies the change at its next sync.",
		],
		[
			"a record and a name from a folder",
			{ reason: "no_record", name_source: "folder", remote: null },
			[],
			"To share them, set CODEMEM_PROJECT to “garden” where you work on it.",
		],
	])("says what is still needed with %s", async (_case, item, approved_remotes, step) => {
		const [record] = LIST.records;
		routes[`GET ${PATH}`] = {
			body: { ...LIST, records: [{ ...record, project_name: "garden", approved_remotes }] },
		};
		routes[`GET ${PATH}/kept-local`] = { body: { items: [{ ...kept, ...item }] } };

		await renderTab();

		expect(cell()).toContain(`New memories stay on this device${step}`);
	});
});

describe("opening Choose Space", () => {
	const withRemotes = (...approved_remotes: string[]) => ({
		body: { ...LIST, records: [{ ...LIST.records[0], approved_remotes }] },
	});

	it("reads the records again, and the page's older read doesn't replace them", async () => {
		// The page's own read gets an older list, which arrives after the dialog's read.
		routes[`GET ${PATH}?recent=1`] = withRemotes("example.com/team/old", "example.com/team/garden");
		routes[`GET ${PATH}`] = withRemotes("example.com/team/garden");
		const answer = globalThis.fetch;
		let arrive = () => {};
		const late = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (url === `${PATH}?recent=1`) await late;
			return answer(url, init);
		});
		const polled = refreshProjectRecords({ recent: true });
		const opened = openSpaceDialog("garden");
		await settle();

		await act(async () => {
			arrive();
			await Promise.all([polled, opened]);
		});

		const draft = recordDialog.value?.draft;
		expect(draft?.approvedRemotes).toEqual(["example.com/team/garden"]);
		expect(recordFor("garden")?.approved_remotes).toEqual(["example.com/team/garden"]);
	});
});
