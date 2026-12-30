import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pushToast } from "../components/primitives/toast";
import type {
	LearningDetail,
	LearningPage,
	LearningPreferenceRequest,
	LearningRequest,
} from "../lib/api/learning";
import { createRefreshSessionOwner } from "../lib/refresh-session";
import { createLearningTab } from "./learning";

vi.mock("../components/primitives/toast", () => ({ pushToast: vi.fn() }));
const saved = (message: string) =>
	vi.waitFor(() => expect(pushToast).toHaveBeenCalledWith(message));

const id = "a".repeat(64);
const amended = "b".repeat(64);
const token = "c".repeat(64);
const repositoryIdentity = "/first/fixture/.git";
const destination = "/second/fixture/.git";
let inventory: string[];
let activity: string[] | undefined;
const evidence = { memoryId: 42, memoryRev: 3, origin: "correction", excerpt: "Use the wrapper." };
const page: LearningPage = {
	items: [
		{
			displayRevision: id,
			channel: "review",
			status: "pending",
			version: 0,
			title: "A wrapper lesson",
			hasConflict: true,
		},
		{
			displayRevision: amended,
			channel: "shadow",
			status: "pending",
			version: 0,
			title: "A shadow lesson",
			hasConflict: false,
		},
	],
	next: null,
};
const makeDetail = (overrides: Partial<LearningDetail> = {}): LearningDetail => ({
	displayRevision: id,
	channel: "review",
	approvalToken: token,
	state: {
		displayRevision: id,
		channel: "review",
		version: 0,
		status: "pending",
		approvalNeedsRefresh: false,
		correction: null,
		scope: null,
		snoozeUntilMs: null,
	},
	claims: [
		{
			role: "supports",
			scope: null,
			source: evidence,
			evidence: [{ ...evidence, excerpt: "The wrapper fails in CI.", role: "opposes" }],
		},
	],
	...overrides,
});

let root: HTMLElement;
let tab: ReturnType<typeof createLearningTab>;
let send: ReturnType<typeof vi.fn<(request: LearningRequest) => Response | Promise<Response>>>;
let preferences: ReturnType<
	typeof vi.fn<(request: LearningPreferenceRequest) => Response | Promise<Response>>
>;
const muted = { ownerBinding: "d".repeat(64), enabledChannels: [] };
const json = (data: unknown, status = 200) => Response.json(data, { status });

beforeEach(() => {
	vi.mocked(pushToast).mockClear();
	inventory = [repositoryIdentity, destination];
	activity = undefined;
	root = document.createElement("main");
	document.body.append(root);
	tab = createLearningTab(root);
	preferences = vi.fn(() => json(muted));
	send = vi.fn(({ operation }) => {
		if (operation.kind === "list") return json(page);
		if (operation.kind === "decide")
			return json({
				...makeDetail().state,
				displayRevision: operation.displayRevision,
				version: operation.expectedVersion + 1,
			});
		return json(makeDetail());
	});
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string, options: RequestInit = {}) => {
			if (url === "/api/account/session") return Promise.resolve(json({ csrfToken: "test-csrf" }));
			if (url.startsWith("/api/sync/projects?"))
				return Promise.resolve(
					json({
						projects: [
							...inventory.map((repository_identity) => ({
								repository_identity,
								display_project: "fixture",
							})),
							{ repository_identity: null, display_project: "missing identity" },
						],
						has_more: false,
					}),
				);
			if (url !== "/api/account/learning") throw new Error("Unexpected request");
			expect(new Headers(options.headers).get("X-Codemem-Account-Csrf")).toBe("test-csrf");
			expect(options.cache).toBe("no-store");
			const parsed = JSON.parse(String(options.body));
			if (parsed.operation.kind === "projectActivity") {
				const repositories: string[] = parsed.operation.repositories;
				return Promise.resolve(
					json({ active: repositories.filter((id) => !activity || activity.includes(id)) }),
				);
			}
			const body: LearningRequest | LearningPreferenceRequest = parsed;
			return Promise.resolve("repositoryIdentity" in body ? send(body) : preferences(body));
		}),
	);
});

afterEach(() => {
	tab.leave();
	root.remove();
	vi.unstubAllGlobals();
});

function searchProjects(query: string) {
	const picker = root.querySelector<HTMLInputElement>('.learning-picker input[role="combobox"]');
	if (!picker) throw new Error("Missing project picker");
	act(() => {
		picker.value = query;
		picker.dispatchEvent(new Event("input", { bubbles: true }));
	});
	return picker;
}

function choose(identity: string) {
	const picker = searchProjects(identity);
	for (const key of ["ArrowDown", "Enter"]) {
		act(() => {
			picker.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
		});
	}
}

function checkbox(label: string) {
	const input = [...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
		(item) => item.labels?.[0]?.textContent?.trim() === label,
	);
	if (!input) throw new Error(`Missing preference: ${label}`);
	return input;
}

it.each(["present", "missing"] as const)(
	"restores focus on Back when the originating second lesson is %s",
	async (origin) => {
		await selectProject();
		send.mockReturnValueOnce(
			json(
				makeDetail({
					displayRevision: amended,
					state: { ...makeDetail().state, displayRevision: amended },
				}),
			),
		);
		await act(async () => press("Review evidence: A shadow lesson"));
		await shown(evidence.excerpt);
		expect(document.activeElement?.id).toBe("learning-detail");
		if (origin === "missing") send.mockReturnValueOnce(json({ ...page, items: [page.items[0]] }));
		const back = [...root.querySelectorAll("button")].find(
			(button) => button.textContent === "Back to queue",
		);
		if (!back) throw new Error("Missing Back to queue");
		back.focus();
		await act(async () => back.click());
		await shown("Recent activity");
		if (origin === "present")
			expect(document.activeElement?.textContent).toBe("Review evidence: A shadow lesson");
		else expect(document.activeElement?.id).toBe("learning-heading");
	},
);

it.each(["heading", "preferences"] as const)(
	"restores focus on a later page only if focus stayed on the heading (current: %s)",
	async (current) => {
		const later = { ...page, items: [page.items[1]] };
		send.mockReturnValueOnce(json({ ...page, items: [page.items[0]], next: id }));
		await selectProject();
		send.mockReturnValueOnce(json(later));
		await act(async () => press("Next page"));
		await shown("A shadow lesson");
		send.mockReturnValueOnce(
			json(
				makeDetail({
					displayRevision: amended,
					state: { ...makeDetail().state, displayRevision: amended },
				}),
			),
		);
		await act(async () => press("Review evidence: A shadow lesson"));
		await shown(evidence.excerpt);
		let finish!: (response: Response) => void;
		send.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await act(async () => press("Back to queue"));
		expect(send).toHaveBeenLastCalledWith({
			repositoryIdentity,
			operation: { kind: "list", after: id },
		});
		const nextFocus = checkbox("Questions");
		if (current === "preferences") nextFocus.focus();
		await act(async () => finish(json(later)));
		await shown("A shadow lesson");
		if (current === "preferences") expect(document.activeElement).toBe(nextFocus);
		else expect(document.activeElement?.textContent).toBe("Review evidence: A shadow lesson");
	},
);

it("shows one global switch before project selection and uses the latest binding to turn it off", async () => {
	preferences.mockReturnValueOnce(json({ ...muted, adaptive: { enabled: false, binding: id } }));
	await act(async () => {
		await tab.refresh();
	});
	const control = () => root.querySelector<HTMLInputElement>('input[role="switch"]');
	expect(root.querySelectorAll('[role="switch"]')).toHaveLength(1);
	expect(control()?.checked).toBe(false);
	preferences.mockReturnValueOnce(json({ ...muted, adaptive: { enabled: true, binding: token } }));
	await act(async () => control()?.click());
	await saved("Adaptive learning is on.");
	expect(control()?.checked).toBe(true);
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "setAdaptive", binding: id, enabled: true },
	});
	preferences.mockReturnValueOnce(
		json({ ...muted, adaptive: { enabled: false, binding: amended } }),
	);
	await act(async () => control()?.click());
	await saved("Adaptive learning is off.");
	expect(control()?.checked).toBe(false);
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "setAdaptive", binding: token, enabled: false },
	});
});

it("discloses the subscription before sending consent with the single switch", async () => {
	const subscription = { provider: "codex", model: "gpt-6-luna", consent: amended };
	preferences.mockReturnValueOnce(
		json({ ...muted, adaptive: { enabled: false, binding: id, subscription } }),
	);
	await act(async () => {
		await tab.refresh();
	});
	await shown("Codex subscription");
	expect(root.querySelector("#adaptive-help")?.textContent).toContain("gpt-6-luna");
	expect(root.querySelector("#adaptive-help")?.textContent).toContain("same repository");
	expect(root.querySelector("#adaptive-help")?.textContent).toContain("each repository separately");
	preferences.mockReturnValueOnce(
		json({ ...muted, adaptive: { enabled: true, binding: token, subscription } }),
	);
	await act(async () => root.querySelector<HTMLInputElement>('input[role="switch"]')?.click());
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "setAdaptive", binding: id, enabled: true, consent: amended },
	});
});

it("previews corrections before consent and uses the compact switch for withdrawal", async () => {
	const snapshot = (binding: string, enabled: boolean, reviewed: boolean) =>
		json({
			...muted,
			adaptive: {
				enabled: true,
				binding: id,
				subscription: { provider: "claude", model: "claude-haiku-5-5" },
				corrections: { binding, enabled, reviewed },
			},
		});
	preferences.mockReturnValueOnce(snapshot(id, false, false));
	await act(async () => {
		await tab.refresh();
	});
	await shown("Before: The shards job");
	await shown("After: The shards job");
	await shown("OpenCode can send your model a newer fact verified in the same repository");
	expect(root.querySelectorAll('[role="switch"]')).toHaveLength(1);
	expect(preferences).toHaveBeenCalledExactlyOnceWith({ operation: { kind: "preferences" } });
	preferences.mockReturnValueOnce(snapshot(token, true, true));
	await act(async () => press("Allow automatic corrections"));
	await saved("Automatic corrections allowed.");
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "setCorrections", enabled: true, binding: id },
	});
	expect(root.textContent).not.toContain("Before: The shards job");
	expect(checkbox("Replace outdated guidance").checked).toBe(true);
	await shown("Turning this off takes effect the next time OpenCode retrieves memories");
	preferences.mockReturnValueOnce(snapshot(amended, false, true));
	await act(async () => checkbox("Replace outdated guidance").click());
	await saved("Automatic corrections are off.");
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "setCorrections", enabled: false, binding: token },
	});
	expect(checkbox("Replace outdated guidance").checked).toBe(false);
	expect(checkbox("Adaptive learning").checked).toBe(true);
});

it("shows when comparisons stop without asking users to reset discovery", async () => {
	preferences.mockReturnValueOnce(
		json({ ...muted, adaptive: { enabled: true, binding: id, comparisonPaused: true } }),
	);
	await act(async () => {
		await tab.refresh();
	});
	await shown("Background comparisons are paused.");
	expect(root.querySelector("#adaptive-help")?.textContent).not.toContain(
		"turn adaptive learning off",
	);
});

it("explains how to resume discovery without adding a second switch", async () => {
	preferences.mockReturnValueOnce(
		json({
			...muted,
			adaptive: { enabled: true, binding: id, discoveryPaused: true },
		}),
	);
	await act(async () => {
		await tab.refresh();
	});
	await shown("Turn adaptive learning off and back on");
	expect(root.querySelectorAll('[role="switch"]')).toHaveLength(1);
	expect(root.querySelector("details")?.textContent).toContain("Start a new session");
});

