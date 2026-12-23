import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../components/primitives/tooltip";
import { openActionMenu } from "../../../menu-test-utils";
import { FeedItemCard } from "./FeedItemCard";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/notice", () => ({ showGlobalNotice: notice }));

// Any request would succeed, as a project change did on an earlier server.
const request = vi.fn(async (url: string) =>
	url === "/api/memories/correction"
		? new Response(null, { status: 404 })
		: Response.json({ session_id: 7, project: "orchard", moved_memory_count: 3 }),
);
const refresh = vi.fn(async () => {});
let mount: HTMLDivElement;

beforeEach(() => {
	vi.stubGlobal("fetch", request);
	mount = document.createElement("div");
	document.body.append(mount);
	const item = {
		body_text: "Water the beds at dawn.",
		id: 42,
		kind: "discovery",
		owned_by_self: true,
		project: "garden-api",
		title: "Watering schedule",
		visibility: "shared",
	};
	act(() =>
		render(
			<TooltipProvider>
				<FeedItemCard
					item={item}
					onReload={refresh}
					onRemove={refresh}
					onReplace={refresh}
					onViewRefresh={refresh}
				/>
			</TooltipProvider>,
			mount,
		),
	);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

const click = (target: HTMLElement) => target.click();
const press = (key: string) => (target: HTMLElement) =>
	target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

/** The text of the element that names or describes the dialog. */
function dialogText(dialog: HTMLElement, attribute: string) {
	return document.getElementById(dialog.getAttribute(attribute) ?? "")?.textContent;
}

it.each([
	{ opened: "a click", open: click, closed: "Close", close: click },
	{ opened: "Enter", open: press("Enter"), closed: "Escape", close: press("Escape") },
	{ opened: "Space", open: press(" "), closed: "Close", close: click },
])(
	"explains on $opened why the project can't change, and returns focus on $closed",
	async ({ open, close }) => {
		// Arrange
		const item = openActionMenu(mount).querySelector<HTMLElement>('[role="menuitem"]');
		expect(item?.textContent).toBe("Project change unavailable…");
		expect(item?.hasAttribute("data-disabled")).toBe(false);
		// Act
		await act(async () => void open(item as HTMLElement));
		// Assert: the reason is in the dialog's own text, and there is nothing to fill in.
		const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
		if (!dialog) throw new Error("Expected the explanation");
		expect(dialogText(dialog, "aria-labelledby")).toBe("Project change unavailable");
		expect(dialogText(dialog, "aria-describedby")).toBe(
			"Changing this memory's project would also change it for the rest of its session, and codemem can't confirm that the same devices would keep receiving those memories. No memories changed.",
		);
		expect(dialog.querySelector("input, textarea, select, [role=combobox]")).toBeNull();
		const controls = dialog.querySelectorAll("button");
		expect(Array.from(controls, (control) => control.textContent)).toEqual(["Close"]);
		expect(document.querySelector('[role="menu"]')).toBeNull();
		// The closed menu returns focus in a timer, which could stand in for the dialog's own return.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(document.activeElement).toBe(controls[0]);
		// Act
		await act(async () => void close(controls[0]));
		// Assert
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(mount.querySelector(".feed-menu-trigger")),
		);
		// Opening the menu checks whether the memory can be corrected. Nothing else is sent.
		expect(request.mock.calls.map(([url]) => url)).toEqual(["/api/memories/correction"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(notice).not.toHaveBeenCalled();
		expect(mount.querySelector(".feed-project")?.textContent).toBe("garden-api");
	},
);
