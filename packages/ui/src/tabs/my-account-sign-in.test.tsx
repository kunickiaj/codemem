import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountOperation, AccountView } from "../lib/api/account";
import { MyAccount } from "./my-account";
import { operation, response, settle, status } from "./my-account-test-utils";
import { ownerAccount } from "./owner-recovery-test-utils";

const transport = vi.fn<typeof fetch>();
const rebindUrl = "https://coordinator.example/auth/rebind/start?attempt_id=a&start_code=b";
let view: AccountView;
let mount: HTMLDivElement;
let popup: {
	opener: unknown;
	close: ReturnType<typeof vi.fn>;
	location: { replace: ReturnType<typeof vi.fn> };
};

const buttons = () => [...mount.querySelectorAll<HTMLButtonElement>("button")];
const button = (name: string) => buttons().find((node) => node.textContent === name);
const summary = () => mount.querySelector("#my-account-summary")?.textContent ?? "";
const signInOperation = (patch: Partial<AccountOperation> = {}): AccountOperation => ({
	...operation("starting"),
	intent: "sign_in",
	...patch,
});
async function show() {
	await act(async () => {
		render(<MyAccount />, mount);
	});
	await settle();
}

beforeEach(() => {
	vi.useFakeTimers();
	view = status({ canSignIn: true });
	mount = document.createElement("div");
	document.body.append(mount);
	popup = { opener: {}, close: vi.fn(), location: { replace: vi.fn() } };
	vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
	vi.stubGlobal(
		"fetch",
		transport.mockReset().mockImplementation(async (url) => {
			if (url === "/api/account/session") return response({ version: 1, csrfToken: "token" });
			if (String(url).includes("link-status")) return response(view);
			if (String(url).endsWith("browser-url")) return response({ version: 1, url: rebindUrl });
			return response({ version: 1, operation: signInOperation(), current: true });
		}),
	);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("My Account device connection", () => {
	it("connects an eligible linked device only after the person chooses the existing sign-in flow", async () => {
		// Arrange: signed status offers connection for the current Identity.
		view = status({
			canConnectDevice: true,
			canSignIn: true,
			canLink: false,
			remote: {
				kind: "status",
				coordinatorId: "coordinator-one",
				identityId: "identity-one",
				authority: "controller_attestation",
				identityMatches: true,
				state: "linked",
				account: { email: "fixture@example.test" },
			},
		});
		await show();
		expect(
			transport.mock.calls.filter(([url]) => String(url).endsWith("link-operations")),
		).toHaveLength(0);
		expect(summary()).toContain("same account");
		expect(summary()).toContain("Your Identity and sharing access won’t change");
		// Act
		await act(async () => {
			button("Connect this device")?.click();
		});
		await settle();
		// Assert: this is the maintained Google/rebind ceremony, with no alternate identity choice.
		const starts = transport.mock.calls.filter(([url]) => String(url).endsWith("link-operations"));
		expect(starts).toHaveLength(1);
		expect(JSON.parse(String(starts[0][1]?.body))).toEqual({
			intent: "sign_in",
			groupId: "group-one",
			contextId: "context-one",
			coordinatorId: "coordinator-one",
			authority: "controller_attestation",
		});
		expect(button("Link Google account")).toBeUndefined();
	});

	it.each([false, undefined])(
		"does not offer connection without positive eligibility (%s)",
		async (eligible) => {
			// Arrange
			view = status({ canSignIn: true, canConnectDevice: eligible });
			// Act
			await show();
			// Assert
			expect(button("Connect this device")).toBeUndefined();
			expect(button("Switch this device with Google")?.disabled).toBe(false);
			expect(window.open).not.toHaveBeenCalled();
		},
	);

	it("does not dispatch connection while another operation is active", async () => {
		// Arrange
		view = status({ canConnectDevice: true, canSignIn: true, operation: signInOperation() });
		await show();
		// Act
		await act(async () => {
			button("Connect this device")?.click();
		});
		await settle();
		// Assert
		expect(button("Connect this device")).toBeUndefined();
		expect(
			transport.mock.calls.filter(([url]) => String(url).endsWith("link-operations")),
		).toHaveLength(0);
		expect(window.open).not.toHaveBeenCalled();
	});
});

describe("My Account sign-in", () => {
	it("puts linking first on an unlinked Identity and says what switching does", async () => {
		// Act
		await show();
		// Assert: signing in can't link an account that no Identity has.
		expect(button("Link Google account")?.className).toBe("settings-save");
		expect(button("Switch this device with Google")?.className).toBe("settings-button");
		expect(button("Sign in with Google")).toBeUndefined();
		expect(summary()).toBe(
			"No Google account is linked to this Identity. Link Google account adds one to it. If your account is already linked to another Identity, Switch this device with Google moves this device there after you confirm.",
		);
	});

	it.each([
		["Link Google account", "connect"],
		["Switch this device with Google", "sign_in"],
	])("starts %s as its own operation", async (label, intent) => {
		// Arrange
		await show();
		// Act
		await act(async () => {
			button(label)?.click();
		});
		await settle();
		// Assert
		const start = transport.mock.calls.find(([url]) => String(url).endsWith("link-operations"));
		expect(JSON.parse(String(start?.[1]?.body))).toMatchObject({ intent });
	});

	it("offers no switch where the Viewer can't switch this device", async () => {
		// Arrange
		view = status({ canSignIn: false });
		// Act
		await show();
		// Assert
		expect(button("Link Google account")?.disabled).toBe(false);
		expect(button("Switch this device with Google")).toBeUndefined();
		expect(summary()).not.toContain("Switch this device");
	});

	it("offers linking to a device that already switched once", async () => {
		// Arrange
		view = status({
			canSignIn: true,
			operation: signInOperation({
				state: "failed",
				failure: "device_already_bound",
				finishedAt: "2026-01-01T00:01:00Z",
			}),
		});
		// Act
		await show();
		// Assert
		expect(summary()).toContain("You can still link a Google account");
		expect(button("Link Google account")?.disabled).toBe(false);
	});

	it("offers linking when the coordinator can't switch this device", async () => {
		// Arrange
		view = status({
			canSignIn: true,
			operation: signInOperation({
				state: "failed",
				failure: "sign_in_unavailable",
				finishedAt: "2026-01-01T00:01:00Z",
			}),
		});
		// Act
		await show();
		// Assert
		expect(summary()).toContain("Link a Google account to its current Identity instead");
		expect(button("Link Google account")?.disabled).toBe(false);
	});

	it("offers to link the account when sign-in finds it isn't linked yet", async () => {
		// Arrange
		view = status({
			canSignIn: true,
			operation: signInOperation({
				state: "failed",
				failure: "account_not_linked",
				finishedAt: "2026-01-01T00:01:00Z",
			}),
		});
		// Act
		await show();
		// Assert
		expect(summary()).toContain("isn’t linked to an Identity yet. Choose Link Google account");
		expect(button("Link Google account")?.disabled).toBe(false);
	});

	it.each([
		["daily_limit", "today’s limit"],
		["current_identity_linked", "Unlink it first"],
	] as const)("names what to do after a %s refusal", async (failure, copy) => {
		// Arrange
		view = status({
			canSignIn: true,
			operation: signInOperation({ state: "failed", failure, finishedAt: "2026-01-01T00:01:00Z" }),
		});
		// Act
		await show();
		// Assert
		expect(summary()).toContain(copy);
		expect(button("Link this account")).toBeUndefined();
	});

	it.each([
		["switch_pending", "Restart the Viewer to check again"],
		["bind_unconfirmed", "Restart the Viewer, then check status."],
	] as const)(
		"tells the person to restart after an unclear outcome (%s)",
		async (failure, text) => {
			// Arrange
			view = status({
				canSignIn: true,
				operation: signInOperation({
					state: "outcome_unknown",
					failure,
					finishedAt: "2026-01-01T00:01:00Z",
				}),
			});
			// Act
			await show();
			// Assert
			expect(summary()).toContain(text);
		},
	);
});

describe("My Account sign-in on a device linked elsewhere", () => {
	it("offers sign-in so this device can manage its own linked account", async () => {
		// Arrange: this Identity is linked, but this device has no proof of its own.
		view = status({
			canSignIn: true,
			canLink: false,
			managementActions: { refresh: false, disconnect: false },
			remote: {
				kind: "status",
				coordinatorId: "coordinator-one",
				identityId: "identity-one",
				authority: "device_claim",
				identityMatches: true,
				state: "linked",
				account: null,
			},
		});
		await show();
		const before = summary();
		// Act
		await act(async () => {
			button("Sign in with Google")?.click();
		});
		await settle();
		// Assert
		expect(before).toBe(
			"Linked on another device. Sign in with Google to refresh or unlink it here too.",
		);
		const start = transport.mock.calls.find(([url]) => String(url).endsWith("link-operations"));
		expect(JSON.parse(String(start?.[1]?.body))).toMatchObject({ intent: "sign_in" });
	});
});

describe("My Account sign-in from the owner-only state", () => {
	it.each([true, false])(
		"dispatches recovered-owner null authority only when sign-in is allowed (%s)",
		async (allowed) => {
			// Arrange: owner evidence contains no Google profile and the ordinary actor still needs review.
			const owner = ownerAccount();
			view = {
				...owner,
				operation: null,
				canSignIn: allowed,
				canLink: false,
				ownerProjection: {
					...owner.ownerProjection,
					status: { ...owner.ownerProjection.status, profile: {} },
				},
				...(allowed
					? {
							signIn: {
								contextId: "own-recovered-context",
								coordinatorId: "coordinator-one",
								authority: null,
							},
						}
					: {}),
			};
			transport.mockImplementation(async (url) => {
				if (url === "/api/account/session") return response({ version: 1, csrfToken: "token" });
				if (String(url).includes("link-status")) return response(view);
				if (String(url).endsWith("browser-url")) return response({ version: 1, url: rebindUrl });
				return response({
					version: 1,
					operation: signInOperation({
						contextId: "own-recovered-context",
						state: "awaiting_browser",
						browserUrlAvailable: true,
					}),
					current: true,
				});
			});
			await show();
			// Act
			await act(async () => {
				button("Sign in with Google")?.click();
			});
			await settle();
			// Assert: the display context and withheld owner account must never become dispatch authority.
			const starts = transport.mock.calls.filter(([url]) =>
				String(url).endsWith("link-operations"),
			);
			if (allowed) {
				expect(starts).toHaveLength(1);
				expect(JSON.parse(String(starts[0][1]?.body))).toEqual({
					intent: "sign_in",
					groupId: owner.selectedGroupId,
					contextId: "own-recovered-context",
					coordinatorId: "coordinator-one",
					authority: null,
				});
				expect(popup.location.replace).toHaveBeenCalledWith(rebindUrl);
			} else {
				expect(starts).toHaveLength(0);
				expect(window.open).not.toHaveBeenCalled();
			}
			expect(mount.textContent).not.toContain("owner-a@example.test");
			expect(button("Link Google account")).toBeUndefined();
		},
	);

	it("opens Google for a sign-in that starts from this device's own Identity", async () => {
		// Arrange: this device runs as B; the coordinator confirmed A as the account owner.
		const owner = ownerAccount();
		const { operationContextId: _unused, ...withoutOperation } = owner;
		view = {
			...withoutOperation,
			operation: null,
			accountOwner: { ...owner.accountOwner, displayName: "Owner A" },
			canSignIn: true,
			signIn: {
				contextId: "own-context",
				coordinatorId: "coordinator-b",
				authority: "device_claim",
			},
		} as AccountView;
		const started = signInOperation({
			contextId: "own-context",
			groupId: owner.selectedGroupId ?? "",
			state: "awaiting_browser",
			browserUrlAvailable: true,
		});
		transport.mockImplementation(async (url) => {
			if (url === "/api/account/session") return response({ version: 1, csrfToken: "token" });
			if (String(url).includes("link-status")) return response(view);
			if (String(url).endsWith("browser-url")) return response({ version: 1, url: rebindUrl });
			return response({ version: 1, operation: started, current: true });
		});
		await show();
		const offer = summary();
		// Act
		await act(async () => {
			button("Sign in with Google")?.click();
		});
		await settle();
		// Assert
		expect(offer).toContain("Sign in with owner-a@example.test to switch this device to Owner A.");
		const start = transport.mock.calls.find(([url]) => String(url).endsWith("link-operations"));
		expect(JSON.parse(String(start?.[1]?.body))).toMatchObject({
			intent: "sign_in",
			contextId: "own-context",
			coordinatorId: "coordinator-b",
		});
		expect(popup.location.replace).toHaveBeenCalledWith(rebindUrl);
		expect(popup.close).not.toHaveBeenCalled();
	});
});

describe("My Account after a sign-in", () => {
	const unavailable = () => new Response("{}", { status: 503 });
	const switched = (identityLabel: string) =>
		status({
			canSignIn: false,
			contextId: "context-two",
			local: {
				deviceId: "device-one",
				fingerprint: "fingerprint",
				identityId: "identity-owner",
				identityLabel,
				deviceLabel: "Laptop",
			},
		});
	/** A running sign-in that the next poll reports as succeeded. */
	async function finishSignIn(options: { current: boolean; after: () => Response }) {
		view = status({ canSignIn: true, operation: signInOperation() });
		let finished = false;
		transport.mockImplementation(async (url) => {
			if (url === "/api/account/session") return response({ version: 1, csrfToken: "token" });
			if (String(url).includes("link-status")) return finished ? options.after() : response(view);
			finished = true;
			return response({
				version: 1,
				operation: signInOperation({ state: "succeeded", finishedAt: "2026-01-01T00:01:00Z" }),
				current: options.current,
			});
		});
		await show();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		await settle();
	}

	it("says it worked and names the Identity the device switched to", async () => {
		// Arrange / Act
		await finishSignIn({ current: false, after: () => response(switched("Owner")) });
		// Assert
		expect(summary()).toBe(
			"Sign-in worked. This device’s Identity is Owner (identity-owner). An admin may still have to include this device in a Team.",
		);
		expect(mount.textContent).not.toContain("original Identity");
	});

	it("says it worked when the device keeps its Identity", async () => {
		// Arrange / Act
		await finishSignIn({ current: true, after: () => response(status({ canSignIn: false })) });
		// Assert
		expect(summary()).toContain(
			"Sign-in worked. This device’s Identity is Local identity (identity-one).",
		);
	});

	it("names the Identity by its ID when the only name is a default one", async () => {
		// Arrange / Act
		await finishSignIn({ current: false, after: () => response(switched("local:device-one")) });
		// Assert
		expect(summary()).toContain("This device’s Identity is identity-owner.");
	});

	it("still says it worked when the new status can't be loaded", async () => {
		// Arrange / Act
		await finishSignIn({ current: false, after: unavailable });
		// Assert
		expect(summary()).toBe(
			"Sign-in worked. An admin may still have to include this device in a Team. Account status is unavailable right now. Check status again later.",
		);
	});
});

describe("My Account sign-in on a device under review", () => {
	const underReview = (patch: Partial<AccountView> = {}) =>
		status({
			canSignIn: true,
			canLink: false,
			blockedReason: "review_required",
			remote: {
				kind: "status",
				coordinatorId: "coordinator-one",
				identityId: null,
				authority: null,
				identityMatches: false,
				state: "review_required",
				account: null,
			},
			...patch,
		});
	const failed = (failure: NonNullable<AccountOperation["failure"]>) =>
		signInOperation({ state: "failed", failure, finishedAt: "2026-01-01T00:01:00Z" });
	const starts = () =>
		transport.mock.calls.filter(([url]) => String(url).endsWith("link-operations"));

	it("offers Sign in with Google and starts it", async () => {
		// Arrange
		view = underReview();
		await show();
		// Act
		await act(async () => {
			button("Sign in with Google")?.click();
		});
		await settle();
		// Assert
		expect(starts()).toHaveLength(1);
		expect(JSON.parse(String(starts()[0][1]?.body))).toMatchObject({
			intent: "sign_in",
			authority: null,
		});
	});

	it("says what sign-in does instead of asking for a coordinator check", async () => {
		// Arrange
		view = underReview();
		// Act
		await show();
		// Assert
		expect(summary()).toBe(
			"Sign in with Google to connect this device to your account. If the device needs to switch Identities, you’ll confirm first.",
		);
		expect(mount.textContent).not.toContain("What to check before linking");
	});

	it.each([
		["sign_in_unavailable", "Ask the person who runs the coordinator to check this device."],
		["device_already_bound", "Ask the person who runs the coordinator to check this device."],
		["current_identity_linked", "Sign in with that account instead"],
		["account_not_linked", "link it on a device that uses your Identity"],
		["sign_in_not_confirmed", "didn’t change. Try signing in again."],
	] as const)("names a next step it can take after %s", async (failure, text) => {
		// Arrange
		view = underReview({ operation: failed(failure) });
		// Act
		await show();
		// Assert: linking to the current Identity isn't available here.
		expect(summary()).toContain(text);
		expect(mount.textContent).not.toContain("current Identity instead");
		expect(mount.textContent).not.toContain("to connect this device to your account");
		expect(button("Link this account")).toBeUndefined();
		expect(button("Sign in with Google")?.disabled).toBe(false);
	});

	it("shows the command that fixes an unsafe state directory", async () => {
		// Arrange
		view = status({
			canSignIn: false,
			canLink: false,
			blockedReason: "review_required",
			remote: {
				kind: "unavailable",
				code: "account_owner_association_invalid",
				message:
					"/home/fixture/.codemem is writable by other users. Run `chmod go-w /home/fixture/.codemem`, then try again.",
			},
		});
		// Act
		await show();
		// Assert
		expect(summary()).toContain("chmod go-w /home/fixture/.codemem");
	});
});