it("keeps the adaptive switch focusable and blocks repeat activation during a save", async () => {
	preferences.mockReturnValueOnce(json({ ...muted, adaptive: { enabled: false, binding: id } }));
	await act(async () => {
		await tab.refresh();
	});
	const control = root.querySelector<HTMLInputElement>('input[role="switch"]');
	if (!control) throw new Error("Missing adaptive switch");
	let finish!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	control.focus();
	await act(async () => control.click());
	expect(control.disabled).toBe(false);
	expect(control.getAttribute("aria-disabled")).toBe("true");
	await act(async () => control.click());
	expect(control.checked).toBe(false);
	expect(preferences).toHaveBeenCalledTimes(2);
	await act(async () => finish(json({ ...muted, adaptive: { enabled: true, binding: token } })));
	await saved("Adaptive learning is on.");
	expect(document.activeElement).toBe(control);
	expect(control.checked).toBe(true);
	expect(control.getAttribute("aria-disabled")).not.toBe("true");
});

it.each(["during save", "during recovery", "never"])(
	"respects keyboard movement %s when an adaptive save conflicts",
	async (move) => {
		const initial = { ...muted, noticeOwner: token, adaptive: { enabled: true, binding: id } };
		preferences.mockReturnValueOnce(json(initial));
		await act(async () => {
			await tab.refresh();
		});
		let fail!: (response: Response) => void;
		let recover!: (response: Response) => void;
		preferences
			.mockReturnValueOnce(
				new Promise<Response>((resolve) => {
					fail = resolve;
				}),
			)
			.mockReturnValueOnce(
				new Promise<Response>((resolve) => {
					recover = resolve;
				}),
			);
		const control = checkbox("Adaptive learning");
		const notices = checkbox("Notices");
		control.focus();
		await act(async () => control.click());
		if (move === "during save") notices.focus();
		await act(async () => fail(json({}, 409)));
		await shown("Adaptive learning changed");
		expect(root.querySelector('[role="switch"]')).toBeNull();
		const status = root.querySelector("#learning-preference-status");
		expect(document.activeElement).toBe(move === "during save" ? notices : status);
		if (move === "during recovery") notices.focus();
		await act(async () =>
			recover(
				json({
					...initial,
					ownerBinding: amended,
					adaptive: { enabled: false, binding: amended },
				}),
			),
		);
		const fresh = await vi.waitFor(() => checkbox("Adaptive learning"), { interval: 5 });
		expect(fresh.checked).toBe(false);
		expect(document.activeElement).toBe(move === "never" ? fresh : notices);
	},
);

it("refreshes a stale correction preview without retrying permission", async () => {
	preferences.mockReturnValueOnce(
		json({
			...muted,
			adaptive: {
				enabled: true,
				binding: id,
				subscription: { provider: "codex", model: "gpt-6-luna" },
				corrections: { binding: token, enabled: false, reviewed: false },
			},
		}),
	);
	await act(async () => {
		await tab.refresh();
	});
	preferences
		.mockReturnValueOnce(json({}, 409))
		.mockReturnValueOnce(json({ ...muted, adaptive: { enabled: false, binding: amended } }));
	await act(async () => press("Allow automatic corrections"));
	await shown("Correction preferences changed.");
	expect(checkbox("Adaptive learning").checked).toBe(false);
	expect(root.textContent).not.toContain("Allow automatic corrections");
	expect(preferences).toHaveBeenCalledTimes(3);
	expect(preferences).toHaveBeenLastCalledWith({ operation: { kind: "preferences" } });
});

it("announces a stale adaptive change outside delivery preferences", async () => {
	const initial = { ...muted, adaptive: { enabled: false, binding: id } };
	preferences.mockReturnValueOnce(json(initial));
	await act(async () => {
		await tab.refresh();
	});
	preferences.mockReturnValueOnce(json({}, 409)).mockReturnValueOnce(json(initial));
	await act(async () => root.querySelector<HTMLInputElement>('input[role="switch"]')?.click());
	await shown("Adaptive learning changed");
	const status = root.querySelector("#learning-preference-status");
	expect(status?.textContent).toContain("Adaptive learning changed");
	expect(status?.getAttribute("role")).toBe("status");
	expect(status?.closest("fieldset")).toBeNull();
});

it("puts lessons and training before settings and keeps consent and usage visible", async () => {
	preferences.mockImplementation(() =>
		json({
			...muted,
			adaptive: {
				enabled: true,
				binding: id,
				subscription: { provider: "codex", model: "gpt-6-luna" },
				corrections: { binding: token, enabled: false, reviewed: false },
			},
			budget: { binding: amended, limit: 20, attempts: 4, clockPaused: true },
		}),
	);
	await selectProject();
	const headings = [...root.querySelectorAll("h3")].map((heading) => heading.textContent);
	expect(headings.indexOf("Needs review")).toBeLessThan(headings.indexOf("Interactive training"));
	expect(headings.indexOf("Interactive training")).toBeLessThan(
		headings.indexOf("Learning settings"),
	);
	const panel = checkbox("Notices").closest("details");
	expect(panel?.open).toBe(false);
	expect(panel?.contains(root.querySelector("#learning-limit"))).toBe(true);
	for (const selector of [
		"#adaptive-help",
		"#correction-help",
		"#comparison-usage",
		"#learning-preference-status",
	]) {
		expect(root.querySelector(selector)?.closest("details")).toBeNull();
	}
	await shown("Comparisons paused. Check your device date.");
});

it("keeps the expanded preferences and focused limit draft through a lesson poll", async () => {
	const budget = { binding: amended, limit: 20, attempts: 4, clockPaused: false };
	preferences.mockImplementation(() => json({ ...muted, budget }));
	await selectProject();
	const limit = root.querySelector<HTMLInputElement>("#learning-limit");
	const panel = limit?.closest("details");
	if (!limit || !panel) throw new Error("Missing limit preferences");
	panel.open = true;
	limit.focus();
	limit.value = "31";
	budget.attempts = 5;
	await act(async () => {
		await tab.revalidate();
	});
	expect(root.querySelector("#learning-limit")).toBe(limit);
	expect(document.activeElement).toBe(limit);
	expect(limit.value).toBe("31");
	expect(panel.open).toBe(true);
	expect(root.querySelector("#comparison-usage")?.textContent).toContain("5 used today");
});

it.each(["same", "budget", "owner"])(
	"restores only matching drafts after a manual refresh (%s)",
	async (change) => {
		const snapshot = {
			...muted,
			budget: { binding: id, limit: 20, attempts: 2, clockPaused: false },
		};
		preferences.mockImplementation(() => json(snapshot));
		await act(async () => {
			await tab.refresh();
		});
		const input = () => root.querySelector<HTMLInputElement>("#learning-limit");
		const limit = input();
		const panel = limit?.closest("details");
		if (!limit || !panel) throw new Error("Missing limit preferences");
		panel.open = true;
		limit.value = "31";
		if (change === "budget") snapshot.budget.binding = amended;
		if (change === "owner") snapshot.ownerBinding = token;
		await act(async () => {
			await tab.refresh();
		});
		expect(input()?.value).toBe(change === "same" ? "31" : "20");
		expect(input()?.closest("details")?.open).toBe(change !== "owner");
	},
);

it("offers labeled, native owner preferences while no repository is selected", async () => {
	await act(async () => {
		await tab.refresh();
	});
	expect(send).not.toHaveBeenCalled();
	expect(preferences).toHaveBeenCalledExactlyOnceWith({ operation: { kind: "preferences" } });
	for (const label of ["Questions", "Notices", "Digests"])
		expect(checkbox(label).checked).toBe(false);
	const notices = checkbox("Notices");
	notices.closest("details")?.querySelector("summary")?.click();
	notices.focus();
	expect(document.activeElement).toBe(notices);
	preferences.mockReturnValueOnce(json({ ...muted, enabledChannels: ["notice"] }));
	await act(async () => notices.click());
	await saved("Delivery preference saved: Notices.");
	expect(root.querySelector("#learning-preference-status")?.textContent).toBe("");
	expect(pushToast).toHaveBeenCalledTimes(1);
	expect(checkbox("Notices").checked).toBe(true);
	expect(document.activeElement).toBe(notices);
	expect(preferences).toHaveBeenLastCalledWith({
		operation: {
			kind: "setPreference",
			channel: "notice",
			enabled: true,
			ownerBinding: muted.ownerBinding,
		},
	});
	expect(root.textContent).toContain("all your projects on this device");
	expect(root.textContent).toContain("Notifications and agent questions aren’t available yet");
});

it("never confirms a delivery preference when the response does not reflect the change", async () => {
	await act(async () => {
		await tab.refresh();
	});
	await act(async () => checkbox("Notices").click());
	await shown("Could not check learning preferences");
	expect(root.querySelector("#learning-preference-status")?.closest("details")).toBeNull();
	expect(root.querySelector("#learning-preference-status")?.classList.contains("sr-only")).toBe(
		false,
	);
	expect(pushToast).not.toHaveBeenCalled();
});

it("clears the previous owner's preferences after a stale write and reloads without retrying it", async () => {
	preferences.mockReturnValueOnce(json({ ...muted, enabledChannels: ["notice"] }));
	await act(async () => {
		await tab.refresh();
	});
	expect(checkbox("Notices").checked).toBe(true);
	const next = { ...muted, ownerBinding: "e".repeat(64), enabledChannels: ["digest"] };
	preferences.mockReturnValueOnce(json({}, 409)).mockReturnValueOnce(json(next));
	await act(async () => checkbox("Notices").click());
	await vi.waitFor(() => expect(checkbox("Digests").checked).toBe(true));
	expect(checkbox("Notices").checked).toBe(false);
	expect(root.querySelector("#learning-preference-status")?.textContent).toContain(
		"The local owner changed. Your preference was not saved.",
	);
	expect(
		preferences.mock.calls.filter(([{ operation }]) => operation.kind === "setPreference"),
	).toHaveLength(1);
});

it("reloads only the queue after a stale detail poll, without moving preference focus", async () => {
	preferences.mockImplementation(() => json({ ...muted, enabledChannels: ["notice"] }));
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	const focused = checkbox("Notices");
	focused.focus();
	const previousReads = preferences.mock.calls.length;
	let finish!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	send.mockReturnValueOnce(json({}, 409));
	let refreshing: Promise<boolean> | undefined;
	await act(async () => {
		refreshing = tab.revalidate();
	});
	await shown("evidence changed");
	expect(checkbox("Notices")).toBe(focused);
	expect(document.activeElement).toBe(focused);
	expect(preferences.mock.calls.length).toBe(previousReads + 1);
	await act(async () => {
		finish(json({ ...muted, enabledChannels: ["notice"] }));
		await refreshing;
	});
});

it("keeps focus and the same checkbox nodes, without stale values, after a failed preference poll", async () => {
	preferences.mockReturnValueOnce(json({ ...muted, enabledChannels: ["notice"] }));
	await act(async () => {
		await tab.refresh();
	});
	const focused = checkbox("Notices");
	focused.focus();
	expect(focused.checked).toBe(true);
	preferences.mockReturnValueOnce(json({}, 403));
	await act(async () => {
		await tab.revalidate();
	});
	expect(checkbox("Notices")).toBe(focused);
	expect(document.activeElement).toBe(focused);
	expect(focused.checked).toBe(false);
	expect(focused.getAttribute("aria-disabled")).toBe("true");
	await act(async () => focused.click());
	expect(focused.checked).toBe(false);
	expect(
		preferences.mock.calls.filter(([{ operation }]) => operation.kind === "setPreference"),
	).toHaveLength(0);
});

