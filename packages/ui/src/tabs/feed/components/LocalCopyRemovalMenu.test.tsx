import { projectFeedItem } from "@codemem/core/feed-contract";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../components/primitives/tooltip";
import { formatDate } from "../../../lib/format";
import { openActionMenu } from "../../../menu-test-utils";
import { ensureSyncDialogHost } from "../../sync/sync-dialogs";
import type { FeedItem } from "../types";
import { FeedItemCard } from "./FeedItemCard";
import { FeedSearchInput } from "./FeedTabView";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/notice", () => ({ showGlobalNotice: notice }));

const SHOWN = "a".repeat(64);
const CONFIRMATION = "b".repeat(64);
const PREPARED = "c".repeat(64);
const CREATED = "2026-01-01T00:00:00.000Z";
const READY = {
	status: "ready",
	confirmation: CONFIRMATION,
	revision: PREPARED,
	memory: {
		title: "Fresh title",
		project: "orchard",
		created_at: CREATED,
		resolved_actor_display_name: "Ada Author",
	},
};
const PREPARE = { memory_id: 42, revision: SHOWN };
const CONFIRM = { memory_id: 42, confirmation: CONFIRMATION };

const request = vi.fn<typeof fetch>();
const onRemove = vi.fn();
const onReload = vi.fn();
let mount: HTMLDivElement;

const row = {
	body_text: "Water the beds at dawn.",
	id: 42,
	kind: "discovery",
	owned_by_self: false,
	actor_id: "person-author",
	project: "garden-api",
	title: "Watering schedule",
	visibility: "shared",
};
const holderCopy = (fields: Record<string, unknown> = {}, localCopyRevision = SHOWN): FeedItem =>
	projectFeedItem({ item: { ...row, ...fields }, contextRevision: "", localCopyRevision });

function renderCards(...items: FeedItem[]) {
	act(() =>
		render(
			<TooltipProvider>
				<FeedSearchInput query="" onQuery={() => {}} />
				<div className="feed-list">
					<div role="alert">Feed unavailable.</div>
					{items.map((item) => (
						<FeedItemCard
							key={item.id}
							item={item}
							onReload={onReload}
							onRemove={onRemove}
							onReplace={() => {}}
							onViewRefresh={() => {}}
						/>
					))}
				</div>
			</TooltipProvider>,
			mount,
		),
	);
}

beforeEach(() => {
	vi.stubGlobal("fetch", request);
	onReload.mockResolvedValue(undefined);
	// The app mounts the dialog host when it starts.
	act(() => ensureSyncDialogHost());
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

const answer = (body: unknown, status = 200) => Response.json(body, { status });
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const trigger = () => mount.querySelector<HTMLButtonElement>(".feed-menu-trigger");
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const sent = () => request.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))]);
const steps = (...bodies: unknown[]) =>
	bodies.map((body) => ["/api/memories/remove-local-copy", body]);

async function chooseRemove() {
	const item = openActionMenu(mount).querySelector<HTMLElement>('[role="menuitem"]');
	await act(async () => item?.click());
	await settle();
}

async function press(label: string) {
	const buttons = Array.from(dialog()?.querySelectorAll("button") ?? []);
	await act(async () => buttons.find((button) => button.textContent === label)?.click());
	await settle();
}

describe("the menu", () => {
	it("offers a holder only the removal, and asks nothing until it is chosen", async () => {
		renderCards(holderCopy());

		const items = openActionMenu(mount).querySelectorAll('[role="menuitem"]');
		await settle();

		expect(Array.from(items, (item) => item.textContent)).toEqual(["Remove from this device"]);
		expect(trigger()?.getAttribute("aria-label")).toBe("Actions for Watering schedule");
		expect(mount.querySelector(".feed-visibility-select")).toBeNull();
		expect(request).not.toHaveBeenCalled();
	});

	it.each<[string, FeedItem]>([
		["a Viewer that doesn't offer it", holderCopy({}, "")],
		["a Viewer from before it existed", { ...row }],
		["a revision that isn't one", holderCopy({}, "latest")],
	])("shows no actions for %s", (_name, item) => {
		renderCards(item);

		expect(trigger()).toBeNull();
	});

	it("keeps the author's actions on their own memory", () => {
		renderCards(holderCopy({ owned_by_self: true }));

		const labels = Array.from(
			openActionMenu(mount).querySelectorAll('[role="menuitem"]'),
			(item) => item.textContent,
		);

		expect(labels).toContain("Forget memory");
		expect(labels).not.toContain("Remove from this device");
	});
});

