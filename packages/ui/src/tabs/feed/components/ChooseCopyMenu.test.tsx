import { projectFeedItem } from "@codemem/core/feed-contract";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../components/primitives/tooltip";
import { compared, copyOf } from "../../../copy-choice-test-fixtures";
import { openActionMenu } from "../../../menu-test-utils";
import type { FeedItem } from "../types";
import { FeedItemCard } from "./FeedItemCard";

const request = vi.fn<typeof fetch>();
/** Keeps older cards, so it must not be the one that runs after a choice. */
const onReload = vi.fn(async () => {});
const onRestart = vi.fn(async () => {});
let mount: HTMLDivElement;

beforeEach(() => {
	vi.stubGlobal("fetch", request);
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
	request.mockReset();
});

const card = (
	fields: Record<string, unknown> = {},
	options: { hasOtherCopies?: boolean; localCopyRevision?: string } = { hasOtherCopies: true },
): FeedItem =>
	projectFeedItem({
		item: { id: 42, kind: "discovery", title: "Deploy steps", visibility: "shared", ...fields },
		contextRevision: "",
		...options,
	});

function renderCards(...items: FeedItem[]) {
	act(() =>
		render(
			<TooltipProvider>
				<input id="feedSearch" />
				{items.map((item) => (
					<FeedItemCard
						item={item}
						key={item.id}
						onContextReload={onRestart}
						onReload={onReload}
						onRemove={() => {}}
						onReplace={() => {}}
						onViewRefresh={() => {}}
					/>
				))}
			</TooltipProvider>,
			mount,
		),
	);
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const entries = () =>
	[...openActionMenu(mount).querySelectorAll<HTMLElement>('[role="menuitem"]')].map(
		({ textContent }) => textContent,
	);

async function openChoice() {
	const items = openActionMenu(mount).querySelectorAll<HTMLElement>('[role="menuitem"]');
	const item = [...items].find(({ textContent }) => textContent === "Choose a copy…");
	await act(async () => item?.click());
	await settle();
}
async function press(label: string) {
	const buttons = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button');
	const found = [...buttons].find(({ textContent }) => textContent === label);
	if (!found) throw new Error(`Missing ${label}`);
	await act(async () => found.click());
	await settle();
}

it.each<[string, FeedItem, string[]]>([
	["your own memory", card({ owned_by_self: true }), ["Forget memory"]],
	["another person's memory", card({ owned_by_self: false }), []],
	[
		"another person's memory that can be removed here",
		card({ owned_by_self: false }, { hasOtherCopies: true, localCopyRevision: "a".repeat(64) }),
		["Remove from this device"],
	],
])("is offered for %s, beside its other actions", (_name, item, others) => {
	renderCards(item);
	expect(entries()).toEqual(expect.arrayContaining(["Choose a copy…", ...others]));
	expect(request).not.toHaveBeenCalledWith(expect.stringContaining("/copies"), expect.anything());
});

it("isn't offered without another copy", () => {
	renderCards(card({ owned_by_self: true }, {}));
	expect(entries()).not.toContain("Choose a copy…");
	renderCards(card({ owned_by_self: false }, {}));
	expect(mount.querySelector(".feed-menu-trigger")).toBeNull();
});

it("returns the focus to the menu, and leaves the Feed alone when nothing was chosen", async () => {
	request.mockResolvedValue(Response.json({ status: "nothing_to_choose" }));
	renderCards(card({ owned_by_self: false }));
	await openChoice();
	await press("Close");
	expect(document.activeElement).toBe(mount.querySelector(".feed-menu-trigger"));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(onRestart).not.toHaveBeenCalled();
});

describe("after a choice", () => {
	const other = () => card({ id: 50, owned_by_self: false, title: "Next" });

	/** Chooses copy 43. As in the Feed, every card is gone until it was read again. */
	async function chooseAnother(...cardsAfter: FeedItem[]) {
		const copies = compared(false, copyOf(42, "Work", "Same"), copyOf(43, "Home", "Same"));
		request.mockResolvedValueOnce(Response.json(copies));
		request.mockResolvedValueOnce(
			Response.json({ status: "chosen", set_aside: [42], reads_again: false }),
		);
		onRestart.mockImplementationOnce(async () => {
			renderCards();
			await new Promise((resolve) => setTimeout(resolve, 5));
			renderCards(...cardsAfter);
		});
		renderCards(card({ owned_by_self: false }), other());
		await openChoice();
		const radio = document.querySelector<HTMLInputElement>('[role="dialog"] input[value="43"]');
		await act(async () => radio?.click());
		await press("Use this copy");
		expect(onRestart).not.toHaveBeenCalled();
		await press("Close");
	}

	it("reads the Feed from its start, so that no card of an unused copy stays", async () => {
		await chooseAnother(other());
		expect(onRestart).toHaveBeenCalledOnce();
		expect(onReload).not.toHaveBeenCalled();
	});

	it.each<[string, FeedItem[], string]>([
		["the same card", [card({ owned_by_self: false }), other()], '[data-key="discovery:42"]'],
		["the next card when that one is gone", [other()], '[data-key="discovery:50"]'],
		["the search when both are gone", [], "#feedSearch"],
	])("moves the focus to %s", async (_name, cardsAfter, target) => {
		await chooseAnother(...cardsAfter);
		expect(document.activeElement).toBe(mount.querySelector(target));
	});
});