it("ignores an old owner response after leaving and then refreshing Learning", async () => {
	await act(async () => {
		await tab.refresh();
	});
	let finish!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => {
		void tab.revalidate();
	});
	tab.leave();
	await act(async () => {
		await tab.refresh();
	});
	await act(async () => finish(json({ ...muted, enabledChannels: ["notice"] })));
	expect(checkbox("Notices").checked).toBe(false);
});
async function shownStyled(label: string, style: string) {
	await shown(label);
	const button = [...root.querySelectorAll("button")].find((item) => item.textContent === label);
	expect(button?.classList).toContain(style);
}
function press(label: string) {
	const button = [...root.querySelectorAll("button")].find((item) =>
		item.textContent?.startsWith(label),
	);
	if (!button) throw new Error(`Missing button: ${label}`);
	button.click();
}
const shown = (text: string) =>
	vi.waitFor(() => expect(root.textContent).toContain(text), { interval: 5 });
function poll() {
	return tab.revalidate();
}
function field(name: string) {
	const input = root.querySelector<HTMLInputElement>(`input[name="${name}"]`);
	if (!input?.form) throw new Error(`Missing field: ${name}`);
	return input;
}
function save(input: HTMLInputElement) {
	input.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}
async function selectProject() {
	await act(async () => {
		await tab.refresh();
	});
	choose(repositoryIdentity);
	await shown("A wrapper lesson");
}

it("shows feedback on demand and offers deletion but no undo after withdrawal", async () => {
	await act(async () => {
		await tab.refresh();
	});
	const anchor = crypto.randomUUID();
	const entry = {
		anchor,
		token,
		startedAt: "2026-12-19T10:00:00Z",
		active: true,
		ratings: [{ target: anchor, rating: "missing" }],
	};
	const current = { enabled: true, binding: id, attempts: [entry], next: null };
	preferences.mockReturnValueOnce(json(current));
	await act(async () => press("Manage training and feedback"));
	await shown("Something was missing");
	expect(checkbox("Interactive training").checked).toBe(true);
	preferences.mockReturnValueOnce(json({ enabled: false, binding: amended })).mockReturnValueOnce(
		json({
			...current,
			enabled: false,
			binding: amended,
			attempts: [{ ...entry, active: false }],
		}),
	);
	await act(async () => checkbox("Interactive training").click());
	await shown("Previous training period");
	expect(root.textContent).not.toContain("Undo rating");
	await act(async () => press("Delete feedback"));
	await shown("Confirm deletion");
	expect(
		[...root.querySelectorAll("button.danger")].map(({ textContent }) => textContent),
	).toContain("Confirm deletion");
	preferences
		.mockReturnValueOnce(json({ saved: true }))
		.mockReturnValueOnce(json({ ...current, enabled: false, binding: amended, attempts: [] }));
	await act(async () => press("Confirm deletion"));
	await shown("No saved ratings");
	expect(preferences).toHaveBeenCalledWith({
		operation: { kind: "eraseTraining", binding: amended, anchor, token },
	});
});

it("names rated memories and deletes all feedback only after confirmation", async () => {
	await act(async () => {
		await tab.refresh();
	});
	const rated = (fields: object) => ({ target: crypto.randomUUID(), rating: "wrong", ...fields });
	const entry = {
		anchor: crypto.randomUUID(),
		token,
		startedAt: "2026-12-19T10:00:00Z",
		active: true,
		ratings: [rated({ memory: "Printer setup" }), rated({ memory: null })],
	};
	const page = { enabled: true, binding: id, attempts: [entry], next: null };
	preferences.mockReturnValueOnce(json(page));
	await act(async () => press("Manage training and feedback"));
	await shown("Printer setup: Wrong");
	await shown("Memory unavailable: Wrong");
	const calls = preferences.mock.calls.length;
	await act(async () => press("Delete all feedback"));
	await shown("Delete every rating and correction note on this device");
	expect(document.activeElement?.textContent).toBe("Cancel");
	await act(async () => press("Cancel"));
	expect(document.activeElement?.textContent).toBe("Delete all feedback");
	await act(async () => press("Delete all feedback"));
	expect(preferences).toHaveBeenCalledTimes(calls);
	preferences
		.mockReturnValueOnce(json({ saved: true }))
		.mockReturnValueOnce(json({ ...page, attempts: [] }));
	await act(async () => press("Confirm deletion"));
	await shown("No saved ratings");
	expect(preferences).toHaveBeenCalledWith({
		operation: { kind: "eraseAllTraining", binding: id },
	});
});

it.each(["undo", "delete"])("keeps the older feedback page after %s", async (action) => {
	await act(async () => {
		await tab.refresh();
	});
	const before = crypto.randomUUID();
	const entry = {
		anchor: crypto.randomUUID(),
		token,
		startedAt: "2026-12-19T10:00:00Z",
		active: true,
		ratings: [{ target: crypto.randomUUID(), rating: "wrong" }],
	};
	const older = { enabled: true, binding: id, attempts: [entry], next: null };
	preferences
		.mockReturnValueOnce(json({ ...older, next: before }))
		.mockReturnValueOnce(json(older))
		.mockReturnValueOnce(json({ saved: true }))
		.mockReturnValueOnce(json({ ...older, attempts: [] }));
	await act(async () => press("Manage training and feedback"));
	await shown("Older ratings");
	await act(async () => press("Older ratings"));
	await shown("Undo rating");
	if (action === "delete") await act(async () => press("Delete feedback"));
	await act(async () => press(action === "delete" ? "Confirm deletion" : "Undo rating"));
	await shown("Feedback history");
	expect(preferences).toHaveBeenLastCalledWith({ operation: { kind: "trainingHistory", before } });
});

it("clears stale feedback after an undo conflict and never retries the write", async () => {
	await act(async () => {
		await tab.refresh();
	});
	const anchor = crypto.randomUUID(),
		target = crypto.randomUUID();
	const entry = {
		anchor,
		token,
		startedAt: "2026-12-19T10:00:00Z",
		active: true,
		ratings: [{ target, rating: "incorrect_replacement" }],
	};
	preferences
		.mockClear()
		.mockReturnValueOnce(json({ enabled: true, binding: id, attempts: [entry], next: null }))
		.mockReturnValueOnce(json({}, 409));
	await act(async () => press("Manage training and feedback"));
	await shown("Incorrect replacement");
	await act(async () => press("Undo rating"));
	await shown("Could not verify feedback");
	expect(root.textContent).not.toContain("Incorrect replacement");
	expect(preferences).toHaveBeenCalledTimes(2);
	expect(preferences).toHaveBeenLastCalledWith({
		operation: { kind: "undoTraining", binding: id, anchor, token, target },
	});
});

it.each(["saved", "disconnected"])("handles a proposed relationship rating: %s", async (result) => {
	const subscription = { provider: "codex", model: "gpt-6-luna" };
	preferences.mockImplementation(() =>
		json({ ...muted, adaptive: { enabled: true, binding: id, subscription } }),
	);
	const suggestion = {
		id,
		kind: "qualifies",
		rationale: "Only on Windows.",
		provider: "codex",
		requestedModel: subscription.model,
		newer: { title: "Current", body: "New setting." },
		earlier: { title: "Old", body: "Previous setting." },
	};
	const queue = (rating: string | null, token: string) =>
		json({ ...page, comparisons: { binding: id, proposals: [{ ...suggestion, rating, token }] } });
	send.mockReturnValueOnce(queue(null, token));
	await selectProject();
	const summary = [...root.querySelectorAll("summary")].find((s) =>
		s.textContent?.includes("Current"),
	);
	if (!summary) throw new Error("Missing proposal");
	summary.click();
	const proposal = summary.closest("details");
	expect(
		Array.from(proposal?.querySelectorAll("blockquote") ?? [], (node) => node.textContent),
	).toEqual(["Previous setting.", "New setting."]);
	expect(proposal?.textContent).toMatch(
		/Original passage.*Proposed condition.*Only on Windows.*does not edit either memory.*Is this relationship accurate/s,
	);
	summary.focus();
	if (result === "disconnected") {
		send.mockRejectedValueOnce(new Error("Disconnected"));
		await act(async () => press("Unsure"));
		await shown("Could not confirm the rating. Refresh to check whether it was saved.");
		return;
	}
	send
		.mockReturnValueOnce(json({ id, rating: "unsure" }))
		.mockReturnValueOnce(queue("unsure", amended));
	await act(async () => press("Unsure"));
	await shown("Your rating: Unsure");
	expect(document.activeElement?.closest("details")?.open).toBe(true);
	expect(document.activeElement?.textContent).toContain("Current");
	expect(send).toHaveBeenCalledWith({
		repositoryIdentity,
		operation: { kind: "rateComparison", id, token, rating: "unsure" },
	});
	send.mockReturnValueOnce(json({ id, rating: null })).mockReturnValueOnce(queue(null, token));
	await act(async () => press("Undo rating"));
	await shown("Rating removed.");
	expect(send).toHaveBeenCalledWith({
		repositoryIdentity,
		operation: { kind: "rateComparison", id, token: amended, rating: "undo" },
	});
});

it.each([
	[true, "Git history confirms the setting changed"],
	[false, "Git history was inconclusive"],
	[undefined, "No Git check recorded."],
] as const)("shows a historical Git check separately from ratings: %s", async (matched, label) => {
	const subscription = { provider: "codex", model: "gpt-6-luna" };
	preferences.mockImplementation(() =>
		json({ ...muted, adaptive: { enabled: true, binding: id, subscription } }),
	);
	const proposal = {
		id,
		kind: "supersedes",
		rationale: "Setting changed.",
		provider: "codex",
		requestedModel: subscription.model,
		newer: { title: "Updated", body: "New setting." },
		earlier: { title: "Original", body: "Old setting." },
		checkout:
			matched === undefined ? undefined : { branch: "release", commit: "123456789abc", matched },
	};
	send.mockReturnValueOnce(json({ ...page, comparisons: { binding: id, proposals: [proposal] } }));
	await selectProject();
	await shown(label);
	if (matched !== undefined) expect(root.textContent).toContain("release at 123456789abc");
});

it("distinguishes proposed relationships from guidance and hides evidence on opt-out", async () => {
	const subscription = { provider: "codex", model: "gpt-6-luna" };
	preferences.mockImplementation(() =>
		json({ ...muted, adaptive: { enabled: true, binding: id, subscription } }),
	);
	const proposal = {
		id: token,
		kind: "qualifies",
		rationale: "Only on Windows.",
		provider: "codex",
		requestedModel: subscription.model,
		newer: { title: "New setting", body: "Use the wrapper on Windows." },
		earlier: { title: "Original setting", body: "Use the compiler directly." },
	};
	send.mockReturnValueOnce(json({ ...page, comparisons: { binding: id, proposals: [proposal] } }));
	await selectProject();
	await shown("Proposed relationships");
	const summary = [...root.querySelectorAll("summary")].find((item) =>
		item.textContent?.includes("New setting"),
	);
	if (!summary) throw new Error("Missing comparison summary");
	summary.click();
	const details = summary.closest("details");
	expect(details?.open).toBe(true);
	expect(details?.textContent).toContain("Only on Windows.");
	expect(details?.textContent).toContain("Use the compiler directly.");
	expect(details?.textContent).toContain("Use the wrapper on Windows.");
	expect(details?.textContent).toContain("gpt-6-luna");
	expect(details?.querySelector("button")).toBeNull();
	preferences.mockReturnValueOnce(
		json({ ...muted, adaptive: { enabled: false, binding: amended } }),
	);
	await act(async () => checkbox("Adaptive learning").click());
	expect(root.textContent).not.toContain("Only on Windows.");
});