describe("the confirmation", () => {
	it("shows an untitled copy without inventing missing details", async () => {
		renderCards(holderCopy());
		request.mockResolvedValueOnce(answer({ ...READY, memory: { title: "  " } }));

		await chooseRemove();
		const description = dialog()?.getAttribute("aria-describedby");
		expect(document.getElementById(description ?? "")?.textContent).toBe(
			`"(untitled)" will leave active results on this device, and an inactive record stays here. Copies on other devices aren't affected.`,
		);
		await press("Keep memory");
		expect(sent()).toEqual(steps(PREPARE));
	});

	it.each(["Keep memory", "Close", "Escape"])(
		"describes the current copy, and %s removes nothing",
		async (way) => {
			// Arrange
			renderCards(holderCopy());
			request.mockResolvedValueOnce(answer(READY));
			// Act
			await chooseRemove();
			// Assert
			const open = dialog();
			const text = (attribute: string) =>
				document.getElementById(open?.getAttribute(attribute) ?? "")?.textContent;
			expect(text("aria-labelledby")).toBe("Remove from this device?");
			expect(text("aria-describedby")).toBe(
				`"Fresh title" will leave active results on this device, and an inactive record stays here. Copies on other devices aren't affected.From Ada AuthorProject: orchardCreated ${formatDate(CREATED)}`,
			);
			expect(document.activeElement?.textContent).toBe("Keep memory");
			// Act
			if (way === "Escape") {
				await act(async () => {
					document.activeElement?.dispatchEvent(
						new KeyboardEvent("keydown", { key: way, bubbles: true, cancelable: true }),
					);
				});
				await settle();
			} else await press(way);
			// Assert
			expect(dialog()).toBeNull();
			expect(sent()).toEqual(steps(PREPARE));
			expect(document.activeElement).toBe(trigger());
			for (const effect of [onRemove, onReload, notice]) expect(effect).not.toHaveBeenCalled();
		},
	);

	it("asks again with the revision that came back, until the Feed sends another", async () => {
		renderCards(holderCopy());
		request.mockImplementation(async () => answer(READY));
		for (const _time of [1, 2]) {
			await chooseRemove();
			await press("Keep memory");
		}
		const newer = "d".repeat(64);
		renderCards(holderCopy({}, newer));

		await chooseRemove();
		await press("Keep memory");

		expect(sent()).toEqual(
			steps(PREPARE, { ...PREPARE, revision: PREPARED }, { ...PREPARE, revision: newer }),
		);
	});

	it("doesn't open for a card that is gone", async () => {
		renderCards(holderCopy());
		let respond: (response: Response) => void = () => {};
		request.mockReturnValueOnce(
			new Promise((resolve) => {
				respond = resolve;
			}),
		);
		await chooseRemove();
		const waiting = openActionMenu(mount).querySelector('[role="menuitem"]');
		expect(waiting?.textContent).toBe("Removing…");
		expect(waiting?.hasAttribute("data-disabled")).toBe(true);
		act(() => render(null, mount));

		respond(answer(READY));
		await settle();

		expect(dialog()).toBeNull();
		expect(sent()).toEqual(steps(PREPARE));
	});
});

describe("focus after the removal", () => {
	/** Confirms the removal of the first card, and returns how to answer it. */
	async function startRemoval(...others: FeedItem[]) {
		renderCards(holderCopy(), ...others);
		onRemove.mockImplementation(() => renderCards(...others));
		let respond: (response: Response) => void = () => {};
		request.mockResolvedValueOnce(answer(READY)).mockReturnValueOnce(
			new Promise((resolve) => {
				respond = resolve;
			}),
		);
		await chooseRemove();
		await press("Remove from this device");
		return async () => {
			respond(answer({ status: "removed" }));
			await settle();
			expect(onRemove).toHaveBeenCalledOnce();
		};
	}

	it("moves to the search field when no other card is left", async () => {
		const finish = await startRemoval();

		await finish();

		expect(document.activeElement).toBe(document.getElementById("feedSearch"));
	});

	it.each([[[]], [[holderCopy({ id: 43 })]]])(
		"leaves focus where the person moved it meanwhile (other cards: %j)",
		async (others) => {
			const finish = await startRemoval(...others);
			const elsewhere = document.createElement("button");
			mount.after(elsewhere);
			elsewhere.focus();

			await finish();

			expect(document.activeElement).toBe(elsewhere);
			elsewhere.remove();
		},
	);
});

