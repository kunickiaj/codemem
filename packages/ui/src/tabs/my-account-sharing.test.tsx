import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as account from "../lib/api/account";
import type { RecipientPolicyIntentGraphV1 } from "../lib/api/sync";
import { deferred, operation, privateUrl, settle, status } from "./my-account-test-utils";
import {
	mountRecipientPolicySharing,
	type RecipientPolicySharingOptions,
} from "./recipient-policy-sharing";

vi.mock("../lib/api/account", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/api/account")>()),
	getAccountStatus: vi.fn(),
	startAccountLink: vi.fn(),
	getAccountOperation: vi.fn(),
	getAccountBrowserUrl: vi.fn(),
	cancelAccountLink: vi.fn(),
}));

const graph: RecipientPolicyIntentGraphV1 = {
	version: 1,
	identities: [
		{
			version: 1,
			identityId: "identity-one",
			displayName: "Local identity",
			kind: "personal",
			verification: "local",
			status: "active",
			mergedIntoIdentityId: null,
		},
	],
	teams: [{ version: 1, teamId: "team-one", displayName: "Example Team", status: "active" }],
	teamMemberships: [],
	identityDevices: [],
	projectRecipients: [],
};
let mount: HTMLDivElement;
function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Required Sharing test element or request is missing");
	return value;
}
const card = () =>
	required(mount.querySelector<HTMLElement>('section[aria-labelledby="my-account-heading"]'));