const replacementScope = {
	projectKey: repositoryIdentity,
	version: 1,
	validFrom: "2026-01-01T00:00:00.000Z",
	validUntil: null,
	taskKey: "test",
	tool: "runner",
	toolVersion: "2",
	branch: null,
	environment: "ci",
};
const replacementSource = {
	...evidence,
	field: "body_text",
	start: 0,
	end: evidence.excerpt.length,
	scope: replacementScope,
};
const adaptiveOn = { ...muted, adaptive: { enabled: true, binding: id } };
const prefix = "Before testing:\n";
const standing = {
	...replacementSource,
	body: `${prefix}${evidence.excerpt}\nAfter testing, clean up.`,
	start: prefix.length,
	end: prefix.length + evidence.excerpt.length,
	action: "standing_project",
	previewToken: token,
};

async function openStanding(response: Response | Promise<Response>, action = "standing_project") {
	preferences.mockImplementation(() => json(adaptiveOn));
	await selectProject();
	const summary = [...root.querySelectorAll("summary")].find(
		(node) => node.textContent === "Standing instructions",
	);
	if (!summary) throw new Error("Missing standing instruction controls");
	summary.click();
	summary.parentElement?.querySelector("button")?.focus();
	expect(summary.parentElement?.querySelector("input")).toBeNull();
	send.mockReturnValueOnce(
		json({
			items: [{ memoryId: 42, excerpt: evidence.excerpt, action, previewToken: token }],
			next: null,
		}),
	);
	await act(async () => press("Show confirmed evidence"));
	await shown(evidence.excerpt);
	expect(send.mock.lastCall?.[0]).toEqual({
		repositoryIdentity,
		operation: { kind: "listStanding", binding: id },
	});
	send.mockReturnValueOnce(response);
	await act(async () =>
		press(action === "withdraw" ? "Review existing instruction" : "Preview standing instruction"),
	);
	return summary;
}

it.each(["standing_project", "withdraw"])(
	"shows the confirmed passage in context before submitting only the previewed decision: %s",
	async (action) => {
		const summary = await openStanding(json({ ...standing, action }), action);
		const withdraw = action === "withdraw";
		const label = withdraw ? "Withdraw standing instruction" : "Confirm standing instruction";
		await shownStyled(label, withdraw ? "danger" : "settings-save");
		expect(send.mock.calls.at(-1)?.[0]).toEqual({
			repositoryIdentity,
			operation: { kind: "previewStanding", memoryId: 42 },
		});
		const panel = summary.parentElement;
		expect(document.activeElement).toBe(panel?.querySelector("h3"));
		expect(panel?.textContent).toContain("Confirmed correction");
		expect(panel?.textContent).not.toContain("Memory 42");
		expect(panel?.textContent).toContain(repositoryIdentity);
		expect(panel?.querySelector("blockquote")?.textContent).toBe(standing.body);
		expect(panel?.querySelector("mark")?.textContent).toBe(evidence.excerpt);
		expect([...root.querySelectorAll("details dl dd")].map((node) => node.textContent)).toEqual([
			"test",
			"Any branch",
			"runner",
			"2",
			"ci",
		]);
		expect(panel?.textContent).toContain(
			`From ${new Date(replacementScope.validFrom).toLocaleString()} · No expiry`,
		);
		expect(panel?.textContent).not.toContain(token);
		send.mockReturnValueOnce(json({ saved: true, action, memoryId: 42 }));
		await act(async () => press(label));
		await shown(
			withdraw ? "Standing instruction withdrawn." : "Standing instruction saved locally.",
		);
		expect(send.mock.calls.at(-1)?.[0]).toEqual({
			repositoryIdentity,
			operation: { kind: "confirmStanding", memoryId: 42, action, previewToken: token },
		});
		expect(panel?.querySelector("mark")).toBeNull();
		expect(document.activeElement).toBe(summary);
	},
);

it.each([
	{ scope: { ...replacementScope, projectKey: "other" } },
	{ scope: { ...replacementScope, branch: undefined } },
	{ scope: { ...replacementScope, tool: null, toolVersion: "2" } },
	{ scope: { ...replacementScope, tool: " " } },
	{ scope: { ...replacementScope, validUntil: "invalid" } },
	{ memoryId: 43 },
	{ field: "title" },
	{ body: "different passage" },
	{ body: standing.body.padEnd(16385) },
	{ start: 0, end: evidence.excerpt.length },
	{ action: "replace" },
	{ origin: "assistant" },
	{ previewToken: "bad" },
	{ previewToken: amended },
	{ action: "withdraw" },
])("rejects a mismatched or incomplete standing preview (case %#)", async (change) => {
	await openStanding(json({ ...standing, ...change }));
	await shown("Could not verify the instruction");
	expect(root.querySelector("mark")).toBeNull();
	expect(root.textContent).not.toContain("Confirm standing instruction");
});

it.each(["conflict", "wrong action", "wrong memory"])(
	"discards a standing preview on confirmation failure: %s",
	async (failure) => {
		const summary = await openStanding(json(standing));
		await shown("Confirm standing instruction");
		send.mockReturnValueOnce(
			json(
				{
					saved: true,
					action: failure === "wrong action" ? "withdraw" : standing.action,
					memoryId: failure === "wrong memory" ? 43 : 42,
				},
				failure === "conflict" ? 409 : 200,
			),
		);
		await act(async () => press("Confirm standing instruction"));
		await shown("Preview the memory again to check whether the change was saved.");
		expect(document.activeElement).toBe(summary);
		expect(root.querySelector("mark")).toBeNull();
		expect(root.textContent).not.toContain("Confirm standing instruction");
		expect(
			send.mock.calls.filter(([{ operation }]) => operation.kind === "confirmStanding"),
		).toHaveLength(1);
	},
);

it.each([
	{ ...adaptiveOn, ownerBinding: amended },
	{ ...adaptiveOn, adaptive: { enabled: true, binding: amended } },
])("discards standing previews when the owner or adaptive version changes: %j", async (next) => {
	const summary = await openStanding(json(standing));
	await shown("Confirm standing instruction");
	await act(async () => {
		await poll();
	});
	expect(summary.isConnected).toBe(true);
	preferences.mockReturnValueOnce(json(next));
	await act(async () => {
		await poll();
	});
	expect(summary.isConnected).toBe(false);
	expect(root.textContent).toContain("Standing instructions");
	expect(root.textContent).not.toContain("Confirm standing instruction");
	expect(root.querySelector("mark")).toBeNull();
});

it("keeps a standing save through a queue reload and a lesson review", async () => {
	send.mockReturnValueOnce(json({ ...page, next: amended }));
	const summary = await openStanding(json(standing));
	await shown("Confirm standing instruction");
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => press("Confirm standing instruction"));
	await vi.waitFor(() => expect(send.mock.lastCall?.[0].operation.kind).toBe("confirmStanding"));
	await act(async () => press("Next page"));
	await shown("A wrapper lesson");
	expect(summary.isConnected).toBe(true);
	await act(async () => press("Review evidence"));
	await shown("The wrapper fails in CI.");
	await act(async () => finish(json({ saved: true, memoryId: 42, action: standing.action })));
	await shown("Standing instruction saved locally.");
	expect(send.mock.calls.filter(([r]) => r.operation.kind === "confirmStanding")).toHaveLength(1);
	expect(document.activeElement?.id).toBe("learning-detail");
});

it("keeps a standing preview open while saving a delivery preference", async () => {
	const summary = await openStanding(json(standing));
	await shown("Confirm standing instruction");
	let finish!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => checkbox("Questions").click());
	expect(summary.isConnected).toBe(true);
	await act(async () => finish(json(adaptiveOn)));
	expect(summary.isConnected).toBe(true);
	expect(root.textContent).toContain("Confirm standing instruction");
});

it("removes standing instructions as soon as opt-out starts and keeps focus on the switch", async () => {
	await openStanding(json(standing));
	await shown("Confirm standing instruction");
	let finish!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	const control = checkbox("Adaptive learning");
	control.focus();
	await act(async () => control.click());
	expect(root.textContent).not.toContain("Standing instructions");
	await act(async () => finish(json({ ...muted, adaptive: { enabled: false, binding: amended } })));
	await saved("Adaptive learning is off.");
	expect(root.textContent).not.toContain("Standing instructions");
	expect(document.activeElement).toBe(control);
});