describe("the removal", () => {
	it.each([
		["removed", false],
		["already_removed", false],
		["removed", true],
	])(
		"drops the card after %s and moves to the next one (refresh fails: %s)",
		async (status, fails) => {
			// Arrange
			const next = holderCopy({ id: 43, title: "Next memory" });
			renderCards(holderCopy(), next);
			onRemove.mockImplementation(() => renderCards(next));
			if (fails) onReload.mockRejectedValue(new Error("private detail"));
			request.mockResolvedValueOnce(answer(READY)).mockResolvedValueOnce(answer({ status }));
			// Act
			await chooseRemove();
			await press("Remove from this device");
			// Assert: exactly the returned confirmation is sent, and only to this endpoint.
			expect(sent()).toEqual(steps(PREPARE, CONFIRM));
			expect(onRemove.mock.calls).toEqual([[42]]);
			expect(onReload).toHaveBeenCalledOnce();
			expect(document.activeElement).toBe(mount.querySelector('[data-key="discovery:43"]'));
			expect(notice.mock.calls).toEqual([
				["Memory removed from this device."],
				...(fails
					? [
							[
								"The change was applied, but the feed could not refresh. Refresh to try again.",
								"warning",
							],
						]
					: []),
			]);
		},
	);

	it("drops the card without asking when the copy was removed before", async () => {
		renderCards(holderCopy());
		request.mockResolvedValueOnce(answer({ status: "already_removed" }));

		await chooseRemove();

		expect(dialog()).toBeNull();
		expect(sent()).toEqual(steps(PREPARE));
		expect(onRemove.mock.calls).toEqual([[42]]);
	});

	const UNCHECKED = "Could not check this memory. Nothing was removed. Try again.";
	const UNCONFIRMED =
		"Could not confirm that the memory was removed. Refresh the page to check, then try again if it's still there.";
	it("asks the user to check the Feed if updating the card throws a non-Error", async () => {
		renderCards(holderCopy());
		onRemove.mockImplementationOnce(() => {
			throw "unexpected failure";
		});
		request
			.mockResolvedValueOnce(answer(READY))
			.mockResolvedValueOnce(answer({ status: "removed" }));

		await chooseRemove();
		await press("Remove from this device");

		expect(notice).toHaveBeenCalledWith(
			"Refresh the Feed to check whether the memory was removed.",
			"warning",
		);
		expect(sent()).toEqual(steps(PREPARE, CONFIRM));
		expect(onReload).toHaveBeenCalledOnce();
	});

	const REASONS: [string, number, string][] = [
		["not_found", 404, "no longer available"],
		["changed", 409, "changed after the Feed loaded. Nothing was removed."],
		["not_eligible", 409, "can no longer be removed from this device only"],
		["local_viewer_required", 403, "a Viewer that other computers can't reach"],
		["busy", 503, "Codemem is saving other changes. Nothing was removed."],
	];
	const failures: [string, () => Promise<Response>, string | null][] = [
		...REASONS.map(([error, status, text]): [string, () => Promise<Response>, string] => [
			error,
			async () => answer({ error }, status),
			text,
		]),
		["an unknown error", async () => answer({ error: "no such column: secret" }, 500), null],
		["an older Viewer", async () => answer({ error: "not found" }, 404), null],
		["a page instead of an answer", async () => new Response("<html>"), null],
		["an unknown status", async () => answer({ status: "ok" }), null],
		["no revision", async () => answer({ ...READY, revision: undefined }), null],
		["invalid confirmation", async () => answer({ ...READY, confirmation: "invalid" }), null],
		["missing title", async () => answer({ ...READY, memory: {} }), null],
		["no connection", async () => Promise.reject(new TypeError("Failed to fetch")), null],
	];

	it.each(failures)("keeps the card and can be retried after %s", async (_name, fail, reason) => {
		// Arrange
		renderCards(holderCopy());
		// Act and assert: the first step fails.
		request.mockImplementationOnce(fail);
		await chooseRemove();
		expect(dialog()).toBeNull();
		expect(notice).toHaveBeenLastCalledWith(
			expect.stringContaining(reason ?? UNCHECKED),
			"warning",
		);
		// Act and assert: the second step fails.
		request.mockResolvedValueOnce(answer(READY)).mockImplementationOnce(fail);
		await chooseRemove();
		await press("Remove from this device");
		expect(notice).toHaveBeenLastCalledWith(
			expect.stringContaining(reason ?? UNCONFIRMED),
			"warning",
		);
		expect(notice).toHaveBeenCalledTimes(2);
		expect(sent()).toEqual(steps(PREPARE, PREPARE, CONFIRM));
		expect(onRemove).not.toHaveBeenCalled();
		expect(onReload).toHaveBeenCalledTimes(2);
		expect(document.activeElement).toBe(trigger());
	});
});
