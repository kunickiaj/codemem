/* ADR 0009 slice 4: the Projects tab's Space column, Choose Space and preview dialogs. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../lib/notice", () => ({ showGlobalNotice: notice }));

import type { ProjectRecordPreview } from "../../lib/api/project-records";
import { ProjectRecordDialogHost } from "./ProjectRecordDialogs";
import { ProjectSpaceCell } from "./ProjectSpaceCell";
import { projectRecordsState, recordDialog, refreshProjectRecords } from "./project-record-state";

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

async function openPreview(reply: ProjectRecordPreview) {
	routes[`POST ${PATH}/preview`] = { body: { preview: reply } };
	await renderTab();
	await click("Choose Space");
	await click("Preview change");
}

const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

describe("the Space column", () => {
	it("shows the record's Space and the admin's Choose Space action", async () => {
		await renderTab();

		const cell = mount.querySelector(".project-inventory-space");
		expect(cell?.textContent).toBe("PersonalChoose Space");
	});

	it("shows nothing without a coordinator", async () => {
		routes[`GET ${PATH}`] = { body: { coordinator: false } };

		await renderTab();

		expect(mount.querySelector(".project-inventory-space")).toBeNull();
		expect(button("Choose Space")).toBeUndefined();
	});

	it("shows a member the cached record's Space and Coordinator admin only", async () => {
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

		expect(mount.querySelector(".project-inventory-space")?.textContent).toBe(
			"Garden teamCoordinator admin only",
		);
		expect(button("Choose Space")).toBeUndefined();
	});

	it("shows a member This device only without a cached record", async () => {
		routes[`GET ${PATH}`] = {
			body: { coordinator: true, admin: false, records: [], scopes: [] },
		};

		await renderTab();

		expect(mount.querySelector(".project-inventory-space")?.textContent).toBe(
			"This device onlyCoordinator admin only",
		);
	});

	it("says the coordinator can't be reached when an admin opens Choose Space offline", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, stale: true } };
		await renderTab();

		await click("Choose Space");

		expect(notice).toHaveBeenCalledWith("Can't reach the coordinator. Try again.", "warning");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("shows This device only for a Project without a record", async () => {
		routes[`GET ${PATH}`] = { body: { ...LIST, records: [] } };

		await renderTab();

		expect(mount.querySelector(".project-inventory-space-name")?.textContent).toBe(
			"This device only",
		);
	});
});

describe("Choose Space", () => {
	it("lists the Spaces, approved remotes and detected remotes with their counts", async () => {
		await renderTab();
		await click("Choose Space");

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

		await click("Choose Space");

		expect(document.querySelector<HTMLSelectElement>("#projectRecordSpace")?.value).toBe(
			"space-team",
		);
	});

	it("refuses a typed remote that is not a Git remote URL", async () => {
		await renderTab();
		await click("Choose Space");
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
		[404, "space_not_found", "Garden team no longer exists. Choose another Space."],
		[503, "coordinator_unavailable", "Can't reach the coordinator. Try again."],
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
		await click("Choose Space");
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