it("preserves focus outside a pending standing preview and cancels without saving", async () => {
	let finish!: (response: Response) => void;
	const summary = await openStanding(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	const control = checkbox("Adaptive learning");
	control.focus();
	await act(async () => finish(json(standing)));
	await shown("Confirm standing instruction");
	expect(document.activeElement).toBe(control);
	const cancel = [...root.querySelectorAll("button")].find(
		(button) => summary.parentElement?.contains(button) && button.textContent === "Cancel",
	);
	if (!cancel) throw new Error("Missing standing cancel button");
	await act(async () => cancel.click());
	expect(document.activeElement).toBe(summary);
	expect(root.querySelector("mark")).toBeNull();
	expect(send.mock.calls.at(-1)?.[0].operation.kind).toBe("previewStanding");
});

it("ignores a late standing preview after changing projects", async () => {
	let finish!: (response: Response) => void;
	const summary = await openStanding(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await vi.waitFor(() =>
		expect(send.mock.calls.at(-1)?.[0].operation.kind).toBe("previewStanding"),
	);
	choose("/second/fixture/.git");
	await shown("A wrapper lesson");
	await act(async () => finish(json(standing)));
	expect(summary.isConnected).toBe(false);
	expect(root.textContent).toContain("Standing instructions");
	expect(root.textContent).not.toContain("Confirm standing instruction");
	expect(root.querySelector("mark")).toBeNull();
});

const replacementPreview = {
	action: "replace",
	previewToken: token,
	replacement: replacementSource,
	original: {
		...replacementSource,
		memoryId: 8,
		origin: "explicit_request",
		excerpt: "Old advice.",
		end: 11,
	},
};

async function chooseOriginal() {
	await selectProject();
	send.mockReturnValueOnce(
		json(
			makeDetail({
				claims: [
					{
						generatedFromConfirmation: true,
						role: "supports",
						source: evidence,
						scope: replacementScope,
						evidence: [],
					},
				],
			}),
		),
	);
	await act(async () => press("Review evidence"));
	await shown("Choose original lesson");
	send.mockReturnValueOnce(json({ ...page, next: token }));
	await act(async () => press("Choose original lesson"));
	await shown("No other lessons on this page");
	send.mockReturnValueOnce(
		json({
			items: [
				{
					...page.items[0],
					displayRevision: amended,
					hasConflict: false,
					title: "Original advice",
				},
			],
			next: null,
		}),
	);
	await act(async () => press("Next lessons"));
	await shown("Original advice");
	expect(send.mock.lastCall?.[0].operation).toEqual({ kind: "list", after: token });
	const picker = root.querySelector<HTMLSelectElement>('select[name="originalLesson"]');
	if (!picker) throw new Error("Missing original picker");
	await act(async () => {
		picker.value = amended;
		picker.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

it.each([
	["personal_preference", "Personal preference"],
	["project_convention", "Project convention"],
	["other_preference", "Someone else's preference"],
	["fact", "Fact"],
	["unknown", "Not identified"],
	[undefined, "Not identified"],
] as const)("shows who or what a lesson describes: %s", async (subject, label) => {
	await selectProject();
	send.mockReturnValueOnce(
		json(
			makeDetail({
				claims: [
					{ role: "supports", source: evidence, scope: replacementScope, subject, evidence: [] },
				],
			}),
		),
	);
	await act(async () => press("Review evidence"));
	await shown(`Describes: ${label}`);
});

it("shows what each side of a replacement describes", async () => {
	await chooseOriginal();
	const { original, replacement } = replacementPreview;
	send.mockReturnValueOnce(
		json({
			...replacementPreview,
			original: { ...original, subject: "project_convention" },
			replacement: { ...replacement, subject: "unknown" },
		}),
	);
	await act(async () => press("Preview replacement"));
	await shown("Old advice.");
	const pair = root.querySelector('[aria-labelledby="replacement-heading"]')?.textContent;
	expect(pair).toContain("Describes: Project convention");
	expect(pair).toContain("Describes: Not identified");
});

it.each(["replace", "withdraw"])("previews both passages before confirming %s", async (action) => {
	await chooseOriginal();
	send.mockReturnValueOnce(json({ ...replacementPreview, action }));
	await act(async () => press("Preview replacement"));
	await shown("Old advice.");
	const passages = root.querySelectorAll('[aria-labelledby="replacement-heading"] blockquote');
	expect(Array.from(passages, (quote) => quote.textContent)).toEqual([
		replacementPreview.original.excerpt,
		replacementPreview.replacement.excerpt,
	]);
	expect(root.textContent).toContain("Scope version 1");
	expect(send.mock.lastCall?.[0].operation).toEqual({
		kind: "previewReplacement",
		replacement: id,
		original: amended,
	});
	send.mockReturnValueOnce(json({ action, saved: true }));
	await act(async () => press(action === "replace" ? "Confirm replacement" : "Confirm withdrawal"));
	await shown(action === "replace" ? "Replacement confirmed." : "Replacement withdrawn.");
	expect(send.mock.lastCall?.[0]).toEqual({
		repositoryIdentity,
		operation: {
			kind: "confirmReplacement",
			replacement: id,
			original: amended,
			action,
			previewToken: token,
		},
	});
	expect(root.textContent).not.toContain("Old advice.");
});

it("drops a stale replacement preview without retrying", async () => {
	await chooseOriginal();
	send.mockReturnValueOnce(json(replacementPreview));
	await act(async () => press("Preview replacement"));
	await shown("Old advice.");
	send.mockReturnValueOnce(json({}, 409));
	await act(async () => press("Confirm replacement"));
	await shown("Could not verify the replacement");
	expect(root.textContent).not.toContain("Old advice.");
	expect(root.textContent).toContain("Choose original lesson");
	expect(send.mock.calls.filter(([r]) => r.operation.kind === "confirmReplacement")).toHaveLength(
		1,
	);
});

it.each([
	{ scope: { ...replacementScope, projectKey: "other" } },
	{ scope: { ...replacementScope, toolVersion: null } },
	{ memoryId: 8 },
	{ end: 1 },
	{ origin: "explicit_request" },
])("withholds both passages on an invalid correction %#", async (change) => {
	await chooseOriginal();
	send.mockReturnValueOnce(
		json({ ...replacementPreview, replacement: { ...replacementSource, ...change } }),
	);
	await act(async () => press("Preview replacement"));
	await shown("Could not verify the replacement");
	expect(root.textContent).not.toContain("Old advice.");
	expect(root.textContent).not.toContain("Confirm replacement");
});

const evidenceDraft = {
	memoryId: 42,
	sourceKind: "correction",
	conditions: { taskKey: "configure", tool: "checks", toolVersion: "2" },
	excerpt: "Use\nthe wrapper.",
	validUntil: null,
};
const evidencePreview = {
	memoryId: 42,
	memoryRev: 3,
	requestKey: "514c25df-a591-4a80-a11d-e4c4b28a729b",
	previewToken: token,
	validFrom: "2026-01-01T00:00:00.000Z",
	start: 17,
	end: 34,
	excerpt: "Use\r\nthe wrapper.",
};

async function openEvidence() {
	await selectProject();
	const kind = root.querySelector<HTMLSelectElement>('select[name="sourceKind"]');
	const panel = kind?.closest("details");
	if (!kind?.form || !panel) throw new Error("Missing evidence form");
	panel.open = true;
	kind.value = "correction";
	const inputs = { memoryId: "42", ...evidenceDraft.conditions, excerpt: evidenceDraft.excerpt };
	for (const [name, value] of Object.entries(inputs)) {
		const control = kind.form.elements.namedItem(name);
		if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement))
			throw new Error(`Missing evidence field: ${name}`);
		control.value = value;
	}
	return panel;
}

it("previews the stored evidence and confirms only the selected request", async () => {
	const panel = await openEvidence();
	send.mockReturnValueOnce(json(evidencePreview));
	await act(async () => press("Preview evidence"));
	await shown("Confirm this passage");
	expect(send).toHaveBeenLastCalledWith({
		repositoryIdentity,
		operation: { kind: "previewSource", ...evidenceDraft },
	});
	expect(panel.querySelector("blockquote")?.textContent).toBe(evidencePreview.excerpt);
	expect(document.activeElement).toBe(panel.querySelector("h3"));
	expect(panel.textContent).toContain("Any branch");
	send.mockReturnValueOnce(json({ memoryId: 42, memoryRev: 3, confirmed: true }));
	await act(async () => press("Confirm this passage"));
	await shown("Evidence confirmed locally. Lesson approval is separate.");
	expect(send).toHaveBeenLastCalledWith({
		repositoryIdentity,
		operation: {
			kind: "confirmSource",
			...evidenceDraft,
			memoryRev: 3,
			requestKey: evidencePreview.requestKey,
			previewToken: token,
			validFrom: evidencePreview.validFrom,
		},
	});
	expect(panel.querySelector("blockquote")).toBeNull();
	expect(panel.querySelector("textarea")?.value).toBe("");
	expect(document.activeElement).toBe(panel.querySelector("summary"));
});

it.each(["network", "server"])(
	"retries the same evidence confirmation after a %s failure",
	async (reason) => {
		await openEvidence();
		send.mockReturnValueOnce(json(evidencePreview));
		await act(async () => press("Preview evidence"));
		await shown("Confirm this passage");
		if (reason === "network") send.mockRejectedValueOnce(new TypeError("connection lost"));
		else send.mockReturnValueOnce(json({}, 500));
		await act(async () => press("Confirm this passage"));
		await shown("Evidence may have been saved");
		const first = send.mock.lastCall?.[0];
		expect(first?.operation).toMatchObject({
			kind: "confirmSource",
			requestKey: evidencePreview.requestKey,
		});
		send.mockReturnValueOnce(json({ memoryId: 42, memoryRev: 3, confirmed: true }));
		await act(async () => press("Retry confirmation"));
		await shown("Evidence confirmed locally");
		expect(send).toHaveBeenLastCalledWith(first);
	},
);

it("clears evidence and warns when the owner check fails during confirmation", async () => {
	const panel = await openEvidence();
	send.mockReturnValueOnce(json(evidencePreview));
	await act(async () => press("Preview evidence"));
	await shown("Confirm this passage");
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => press("Confirm this passage"));
	await shown("Checking evidence");
	preferences.mockReturnValueOnce(json({}, 500));
	await act(async () => {
		await poll();
	});
	expect(panel.isConnected).toBe(false);
	expect(root.textContent).toContain("Evidence may have been saved");
	await act(async () => finish(json({ memoryId: 42, memoryRev: 3, confirmed: true })));
	expect(root.textContent).not.toContain("Evidence confirmed locally");
});

it("clears mismatched or expired evidence without losing the draft", async () => {
	const panel = await openEvidence();
	send.mockReturnValueOnce(json({ ...evidencePreview, start: 16 }));
	await act(async () => press("Preview evidence"));
	await shown("Could not verify this evidence");
	expect(panel.querySelector("blockquote")).toBeNull();
	send.mockReturnValueOnce(json(evidencePreview));
	await act(async () => press("Preview evidence"));
	await shown("Confirm this passage");
	send.mockReturnValueOnce(json({ error: "learning_review_unavailable" }, 409));
	await act(async () => press("Confirm this passage"));
	await shown("Could not verify this evidence");
	expect(panel.querySelector("blockquote")).toBeNull();
	expect(panel.querySelector("textarea")?.value).toBe(evidenceDraft.excerpt);
});

it("discards a late evidence preview when the owner changes", async () => {
	const panel = await openEvidence();
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => press("Preview evidence"));
	await shown("Checking evidence");
	preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: id }));
	await act(async () => {
		await poll();
	});
	await act(async () => finish(json(evidencePreview)));
	expect(panel.isConnected).toBe(false);
	expect(root.textContent).not.toContain("Confirm this passage");
	expect(root.querySelector<HTMLTextAreaElement>('textarea[name="excerpt"]')?.value).toBe("");
});

const portable = {
	role: "supports" as const,
	source: evidence,
	evidence: [],
	scope: {
		projectKey: null,
		branch: null,
		taskKey: "test",
		tool: "runner",
		toolVersion: "2",
		environment: "ci",
		validFrom: "2020-01-01T00:00:00.000Z",
		validUntil: "2099-01-01T00:00:00.000Z",
	},
};
const approved = makeDetail({
	state: { ...makeDetail().state, status: "approved", version: 1 },
	claims: [portable],
});
const generatedClaim = {
	...portable,
	generatedFromConfirmation: true as const,
	scope: { ...portable.scope, projectKey: repositoryIdentity },
};
const generated = { ...approved, claims: [generatedClaim] };

async function openComparison(detail: LearningDetail) {
	await selectProject();
	send.mockImplementation(({ operation }) =>
		operation.kind === "list" ? json(page) : json(detail),
	);
	await advanceComparison("Review evidence: A wrapper lesson", evidence.excerpt);
}

function destinationPicker() {
	const picker = root.querySelector<HTMLSelectElement>("select[name=destination]");
	if (!picker) throw new Error("Missing destination");
	return picker;
}

async function selectDestination(detail: LearningDetail) {
	await openComparison(detail);
	const picker = destinationPicker();
	expect([...picker.options].map((option) => option.value)).toEqual(["", destination]);
	await act(async () => {
		picker.value = destination;
		picker.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(destinationPicker()).toBe(picker);
	return picker;
}

async function advanceComparison(label: string, next: string) {
	await act(async () => press(label));
	await shown(next);
}

async function previewComparison() {
	const picker = await selectDestination(approved);
	await advanceComparison("Preview comparison", "Confirm for this comparison");
	return picker;
}

function expectReadOnlyComparison() {
	expect(
		send.mock.calls.every(
			([r]) =>
				r.repositoryIdentity === repositoryIdentity &&
				["list", "detail"].includes(r.operation.kind),
		),
	).toBe(true);
	expect(preferences.mock.calls.every(([r]) => r.operation.kind === "preferences")).toBe(true);
}

it("requires destination applicability before consent and revokes each independently", async () => {
	const picker = await selectDestination(generated);
	expect(root.textContent).not.toContain("Preview comparison");
	await advanceComparison("Preview applicability", "Confirm applicability");
	const panel = picker.closest("section");
	expect(panel?.textContent).toContain(`From ${repositoryIdentity} to ${destination}`);
	expect(panel?.textContent).toContain(evidence.excerpt);
	expect(panel?.textContent).toContain("runner");
	await act(async () => press("Cancel applicability"));
	expect(picker.disabled).toBe(false);
	await advanceComparison("Preview applicability", "Confirm applicability");
	await advanceComparison("Confirm applicability", "Preview comparison");
	expect(picker.disabled).toBe(true);
	expect(panel?.textContent).toContain("Comparison excludes");
	for (const revoke of ["Revoke consent", "Revoke applicability"]) {
		await advanceComparison("Preview comparison", "Confirm for this comparison");
		expect(panel?.textContent).not.toContain("Simulated addition");
		await advanceComparison("Confirm for this comparison", "Simulated addition");
		await act(async () => press(revoke));
		expect(panel?.textContent).toContain("Comparison excludes");
		expect(panel?.textContent).not.toContain("Simulated addition");
		expect(picker.disabled).toBe(revoke === "Revoke consent");
	}
	expect(panel?.textContent).toContain("Preview applicability");
	expect(panel?.textContent).not.toContain("Preview comparison");
	expectReadOnlyComparison();
});

it("rejects an applicability confirmation at the lesson expiry boundary", async () => {
	await selectDestination(generated);
	await advanceComparison("Preview applicability", "Confirm applicability");
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(portable.scope.validUntil));
		await advanceComparison("Confirm applicability", "Could not verify this comparison");
		expect(root.textContent).not.toContain("Preview comparison");
	} finally {
		vi.useRealTimers();
	}
});

