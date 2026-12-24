/* Invitations to specific Projects are paused: each control explains why and sends no request, and
 * each place that takes a pasted invitation says so. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectScopeInventoryProject, ShareOperationReadModel } from "../lib/api/sync";
import { DevicePairingForm } from "./device-pairing-form";
import { openProjectShareFlow, renderProjectShareFlow } from "./project-sharing";
import { relationshipLabel } from "./projects/project-view";
import { RecipientPolicyInvitations } from "./recipient-policy-invitations";
import { ProjectShareOperations } from "./sync/components/project-share-operations";

const network = vi.fn(async () =>
	Response.json({ error: "project_shares_paused", detail: "Server text" }, { status: 409 }),
);
const project = {
	display_project: "api",
	guardrail_warnings: [],
	identity_source: "git_remote",
	memory_count: 3,
	read_only: false,
	workspace_identity: "git:https://git.example.invalid/acme/api.git",
} as unknown as ProjectScopeInventoryProject;

let mount: HTMLDivElement;

beforeEach(() => {
	vi.stubGlobal("fetch", network);
	network.mockClear();
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
});

const button = (label: string) => {
	const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label,
	);
	if (!match) throw new Error(`button missing: ${label}`);
	return match;
};

const click = (label: string) =>
	act(() => {
		button(label).focus();
		button(label).click();
	});

function paste(selector: string, value: string) {
	const field = document.querySelector<HTMLTextAreaElement>(selector);
	if (!field) throw new Error(`field missing: ${selector}`);
	act(() => {
		field.value = value;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

const explanation = () => document.getElementById("projectChangeDialog");

function renderInvitations() {
	const intent = { version: 1, teams: [], identities: [] } as unknown as Parameters<
		typeof RecipientPolicyInvitations
	>[0]["intent"];
	act(() => render(<RecipientPolicyInvitations intent={intent} />, mount));
}

it.each([
	["Projects", () => act(() => renderProjectShareFlow(mount, [project]))],
	["Sharing", renderInvitations],
])("explains the pause from %s, then gives focus back", async (_page, show) => {
	const label = "Project invitations paused…";
	show();

	click(label);

	expect(explanation()?.textContent).toContain("Invitations to specific Projects are paused");
	expect(explanation()?.textContent).toContain("Projects you already share keep syncing.");
	expect(document.getElementById("projectShareDialog")).toBeNull();
	click("Close explanation");
	await vi.waitFor(() => expect(document.activeElement).toBe(button(label)));
	expect(explanation()).toBeNull();
	expect(network).not.toHaveBeenCalled();
});

it("explains the pause for a chosen Project, even before Projects has loaded", () => {
	act(() => {
		expect(openProjectShareFlow([project.workspace_identity], "Mate")).toBe(true);
	});
	expect(explanation()).not.toBeNull();
	act(() => renderProjectShareFlow(mount, [project]));

	// Nothing was queued to open once Projects loads.
	expect(document.getElementById("projectShareDialog")).toBeNull();
	expect(network).not.toHaveBeenCalled();
});

it("says so when the invitation is reviewed in Sharing", async () => {
	renderInvitations();
	click("Review an invite");
	paste("#recipient-invitation-value", "codemem://join?invite=shared");
	click("Review invitation");

	await vi.waitFor(() =>
		expect(document.querySelector('[role="alert"]')?.textContent).toContain(
			"paused in this version, so this one can't be accepted",
		),
	);
});

it("says so when the invitation is pasted in Devices", async () => {
	act(() => render(<DevicePairingForm />, mount));
	paste("textarea", "codemem://join?invite=shared");
	click("Review pairing");

	await vi.waitFor(() =>
		expect(mount.textContent).toContain("paused in this version, so this one can't be accepted"),
	);
	expect(mount.textContent).not.toContain("project_shares_paused");
});

it("shows a paused share without an action or an alert", () => {
	const lifecycle = {
		state: "paused",
		label: "Paused",
		explanation: "Setup won't continue.",
		primary_action: null,
	} as const;
	const person = { actor_id: "identity-mate", display_name: "Mate" };
	const operation = {
		operation_id: "share_a",
		person,
		devices: [],
		projects: [{ display_name: "api", existing_memory_count: 3 }],
		lifecycle,
	} as unknown as ShareOperationReadModel;

	act(() =>
		render(
			<ProjectShareOperations
				onAdvance={vi.fn()}
				onReload={vi.fn(async () => undefined)}
				operations={[operation]}
			/>,
			mount,
		),
	);

	expect(mount.textContent).toContain("Setup paused");
	expect(mount.textContent).toContain("Setup won't continue.");
	expect(mount.querySelector("button, [role='alert']")).toBeNull();
	expect(relationshipLabel({ person, lifecycle })).toBe("Sharing setup with Mate is paused");
});