const tabs = () => [...mount.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
function button(name: string) {
	const found = [...card().querySelectorAll<HTMLButtonElement>("button")].find(
		(node) => node.textContent === name,
	);
	if (!found) throw new Error(`Missing account button: ${name}`);
	return found;
}
async function show(options: RecipientPolicySharingOptions = {}, intent = graph) {
	await act(async () => mountRecipientPolicySharing(mount, [], intent, options));
	await settle();
}
async function click(name: string) {
	await act(async () => button(name).click());
	await settle();
}
function assertSharingNavigation() {
	const [teams, identities, received] = tabs();
	act(() => teams.click());
	act(() => {
		teams.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
	});
	expect(identities.getAttribute("aria-selected")).toBe("true");
	expect(document.activeElement).toBe(identities);
	act(() => received.click());
	expect(received.getAttribute("aria-selected")).toBe("true");
	expect(
		mount.querySelector<HTMLElement>(`#${received.getAttribute("aria-controls")}`)?.hidden,
	).toBe(false);
	act(() => teams.click());
	expect(teams.getAttribute("aria-selected")).toBe("true");
}
function assertNoAccountWrites() {
	expect(account.startAccountLink).not.toHaveBeenCalled();
	expect(account.cancelAccountLink).not.toHaveBeenCalled();
	expect(account.getAccountBrowserUrl).not.toHaveBeenCalled();
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	vi.stubGlobal(
		"fetch",
		vi.fn(() => {
			throw new Error("Unexpected network request");
		}),
	);
	vi.mocked(account.getAccountStatus).mockResolvedValue(status());
	vi.mocked(account.startAccountLink).mockResolvedValue({ version: 1, operation: operation() });
	vi.mocked(account.getAccountBrowserUrl).mockResolvedValue({ version: 1, url: privateUrl });
	vi.spyOn(window, "open").mockReturnValue(null);
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

// Sharing loads the Spaces lists on its own. The account card makes no other request.
const SPACE_READS = ["/api/sync/space-placement", "/api/sync/space-access"];
const onlySpacesRead = () =>
	vi.mocked(fetch).mock.calls.every(([path]) => SPACE_READS.includes(String(path)));

describe("My Account inside Sharing", () => {
	it("places a uniquely labelled independent card before the unchanged recipient views", async () => {
		// Arrange
		const expectedLabels = ["Teams 1", "Identities 1", "From other devices 0", "Invitations"];
		// Act
		await show();
		// Assert: the actual child is not part of the recipient tab panels.
		const heading = required(card().querySelector("h3"));
		expect(heading.textContent).toBe("My Account");
		expect(mount.querySelectorAll(`#${heading.id}`)).toHaveLength(1);
		expect(card().getAttribute("aria-labelledby")).toBe(heading.id);
		const tablist = required(mount.querySelector('[role="tablist"][aria-label="Sharing views"]'));
		expect(heading.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
		for (const panel of mount.querySelectorAll('[role="tabpanel"]')) {
			expect(heading.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
		}
		expect(tabs().map((tab) => tab.textContent)).toEqual(expectedLabels);
		expect(card().closest('[role="tabpanel"]')).toBeNull();
		expect(card().querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
		expect(account.getAccountStatus).toHaveBeenCalledTimes(1);
		expect(account.getAccountOperation).not.toHaveBeenCalled();
		assertNoAccountWrites();
		expect(onlySpacesRead()).toBe(true);
	});

	it.each(["loading", "loadError", "refreshError"] as const)(
		"keeps account status and refresh independent of Sharing %s",
		async (state) => {
			// Arrange
			await show({ [state]: true });
			const heading = card().querySelector("h3");
			// Act
			await click("Check status");
			// Assert: account refresh neither remounts nor changes the recipient error/loading state.
			expect(card().querySelector("h3")).toBe(heading);
			expect(card().textContent).toContain("No Google account is linked");
			expect(account.getAccountStatus).toHaveBeenCalledTimes(2);
			expect(
				mount.querySelector(".recipient-policy-sharing-state, .loading-card-list"),
			).not.toBeNull();
			assertSharingNavigation();
			assertNoAccountWrites();
		},
	);

	it.each(["pending", "unavailable", "unsupported", "review_required"] as const)(
		"does not gate Sharing navigation or project actions on account %s",
		async (state) => {
			// Arrange
			const onReviewDevices = vi.fn();
			if (state === "pending")
				vi.mocked(account.getAccountStatus).mockReturnValue(
					deferred<account.AccountView>().promise,
				);
			if (state === "unavailable")
				vi.mocked(account.getAccountStatus).mockRejectedValue(
					new account.AccountRequestError(503, "request_failed"),
				);
			if (state === "unsupported")
				vi.mocked(account.getAccountStatus).mockResolvedValue(
					status({ canLink: false, remote: { kind: "unsupported" } }),
				);
			if (state === "review_required")
				vi.mocked(account.getAccountStatus).mockResolvedValue(
					status({
						canLink: false,
						remote: {
							kind: "status",
							coordinatorId: "coordinator-one",
							identityId: null,
							authority: null,
							identityMatches: false,
							state: "review_required",
							account: null,
						},
					}),
				);
			// Act
			await show({ coordinatorEnrollmentIssueCount: 1, onReviewDevices });
			act(() =>
				required(
					mount.querySelector<HTMLButtonElement>(
						'aside[aria-labelledby="sharing-coordinator-reconciliation-heading"] button',
					),
				).click(),
			);
			// Assert
			expect(onReviewDevices).toHaveBeenCalledExactlyOnceWith();
			assertSharingNavigation();
			const manage = mount.querySelector<HTMLButtonElement>(
				'button[aria-label="Manage projects for Example Team"]',
			);
			expect(manage).not.toBeNull();
			expect(manage?.disabled).toBe(false);
			expect(card().querySelector('[role="status"]')?.textContent).toBeTruthy();
			if (state === "pending") expect(card().textContent).toContain("Checking account status");
			if (state === "unavailable") expect(card().textContent).toContain("unavailable right now");
			if (state === "review_required") {
				expect(card().querySelector('[role="status"]')?.textContent).toBe(
					"This device can’t link Google yet. Check that you opened the right Codemem profile, then ask the person who runs the coordinator to check this device.",
				);
				const details = required(
					card().querySelector<HTMLDetailsElement>("details.recipient-policy-management-details"),
				);
				expect(details.open).toBe(false);
				expect(details.querySelector("summary")?.textContent).toBe("What to check before linking");
				const steps = [...details.querySelectorAll("ol > li")].map((step) => step.textContent);
				expect(steps[0]).toMatch(/profile and coordinator/);
				expect(steps[1]).toMatch(/person who runs the coordinator.*device.*existing account link/);
				expect(steps[2]).toContain("Check status");
				expect(card().textContent).not.toMatch(
					/review-device-owner|enroll-owner|one-time owner review|administrator|credential/i,
				);
				expect(button("Link Google account").disabled).toBe(true);
				expect(button("Check status").disabled).toBe(false);
			} else expect(card().querySelector("details.recipient-policy-management-details")).toBeNull();
			assertNoAccountWrites();
		},
	);
});

describe("Verified Google labels in Sharing", () => {
	it.each([
		[
			"missing profile metadata",
			status({
				remote: {
					kind: "status",
					coordinatorId: "coordinator-one",
					identityId: "identity-one",
					identityMatches: true,
					authority: "device_claim",
					state: "linked",
					account: null,
				},
			}),
		],
		[
			"revoked link",
			status({
				remote: {
					kind: "status",
					coordinatorId: "coordinator-one",
					identityId: "identity-one",
					identityMatches: true,
					authority: "device_claim",
					state: "revoked",
					account: { displayName: "Former Person" },
				},
			}),
		],
		[
			"another Identity",
			status({
				remote: {
					kind: "status",
					coordinatorId: "coordinator-one",
					identityId: "identity-two",
					identityMatches: true,
					authority: "device_claim",
					state: "linked",
					account: { displayName: "Other Person" },
				},
			}),
		],
	] as const)("does not use an unverified Google label for %s", async (_reason, view) => {
		vi.mocked(account.getAccountStatus).mockResolvedValue(view);
		await show();
		const identityCard = required(
			mount.querySelector<HTMLElement>(".recipient-policy-sharing-identity-card"),
		);
		expect(identityCard.querySelector("h3")?.textContent).toBe("Local identity");
		expect(identityCard.textContent).toContain("Local identity");
		expect(identityCard.textContent).not.toContain("Verified Google account");
		expect(identityCard.textContent).not.toContain("Codemem Identity ID:");
	});
});

describe("My Account data and lifetime inside Sharing", () => {
	it.each([true, false])(
		"shows Google account data only for a matched Identity (%s)",
		async (identityMatches) => {
			// Arrange
			vi.mocked(account.getAccountStatus).mockResolvedValue(
				status({
					canLink: false,
					remote: {
						kind: "status",
						coordinatorId: "coordinator-one",
						identityId: "identity-one",
						identityMatches,
						authority: "device_claim",
						state: "linked",
						account: { displayName: "Example Person", email: "fake@example.test" },
					},
				}),
			);
			// Act
			await show(
				{},
				{
					...graph,
					teamMemberships: [
						{
							version: 1,
							teamId: "team-one",
							identityId: "identity-one",
							role: "member",
							status: "active",
						},
					],
				},
			);
			// Assert
			expect(card().textContent?.includes("fake@example.test")).toBe(identityMatches);
			expect(card().textContent?.includes("Example Person")).toBe(identityMatches);
			const identityCard = required(
				mount.querySelector<HTMLElement>(".recipient-policy-sharing-identity-card"),
			);
			const teamCard = required(
				mount.querySelector<HTMLElement>(".recipient-policy-sharing-team-card"),
			);
			expect(teamCard.textContent).toContain(
				identityMatches ? "Member · Example Person" : "Member · Local identity",
			);
			expect(identityCard.querySelector("h3")?.textContent).toBe(
				identityMatches ? "Example Person" : "Local identity",
			);
			const visibleName = identityMatches ? "Example Person" : "Local identity";
			expect(
				identityCard.querySelector(`button[aria-label="Manage projects for ${visibleName}"]`),
			).not.toBeNull();
			expect(identityCard.textContent).toContain(
				identityMatches ? "Verified Google account" : "Local identity",
			);
			if (identityMatches) {
				const technicalDetails = required(identityCard.querySelector("details"));
				expect(technicalDetails.open).toBe(false);
				expect(technicalDetails.querySelector("summary")?.textContent).toBe("Technical details");
				expect(technicalDetails.textContent).toContain("Codemem Identity ID: identity-one");
			} else expect(identityCard.textContent).not.toContain("Verified Google account");
			for (const text of ["Local identity", "Laptop", "https://coordinator.example"])
				expect(card().textContent).toContain(text);
			expect(card().textContent).not.toContain("Link Google account");
			expect(card().querySelector("input, select, textarea")).toBeNull();
			expect(card().textContent).not.toMatch(/rename|unlink|administrator/i);
			assertNoAccountWrites();
		},
	);

	it.each([true, false])(
		"honors server canLink=%s without automatically starting",
		async (canLink) => {
			// Arrange
			vi.mocked(account.getAccountStatus).mockResolvedValue(status({ canLink }));
			// Act
			await show();
			// Assert
			expect(button("Link Google account").disabled).toBe(!canLink);
			expect(window.open).not.toHaveBeenCalled();
			assertNoAccountWrites();
		},
	);

	it("retains an active account flow and private URL delivery across Sharing rerenders", async () => {
		// Arrange
		vi.mocked(account.startAccountLink).mockResolvedValue({
			version: 1,
			operation: operation("awaiting_browser"),
		});
		await show();
		await click("Link Google account");
		const originalCard = card();
		// Act: both data and options change while the same Sharing mount remains alive.
		await show({ refreshError: true }, { ...graph, identities: [...graph.identities] });
		// Assert
		expect(card()).toBe(originalCard);
		expect(button("Cancel linking").disabled).toBe(false);
		expect(button("Open Google sign-in")).toBeTruthy();
		expect(account.getAccountStatus).toHaveBeenCalledTimes(1);
		expect(account.startAccountLink).toHaveBeenCalledExactlyOnceWith(
			"group-one",
			"context-one",
			{ authority: "device_claim", coordinatorId: "coordinator-one", intent: "connect" },
			expect.any(AbortSignal),
		);
		expect(account.getAccountBrowserUrl).toHaveBeenCalledTimes(1);
		expect(card().innerHTML).not.toContain(privateUrl);
		expect(account.cancelAccountLink).not.toHaveBeenCalled();
	});

	it("aborts a local pending status request on unmount without backend cancellation", async () => {
		// Arrange
		const pending = deferred<account.AccountView>();
		vi.mocked(account.getAccountStatus).mockReturnValue(pending.promise);
		await show();
		const signal = required(vi.mocked(account.getAccountStatus).mock.calls[0][1]);
		expect(signal.aborted).toBe(false);
		// Act
		act(() => render(null, mount));
		pending.resolve(status());
		await settle();
		// Assert
		expect(signal.aborted).toBe(true);
		expect(mount.textContent).toBe("");
		assertNoAccountWrites();
	});
});