it("rejects a changed confirmation between applicability and comparison", async () => {
	await selectDestination(generated);
	await advanceComparison("Preview applicability", "Confirm applicability");
	await advanceComparison("Confirm applicability", "Preview comparison");
	send.mockReturnValueOnce(
		json({ ...generated, claims: [{ ...portable, scope: generatedClaim.scope }] }),
	);
	await advanceComparison("Preview comparison", "Could not verify this comparison");
	expect(root.textContent).not.toContain("Confirm for this comparison");
});

it("requires comparison consent even when the lesson already applies across projects", async () => {
	const picker = await previewComparison();
	expect(picker.disabled).toBe(true);
	const panel = picker.closest("section");
	for (const text of [
		repositoryIdentity,
		destination,
		evidence.excerpt,
		"runner",
		"2099-01-01",
		"Comparison excludes",
	])
		expect(panel?.textContent).toContain(text);
	await act(async () => press("Cancel comparison"));
	expect(panel?.querySelector("blockquote")).toBeNull();
	await advanceComparison("Preview comparison", "Confirm for this comparison");
	await advanceComparison("Confirm for this comparison", "Revoke consent");
	expect(panel?.querySelector('[role="status"] blockquote')?.textContent).toBe(evidence.excerpt);
	await act(async () => press("Revoke consent"));
	expect(panel?.querySelector("blockquote")).toBeNull();
	expect(picker.disabled).toBe(false);
	expectReadOnlyComparison();
});

it.each(["owner", "version", "excerpt", "unavailable", "destination", "source"])(
	"rejects a stale comparison on %s",
	async (change) => {
		await previewComparison();
		if (change === "destination") inventory = [repositoryIdentity];
		if (change === "source") inventory = [destination];
		if (change === "owner")
			preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: token }));
		if (change === "version")
			send.mockReturnValueOnce(json({ ...approved, state: { ...approved.state, version: 2 } }));
		if (change === "excerpt")
			send.mockReturnValueOnce(
				json({ ...approved, claims: [{ ...portable, source: { ...evidence, excerpt: "New" } }] }),
			);
		if (change === "unavailable") send.mockReturnValueOnce(json({}, 409));
		await advanceComparison("Confirm for this comparison", "Could not verify this comparison");
		expect(root.textContent).not.toContain("Revoke consent");
	},
);

it.each([
	makeDetail(),
	{ ...approved, claims: [{ ...portable, generatedFromConfirmation: true as const }] },
	{
		...generated,
		claims: [
			{ ...generatedClaim, evidence: [{ ...evidence, memoryId: 43, role: "supports" as const }] },
		],
	},
	{
		...generated,
		claims: [{ ...generatedClaim, evidence: [{ ...evidence, role: "opposes" as const }] }],
	},
	{
		...approved,
		claims: [{ ...generatedClaim, scope: { ...generatedClaim.scope, projectKey: destination } }],
	},
	{
		...approved,
		claims: [{ ...generatedClaim, scope: { ...generatedClaim.scope, branch: "main" } }],
	},
	{ ...approved, claims: [{ ...portable, scope: generatedClaim.scope }] },
	{ ...approved, claims: [{ ...portable, evidence: [{ ...evidence, role: "opposes" as const }] }] },
])("excludes pending, project-specific and disputed lessons %#", async (detail) => {
	await openComparison(detail);
	expect(root.querySelector("select[name=destination]")).toBeNull();
});

it("keeps consent on inventory reorder but clears both decisions if the destination disappears", async () => {
	await selectDestination(generated);
	await advanceComparison("Preview applicability", "Confirm applicability");
	await advanceComparison("Confirm applicability", "Preview comparison");
	await advanceComparison("Preview comparison", "Confirm for this comparison");
	inventory.reverse();
	await act(async () => {
		await poll();
	});
	await advanceComparison("Confirm for this comparison", "Revoke consent");
	inventory.push("/another");
	await act(async () => {
		await poll();
	});
	expect(root.textContent).toContain("Revoke consent");
	inventory = [repositoryIdentity, "/another"];
	await act(async () => {
		await poll();
	});
	expect(root.textContent).not.toContain("Simulated addition");
	inventory.push(destination);
	await act(async () => {
		await poll();
	});
	expect(root.textContent).toContain("Preview applicability");
	expect(root.textContent).not.toContain("Preview comparison");
	expect(destinationPicker().value).toBe("");
});

it("ends comparison consent when a refresh changes the owner", async () => {
	await previewComparison();
	await advanceComparison("Confirm for this comparison", "Revoke consent");
	preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: token }));
	await act(async () => {
		await poll();
	});
	expect(root.textContent).not.toContain("Simulated addition");
	expect(destinationPicker().value).toBe("");
});

it("ends comparison consent on leaving the lesson", async () => {
	await previewComparison();
	await advanceComparison("Confirm for this comparison", "Revoke consent");
	await advanceComparison("Back to queue", "A wrapper lesson");
	await advanceComparison("Review evidence: A wrapper lesson", "Comparison excludes");
	expect(root.textContent).not.toContain("Revoke consent");
});

const passage = {
	repositoryIdentity,
	memoryId: 42,
	memoryRev: 3,
	title: "Setup",
	token,
	conditions: { taskKey: "configure", tool: "checks", toolVersion: "2" },
	action: "suppress",
	remove: "Enable checks.",
	retain: "Keep this rationale.",
};

async function openPassage() {
	await selectProject();
	const panel = field("memoryId").closest("details");
	if (!panel) throw new Error("Missing passage form");
	panel.open = true;
	field("memoryId").value = "42";
	for (const [name, value] of Object.entries(passage.conditions)) field(name).value = value;
	const remove = panel.querySelector("textarea");
	if (!remove) throw new Error("Missing opening text");
	remove.value = passage.remove;
	return panel;
}

it.each(["opening", "trailing"])(
	"previews the exact %s passage and reverses the comparison for a separate undo",
	async (end) => {
		const panel = await openPassage();
		const position = end === "trailing" ? { position: "trailing" } : {};
		if (end === "trailing") await act(async () => field("trailing").click());
		for (const action of ["suppress", "undo"]) {
			const undo = action === "undo";
			if (undo) await act(async () => field("undo").click());
			const change = undo
				? { action, ...position }
				: { action, ...position, remove: passage.remove };
			send.mockReturnValueOnce(json({ ...passage, action, ...position }));
			await act(async () => save(field("memoryId")));
			await shown(passage.retain);
			expect(send).toHaveBeenLastCalledWith({
				repositoryIdentity,
				operation: { kind: "previewPassage", memoryId: 42, conditions: passage.conditions, change },
			});
			expect(document.activeElement?.textContent).toContain("Memory #42 · Revision 3");
			const original =
				end === "trailing"
					? `${passage.retain} ${passage.remove}`
					: `${passage.remove} ${passage.retain}`;
			expect([...panel.querySelectorAll("blockquote")].map((e) => e.textContent)).toEqual(
				undo ? [passage.retain, original] : [original, passage.retain],
			);
			send.mockReturnValueOnce(json({ memoryId: 42, memoryRev: 3, action }));
			await act(async () => press(undo ? "Confirm undo" : "Confirm correction"));
			await shown(undo ? "Correction undone." : "Correction saved for local replay.");
			expect(send).toHaveBeenLastCalledWith({
				repositoryIdentity,
				operation: {
					kind: "confirmPassage",
					memoryId: 42,
					memoryRev: 3,
					previewToken: token,
					conditions: passage.conditions,
					change,
				},
			});
			expect(panel.textContent).not.toContain(passage.retain);
			expect(document.activeElement).toBe(panel.querySelector("summary"));
		}
	},
);

it("accepts original CRLF text for an LF textarea without changing the confirmation request", async () => {
	const panel = await openPassage();
	const remove = "First\r\nSecond";
	const input = panel.querySelector("textarea");
	if (!input) throw new Error("Missing textarea");
	input.value = remove;
	send.mockReturnValueOnce(json({ ...passage, remove }));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	expect(panel.querySelector("blockquote")?.textContent).toBe(`${remove} ${passage.retain}`);
	send.mockReturnValueOnce(json({ memoryId: 42, memoryRev: 3, action: "suppress" }));
	await act(async () => press("Confirm correction"));
	await shown("Correction saved");
	expect(send.mock.lastCall?.[0].operation).toMatchObject({
		kind: "confirmPassage",
		change: { remove: "First\nSecond" },
		previewToken: token,
	});
});

it("keeps a passage draft through polling and cancellation but clears it on project change", async () => {
	const panel = await openPassage();
	send.mockReturnValueOnce(json(passage));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	await act(async () => {
		await poll();
	});
	expect(panel.isConnected).toBe(true);
	expect(panel.textContent).toContain(passage.retain);
	await act(async () => press("Cancel"));
	expect(panel.textContent).not.toContain(passage.retain);
	expect(panel.querySelector("textarea")?.value).toBe(passage.remove);
	expect(document.activeElement).toBe(panel.querySelector("summary"));
	choose("/second/fixture/.git");
	await shown("A wrapper lesson");
	expect(panel.isConnected).toBe(false);
	expect(field("memoryId").value).toBe("");
});

it("discards an in-flight preview when the owner changes", async () => {
	await openPassage();
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => save(field("memoryId")));
	await shown("Checking passage");
	preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: id }));
	await act(async () => {
		await poll();
	});
	await act(async () => finish(json(passage)));
	expect(root.textContent).not.toContain(passage.retain);
	expect(root.textContent).not.toContain("Confirm correction");
	expect(field("memoryId").value).toBe("");
});

async function pendingPassage(memoryId = 42) {
	await openPassage();
	field("memoryId").value = String(memoryId);
	send.mockReturnValueOnce(json({ ...passage, memoryId }));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => press("Confirm correction"));
	await shown("Checking passage");
	expect(send.mock.lastCall?.[0].operation.kind).toBe("confirmPassage");
	return () => finish(json({ memoryId, memoryRev: 3, action: "suppress" }));
}

const uncertainPassage = "The passage change may have been saved.";

function expectClearedPassage() {
	expect(root.textContent).not.toContain(passage.retain);
	expect(root.textContent).not.toContain("Confirm correction");
	expect(root.textContent).not.toContain("Correction saved");
	expect(field("memoryId").value).toBe("");
	expect(root.querySelector("textarea")?.value).toBe("");
}

it.each(["owner change", "Refresh Learning", "project switch"])(
	"shows an interrupted confirmation only to its owner after %s",
	async (transition) => {
		const original = { ...muted, noticeOwner: "f".repeat(64) };
		preferences.mockImplementation(() => json(original));
		const finish = await pendingPassage();
		if (transition === "owner change") {
			preferences.mockReturnValueOnce(
				json({ ...muted, ownerBinding: id, noticeOwner: "9".repeat(64) }),
			);
			await act(async () => {
				await poll();
			});
			expect(root.textContent).not.toContain(uncertainPassage);
		} else {
			if (transition === "project switch") choose("/second/fixture/.git");
			else await act(async () => press("Refresh Learning"));
			await shown("A wrapper lesson");
			expect(root.textContent).toContain(uncertainPassage);
		}
		expectClearedPassage();
		await act(async () => finish());
		expectClearedPassage();
		if (transition === "owner change") {
			expect(root.textContent).not.toContain(uncertainPassage);
			preferences.mockReturnValueOnce(json({ ...original, ownerBinding: "b".repeat(64) }));
		}
		await act(async () => {
			await poll();
		});
		expect(root.textContent).toContain(`${uncertainPassage} Project: ${repositoryIdentity}`);
		expectClearedPassage();
		expect(send.mock.calls.filter(([r]) => r.operation.kind === "confirmPassage")).toHaveLength(1);
	},
);

it("waits for the original owner after refresh and forgets the notice on leave", async () => {
	const finish = await pendingPassage();
	let identify!: (response: Response) => void;
	preferences.mockReturnValueOnce(
		new Promise<Response>((resolve) => {
			identify = resolve;
		}),
	);
	await act(async () => press("Refresh Learning"));
	await shown("A wrapper lesson");
	await act(async () => finish());
	expect(root.textContent).not.toContain(uncertainPassage);
	expect(root.textContent).not.toContain(passage.retain);
	await act(async () => identify(json({ ...muted, ownerBinding: id })));
	await shown("Passage corrections");
	expect(root.textContent).not.toContain(uncertainPassage);
	await act(async () => {
		await poll();
	});
	expect(root.textContent).toContain(uncertainPassage);
	tab.leave();
	await selectProject();
	expect(root.textContent).not.toContain(uncertainPassage);
});

it("clears the interruption only after previewing the same memory in the original project", async () => {
	const finish = await pendingPassage();
	choose("/second/fixture/.git");
	await shown("A wrapper lesson");
	await act(async () => finish());
	await openPassage();
	expect(root.textContent).toContain(uncertainPassage);
	field("memoryId").value = "7";
	send.mockReturnValueOnce(json({ ...passage, memoryId: 7 }));
	await act(async () => save(field("memoryId")));
	await shown("Memory #7");
	expect(root.textContent).toContain(uncertainPassage);
	await act(async () => press("Cancel"));
	field("memoryId").value = "42";
	send.mockReturnValueOnce(json(passage));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	expect(root.textContent).not.toContain(uncertainPassage);
	expect(send.mock.lastCall?.[0].operation.kind).toBe("previewPassage");
});

it("keeps a single generic project notice until both interrupted memories have fresh previews", async () => {
	for (const memoryId of [7, 42]) {
		const finish = await pendingPassage(memoryId);
		await act(async () => press("Refresh Learning"));
		await shown("A wrapper lesson");
		await act(async () => finish());
	}
	const notices = [...root.querySelectorAll('[role="status"]')].filter((node) =>
		node.textContent?.includes(uncertainPassage),
	);
	expect(notices).toHaveLength(1);
	expect(notices[0]?.textContent).not.toMatch(/42|7|Keep this rationale|Enable checks/);
	await openPassage();
	send.mockReturnValueOnce(json(passage));
	await act(async () => save(field("memoryId")));
	await shown("Memory #42");
	expect(root.textContent).toContain(uncertainPassage);
	await act(async () => press("Cancel"));
	field("memoryId").value = "7";
	send.mockReturnValueOnce(json({ ...passage, memoryId: 7 }));
	await act(async () => save(field("memoryId")));
	await shown("Memory #7");
	expect(root.textContent).not.toContain(uncertainPassage);
});

it("warns about an uncertain confirmation when the owner check fails during a poll", async () => {
	const finish = await pendingPassage();
	preferences.mockReturnValueOnce(json({}, 500));
	await act(async () => {
		await poll();
	});
	expect(root.textContent).not.toContain(passage.retain);
	expect(root.textContent).toContain("The passage change may have been saved.");
	await act(async () => finish());
	expect(root.textContent).not.toContain("Correction saved");
	preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: id }));
	await act(async () => {
		await poll();
	});
	expect(root.textContent).not.toContain(uncertainPassage);
	expect(field("memoryId").value).toBe("");
});

it("clears invalid, stale and previous-owner previews", async () => {
	const panel = await openPassage();
	send.mockReturnValueOnce(json({ ...passage, memoryId: 43 }));
	await act(async () => save(field("memoryId")));
	await shown("Could not preview");
	expect(panel.textContent).not.toContain(passage.retain);
	send.mockReturnValueOnce(json(passage));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	send.mockReturnValueOnce(json({ error: "learning_review_unavailable" }, 409));
	await act(async () => press("Confirm correction"));
	await shown("Could not verify");
	expect(panel.textContent).not.toContain(passage.retain);
	send.mockReturnValueOnce(json(passage));
	await act(async () => save(field("memoryId")));
	await shown(passage.retain);
	preferences.mockReturnValueOnce(json({ ...muted, ownerBinding: id }));
	await act(async () => {
		await poll();
	});
	expect(root.textContent).not.toContain(passage.retain);
	expect(field("memoryId").value).toBe("");
});

it("keeps activity requests within the body limit even with an oversized identity", async () => {
	inventory.push(`/example/${"x".repeat(8200)}`);
	await act(async () => {
		await tab.refresh();
	});
	const bodies = vi
		.mocked(fetch)
		.mock.calls.map(([, init]) => String(init?.body))
		.filter((body) => body.includes("projectActivity"));
	expect(bodies).toHaveLength(1);
	expect(bodies[0]?.length).toBeLessThan(8192);
	choose(repositoryIdentity);
	await shown("A wrapper lesson");
});

it("does not rescan activity on each project selection", async () => {
	await selectProject();
	const checks = vi
		.mocked(fetch)
		.mock.calls.filter(([, init]) => String(init?.body).includes("projectActivity"));
	expect(checks).toHaveLength(1);
});

it("filters by learning activity, searches all projects and selects the exact duplicate", async () => {
	activity = [repositoryIdentity];
	inventory.push(
		...Array.from({ length: 40 }, (_, index) => `/tmp/${"run".repeat(60)}-${index}/.git`),
	);
	await act(async () => {
		await tab.refresh();
	});
	const options = () =>
		[...document.querySelectorAll(".autocomplete-option")].map((item) => item.textContent);
	searchProjects("fixture");
	expect(options()).toEqual(["fixture · /first/fixture"]);
	await act(async () => checkbox("Show all projects").click());
	searchProjects("");
	expect(options()).toHaveLength(42);
	expect(new Set(options()).size).toBe(42);
	expect(options().every((item) => item && item.length < 70)).toBe(true);
	searchProjects("SECOND");
	expect(options()).toEqual(["fixture · /second/fixture"]);
	expect(send).not.toHaveBeenCalled();
	choose(destination);
	await shown("A wrapper lesson");
	expect(send).toHaveBeenCalledWith({
		repositoryIdentity: destination,
		operation: { kind: "list" },
	});
});

it("keeps projects without activity reachable and omits unique paths", async () => {
	activity = [];
	inventory = [repositoryIdentity];
	await act(async () => {
		await tab.refresh();
	});
	await shown("No projects have lessons or comparisons yet");
	await act(async () => checkbox("Show all projects").click());
	searchProjects("first");
	expect(document.querySelector(".autocomplete-option")?.textContent).toBe("fixture");
});

it("changes training intensity using the current feedback binding", async () => {
	await act(async () => {
		await tab.refresh();
	});
	expect(root.textContent).toContain("older, synced and shared memories you can read");
	expect(root.textContent).toContain("Your existing setting still applies");
	expect(preferences).not.toHaveBeenCalledWith(
		expect.objectContaining({ operation: expect.objectContaining({ kind: "setTraining" }) }),
	);
	const page = { enabled: true, binding: id, mode: "on_demand", attempts: [], next: null };
	preferences.mockReturnValueOnce(json(page));
	await act(async () => press("Manage training and feedback"));
	await shown("Intensive");
	expect(root.textContent).toContain("one memory after each eligible turn");
	expect(root.textContent).toContain("Your ratings stay on this device");
	const updated = { ...page, mode: "active", binding: amended };
	preferences.mockReturnValueOnce(json(updated)).mockReturnValueOnce(json(updated));
	await act(async () =>
		root.querySelectorAll<HTMLInputElement>('input[name="training-mode"]')[1]?.click(),
	);
	expect(preferences).toHaveBeenCalledWith({
		operation: { kind: "setTraining", enabled: true, binding: id, mode: "active" },
	});
	await shown("Feedback history");
	expect(root.querySelectorAll<HTMLInputElement>('input[name="training-mode"]')[1]?.checked).toBe(
		true,
	);
});

function retryFromKeyboard(label: string) {
	const retry = [...root.querySelectorAll("button")].find((button) => button.textContent === label);
	if (!retry) throw new Error(`Missing retry: ${label}`);
	retry.focus();
	retry.click();
}

it("retries failed settings without reloading projects", async () => {
	preferences.mockReturnValueOnce(json({}, 500));
	await act(async () => {
		await tab.refresh();
	});
	await shown("Could not check learning preferences");
	const search = searchProjects("fixture");
	const heading = [...root.querySelectorAll("h3")].find(
		(item) => item.textContent === "Learning settings",
	);
	expect(heading).toBeDefined();
	await act(async () => retryFromKeyboard("Reload settings"));
	await vi.waitFor(() => expect(checkbox("Questions").getAttribute("aria-disabled")).toBe("false"));
	expect(root.querySelector('[role="combobox"]')).toBe(search);
	expect(search.value).toBe("fixture");
	expect(document.activeElement).toBe(heading);
	expect(preferences).toHaveBeenCalledTimes(2);
});

it("isolates a lesson retry from settings and keeps the existing controls during selection", async () => {
	await act(async () => {
		await tab.refresh();
	});
	const notices = checkbox("Notices");
	send.mockReturnValueOnce(json({}, 500));
	choose(repositoryIdentity);
	expect(checkbox("Notices")).toBe(notices);
	await shown("Could not load project lessons");
	const reads = preferences.mock.calls.length;
	await act(async () => retryFromKeyboard("Retry lessons"));
	await shown("A wrapper lesson");
	expect(document.activeElement).toBe(root.querySelector(".learning-toolbar h3"));
	expect(preferences).toHaveBeenCalledTimes(reads);
});

it("uses exact inventory identities and displays loading and empty states", async () => {
	let resolve!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((done) => {
			resolve = done;
		}),
	);
	await act(async () => {
		await tab.refresh();
	});
	choose(repositoryIdentity);
	expect(root.querySelector(".learning-placeholder")).not.toBeNull();
	expect(root.textContent).not.toContain("Loading lessons");
	await vi.waitFor(() =>
		expect(send).toHaveBeenCalledWith({ repositoryIdentity, operation: { kind: "list" } }),
	);
	await act(async () => resolve(json({ items: [], next: null })));
	await shown("Needs review");
	expect(root.textContent).toContain("No items.");
});

it("shows a full amended preview before approving its exact version and token", async () => {
	const corrected = makeDetail();
	corrected.approvalToken = null;
	corrected.state = {
		...corrected.state,
		version: 1,
		status: "corrected",
		correction: "Use the wrapper in CI.",
		approvalNeedsRefresh: true,
	};
	const preview = makeDetail({
		displayRevision: amended,
		state: { ...corrected.state, displayRevision: amended, approvalNeedsRefresh: false },
	});
	await selectProject();
	expect(root.textContent).not.toContain("Approve lesson");
	send.mockReturnValueOnce(json(corrected));
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	expect(document.activeElement?.id).toBe("learning-detail");
	expect(root.textContent).toContain("The wrapper fails in CI.");
	expect(root.textContent).not.toContain("Choose original lesson");
	await shown("Review updated lesson");
	expect(root.textContent).not.toContain("Approve lesson");
	send.mockReturnValueOnce(json(preview));
	await act(async () => press("Review updated lesson"));
	await shown("Approve lesson");
	expect(root.textContent).toContain("Use the wrapper in CI.");
	expect(root.textContent).toContain("The wrapper fails in CI.");
	await act(async () => press("Approve lesson"));
	expect(send).toHaveBeenCalledWith({
		repositoryIdentity,
		operation: {
			kind: "decide",
			displayRevision: amended,
			expectedVersion: 1,
			approvalToken: token,
			requestToken: expect.stringMatching(/^[a-f0-9]{64}$/),
			decision: { action: "approve" },
		},
	});
});

it("clears evidence before retrying a stale dismissal and reloads without displaying it", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	send.mockReturnValueOnce(json({}, 409)).mockReturnValueOnce(json({ items: [], next: null }));
	await act(async () => press("Dismiss"));
	await shown("evidence changed");
	expect(root.textContent).not.toContain(evidence.excerpt);
	expect(root.textContent).toContain("evidence changed");
	expect(send).toHaveBeenLastCalledWith({ repositoryIdentity, operation: { kind: "list" } });
});

it("keeps shadow previews read-only and drops the passages when refresh loses access", async () => {
	await selectProject();
	send.mockReturnValueOnce(
		json(
			makeDetail({
				displayRevision: amended,
				channel: "shadow",
				approvalToken: null,
				state: { ...makeDetail().state, displayRevision: amended, channel: "shadow" },
			}),
		),
	);
	await act(async () => press("Review evidence: A shadow lesson"));
	await shown("Shadow previews are read-only.");
	expect(root.textContent).toContain("Shadow previews are read-only.");
	expect(root.textContent).not.toMatch(/Approve lesson|Dismiss|Correct lesson/);
	send.mockReturnValueOnce(json({}, 403));
	await act(async () => {
		await tab.refresh();
	});
	expect(root.textContent).not.toContain(evidence.excerpt);
	expect(root.textContent).toContain("local viewer with account access");
});

it("does not render a late detail response after leaving the tab", async () => {
	await selectProject();
	let resolve!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise<Response>((done) => {
			resolve = done;
		}),
	);
	await act(async () => press("Review evidence"));
	tab.leave();
	await act(async () => resolve(json(makeDetail())));
	expect(root.textContent).toBe("");
});

function openAmendment(label: string) {
	const summary = [...root.querySelectorAll("summary")].find((node) => node.textContent === label);
	if (!summary) throw new Error(`Missing lesson disclosure: ${label}`);
	expect(summary.closest("details")?.open).toBe(false);
	summary.click();
}

it("corrects the prefilled lesson and reloads the amended evidence before approval", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	openAmendment("Correct lesson");
	const editor = root.querySelector<HTMLTextAreaElement>('textarea[name="correction"]');
	if (!editor) throw new Error("Missing lesson editor");
	expect(editor.value).toBe(evidence.excerpt);
	editor.value = "Use the\u200d wrapper";
	await act(async () => press("Save correction"));
	expect(root.querySelector('[role="alert"]')?.textContent).toContain("control");
	expect(send.mock.lastCall?.[0].operation.kind).toBe("detail");
	const correction = "Use the wrapper in CI.";
	editor.value = correction;
	await act(async () => {
		await poll();
	});
	expect(editor.value).toBe(correction);
	const current = makeDetail({ approvalToken: null });
	current.state = {
		...current.state,
		correction,
		version: 1,
		status: "corrected",
		approvalNeedsRefresh: true,
	};
	send.mockReturnValueOnce(json(current.state)).mockReturnValueOnce(json(current));
	await act(async () => press("Save correction"));
	await shown("Review updated lesson");
	expect(send.mock.calls.at(-2)?.[0].operation).toMatchObject({
		kind: "decide",
		displayRevision: id,
		expectedVersion: 0,
		decision: { action: "correct", correction },
	});
	expect(send.mock.lastCall?.[0].operation).toEqual({ kind: "detail", displayRevision: id });
	expect(root.textContent).not.toContain("Approve lesson");
	expect(root.querySelector<HTMLTextAreaElement>('textarea[name="correction"]')?.value).toBe(
		correction,
	);
});

it("narrows the lesson without requiring known tool details or resending fixed scope", async () => {
	const current = makeDetail();
	current.claims[0].scope = { ...replacementScope, environment: null };
	current.state.scope = { branch: "stable" };
	await selectProject();
	send.mockReturnValueOnce(json(current));
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	openAmendment("Narrow scope");
	expect(field("tool").value).toBe("runner");
	expect(field("toolVersion").value).toBe("2");
	expect(field("branch").value).toBe("stable");
	expect(field("branch").disabled).toBe(true);
	await act(async () => press("Save scope restriction"));
	expect(root.querySelector('[role="alert"]')?.textContent).toContain("Add at least one condition");
	expect(send.mock.lastCall?.[0].operation.kind).toBe("detail");
	field("environment").value = "ci";
	current.approvalToken = null;
	current.state = {
		...current.state,
		status: "narrowed",
		version: 1,
		approvalNeedsRefresh: true,
		scope: { branch: "stable", environment: "ci" },
	};
	send.mockReturnValueOnce(json(current.state)).mockReturnValueOnce(json(current));
	await act(async () => press("Save scope restriction"));
	await shown("Review updated lesson");
	expect(send.mock.calls.at(-2)?.[0].operation).toMatchObject({
		kind: "decide",
		decision: { action: "narrow", scope: { environment: "ci" } },
	});
	expect(send.mock.lastCall?.[0].operation).toEqual({ kind: "detail", displayRevision: id });
});

it("separates advanced tools and keeps lesson changes behind disclosures", async () => {
	await selectProject();
	expect(field("memoryId").closest("details")?.parentElement?.closest("details")?.open).toBe(false);
	expect(root.querySelector(".learning-proposals")).toBeNull();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	expect(field("taskKey").closest("details")?.open).toBe(false);
	expect(send.mock.lastCall?.[0].operation.kind).toBe("detail");
});

it.each([400, 500])(
	"reports a failed decision separately from a load failure (%i)",
	async (status) => {
		await selectProject();
		await act(async () => press("Review evidence"));
		await shown(evidence.excerpt);
		send.mockReturnValueOnce(json({}, status));
		await act(async () => press("Dismiss"));
		await shown(status === 400 ? "The decision was rejected." : "Retry decision");
		expect(root.textContent).not.toContain("Could not load Learning");
	},
);

it("polls the current page without returning to the first page", async () => {
	send.mockReturnValueOnce(json({ ...page, next: amended }));
	await selectProject();
	await act(async () => press("Next page"));
	await shown("A wrapper lesson");
	await act(async () => {
		await poll();
	});
	expect(send.mock.lastCall?.[0].operation).toEqual({ kind: "list", after: amended });
});

it("retries an interrupted decision with its original token and payload", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	send.mockRejectedValueOnce(new Error("Disconnected"));
	await act(async () => press("Dismiss"));
	await shown("Retry decision");
	await act(async () => {
		await poll();
	});
	const request = send.mock.lastCall?.[0];
	expect(request?.operation.kind).toBe("decide");
	expect(root.textContent).not.toContain(evidence.excerpt);
	await act(async () => press("Retry decision"));
	await shown("Decision saved.");
	expect(send.mock.calls.filter(([{ operation }]) => operation.kind === "decide")).toEqual([
		[request],
		[request],
	]);
});

it("keeps decision focus during a matching poll and does not interrupt an in-flight save", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	const dismiss = [...root.querySelectorAll("button")].find(
		(button) => button.textContent === "Dismiss",
	);
	if (!dismiss) throw new Error("Missing dismiss action");
	dismiss.focus();
	await act(async () => {
		await poll();
	});
	expect(document.activeElement).toBe(dismiss);
	let finish!: (response: Response) => void;
	send.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => dismiss.click());
	const duringSave = send.mock.calls.length;
	await act(async () => {
		await poll();
	});
	expect(send).toHaveBeenCalledTimes(duringSave);
	await act(async () => finish(json({ ...makeDetail().state, status: "dismissed", version: 1 })));
	await shown("Decision saved.");
});

it.each(["revoked", "revised"] as const)(
	"clears %s evidence during revalidation",
	async (change) => {
		await selectProject();
		await act(async () => press("Review evidence"));
		await shown(evidence.excerpt);
		const fresh = makeDetail();
		fresh.state.version = 1;
		send.mockReturnValueOnce(change === "revoked" ? json({}, 409) : json(fresh));
		await act(async () => {
			await poll();
		});
		await shown("evidence changed");
		expect(root.textContent).not.toContain(evidence.excerpt);
		expect(root.querySelector('input[name="correction"]')).toBeNull();
	},
);

it.each([false, true])(
	"handles a refresh session timeout after a stalled detail read (left tab: %s)",
	async (left) => {
		await selectProject();
		await act(async () => press("Review evidence"));
		await shown(evidence.excerpt);
		expect(root.textContent).toContain("Approve lesson");
		const refresh = createRefreshSessionOwner(20);
		let finish!: (response: Response) => void;
		send.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		vi.useFakeTimers();
		const session = refresh.begin();
		try {
			await act(async () => {
				const stalled = tab.revalidate(session.signal);
				if (left) {
					vi.advanceTimersByTime(20);
					tab.leave();
				}
				await vi.advanceTimersByTimeAsync(20);
				expect(await stalled).toBe(false);
				expect(session.isOwned()).toBe(true);
				expect(session.signal.aborted).toBe(true);
			});
		} finally {
			refresh.finish(session);
			vi.useRealTimers();
		}
		await act(async () => finish(json(makeDetail())));
		expect(root.textContent).not.toContain(evidence.excerpt);
		expect(root.textContent).not.toContain("Approve lesson");
		if (left) expect(root.textContent).toBe("");
	},
);

it("ignores an ordinary refresh cancellation", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	const refresh = createRefreshSessionOwner();
	const session = refresh.begin();
	send.mockReturnValueOnce(new Promise(() => {}));
	await act(async () => {
		const stalled = tab.revalidate(session.signal);
		refresh.cancel();
		await stalled;
	});
	expect(root.textContent).toContain(evidence.excerpt);
});

it("displays only the supplied conditions without inferring or requesting missing values", async () => {
	const detail = makeDetail();
	detail.claims[0].scope = {
		validFrom: "2026-01-01T00:00:00.000Z",
		validUntil: null,
		taskKey: "build",
	};
	detail.state.scope = { branch: "stable" };
	await selectProject();
	send.mockReturnValueOnce(json(detail));
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	expect(
		Array.from(root.querySelectorAll(".learning-scope dd"), (node) => node.textContent),
	).toEqual(["stable", "build"]);
	expect(field("toolVersion").value).toBe("");
	expect(field("toolVersion").closest("details")?.open).toBe(false);
	openAmendment("Narrow scope");
	openAmendment("Advanced tool restrictions");
	field("toolVersion").value = "3";
	await act(async () => press("Save scope restriction"));
	expect(root.querySelector('[role="alert"]')?.textContent).toContain("Specify a tool");
	field("toolVersion").value = "";
	field("branch").disabled = false;
	field("branch").value = "main";
	await act(async () => press("Save scope restriction"));
	expect(root.querySelector('[role="alert"]')?.textContent).toContain("conflicts");
	expect(send.mock.calls.filter(([{ operation }]) => operation.kind === "decide")).toEqual([]);
});

it("renders the exact passage and source revision without generic context links", async () => {
	await selectProject();
	await act(async () => press("Review evidence"));
	await shown(evidence.excerpt);
	expect(root.textContent).toContain("Memory #42 · Revision 3");
	expect(root.querySelector('a[href*="/api/memory/"]')).toBeNull();
});
