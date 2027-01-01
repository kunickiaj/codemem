// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compared, copyOf, SHOWN } from "../../copy-choice-test-fixtures";
import { CopyChoiceDialog } from "./copy-choice-dialog";

const request = vi.fn<typeof fetch>();
const onClose = vi.fn();
const onStored = vi.fn();
const restoreFocus = vi.fn();
let mount: HTMLElement;

const WORK = copyOf(1, "Work", "Run the script");
const HOME = copyOf(2, "Home", "Run the script");
const OTHER = copyOf(2, "Home", "Check the logs");
const CHOSEN = { status: "chosen", set_aside: [2], reads_again: false };

beforeEach(() => {
	vi.stubGlobal("fetch", request);
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

const answers = (...bodies: Array<[unknown, number?] | Error>) => {
	for (const body of bodies)
		if (body instanceof Error) request.mockRejectedValueOnce(body);
		else request.mockResolvedValueOnce(Response.json(body[0], { status: body[1] ?? 200 }));
};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const buttons = () => [...dialog().querySelectorAll<HTMLButtonElement>(".modal-footer button")];
const labels = () => buttons().map(({ textContent }) => textContent);
const button = (label: string) => buttons().find(({ textContent }) => textContent === label);
const radios = () => [...dialog().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
const title = () => dialog().querySelector("h2")?.textContent;
const alertText = () => dialog().querySelector('[role="alert"]')?.textContent;
const sent = () =>
	request.mock.calls.map(([url, init]) => [url, init?.body && JSON.parse(String(init.body))]);

async function open() {
	const props = { onClose, onStored, restoreFocus };
	await act(async () => render(<CopyChoiceDialog memoryId={1} {...props} />, mount));
	await settle();
}
async function press(label: string) {
	const found = button(label);
	if (!found) throw new Error(`Missing ${label} in ${labels()}`);
	await act(async () => found.click());
	await settle();
}
const pick = (id: number) =>
	act(async () =>
		radios()
			.find(({ value }) => value === String(id))
			?.click(),
	);

describe("copies with the same text", () => {
	it("are chosen with one press, and the other copy can be shown again", async () => {
		answers([compared(false, WORK, HOME)], [CHOSEN], [{ status: "shown", newer_copy: 1 }]);
		await open();
		expect(document.activeElement).toBe(radios()[0]);
		expect(button("Use this copy")?.disabled).toBe(true);
		expect(dialog().textContent).toContain("it can remove the memory from this device");
		expect(dialog().textContent).toContain("Some can stay listed");

		await pick(1);
		await press("Use this copy");
		expect(sent()[1]).toEqual(["/api/memories/copies/use", { memory_id: 1, shown: SHOWN }]);
		expect(onStored).toHaveBeenCalledOnce();
		expect(document.activeElement?.textContent).toBe(
			"This device now uses only Copy 1. The other copy is kept and still syncs.",
		);

		await press("Show the other copy again");
		expect(sent()[2]).toEqual(["/api/memories/copies/show", { memory_id: 2 }]);
		expect(document.activeElement?.textContent).toBe(
			"Copy 2 is shown on this device again. Copy 1 has a newer text.",
		);
		expect(labels()).toEqual(["Close"]);
		await press("Close");
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("say that some changes can stay listed when a sync tries them again", async () => {
		answers([compared(false, WORK, HOME)], [{ ...CHOSEN, reads_again: true }]);
		await open();
		await pick(1);
		await press("Use this copy");
		expect(dialog().textContent).toContain("Some can stay listed.");
	});
});

describe("copies that differ", () => {
	it("are shown in full before the choice, with the focus on Back", async () => {
		answers([compared(true, WORK, OTHER, copyOf(3, "Old", null))], [CHOSEN]);
		await open();
		await pick(1);
		expect(labels()).toEqual(["Cancel", "Compare texts"]);
		await press("Compare texts");

		expect(title()).toBe("The copies differ");
		expect(document.activeElement).toBe(button("Back"));
		for (const text of ["Run the script", "Check the logs", "Forgotten.", "(your choice)"])
			expect(dialog().textContent).toContain(text);
		const texts = [...dialog().querySelectorAll("details")];
		expect(texts.map(({ open: isOpen }) => isOpen)).toEqual([true, true, true]);
		expect(request).toHaveBeenCalledOnce();

		await press("Back");
		expect(document.activeElement).toBe(radios()[0]);
		expect(radios()[0]?.checked).toBe(true);
		await press("Compare texts");
		await press("Use this copy");
		expect(sent()[1]).toEqual(["/api/memories/copies/use", { memory_id: 1, shown: SHOWN }]);
	});

	it("are loaded again when they changed, and nothing stays selected", async () => {
		answers([compared(true, WORK, OTHER)], [{ error: "changed" }, 409]);
		answers([compared(true, WORK, copyOf(2, "Home", "Edited"))]);
		await open();
		await pick(1);
		await press("Compare texts");
		await press("Use this copy");
		expect(alertText()).toContain("Nothing was stored");
		expect(title()).toBe("Choose a copy");
		expect(radios().some(({ checked }) => checked)).toBe(false);
		await pick(2);
		await press("Compare texts");
		expect(dialog().textContent).toContain("Edited");
		expect(alertText()).toBeUndefined();
	});

	it("shows what is stored now when the answer to a choice got lost", async () => {
		answers([compared(false, WORK, HOME)], new Error("offline"));
		answers([compared(false, { ...WORK, answer: "already_chosen" }, HOME)]);
		await open();
		await pick(1);
		await press("Use this copy");
		expect(alertText()).toContain("Could not confirm");
		expect(onStored).toHaveBeenCalledOnce();
		expect(dialog().textContent).toContain("The only copy this device uses");
	});
});

describe("more than two copies", () => {
	it("let the person pick which one to show again, one after the other", async () => {
		const third = copyOf(3, "Old", "Run the script");
		answers([compared(false, WORK, HOME, third)], [{ ...CHOSEN, set_aside: [2, 3] }]);
		answers([{ status: "shown", newer_copy: null }]);
		await open();
		await pick(1);
		await press("Use this copy");
		expect(labels()).toEqual(["Show another copy", "Close"]);
		await press("Show another copy");
		await press("Show Copy 3: Old");
		expect(sent()[2]).toEqual(["/api/memories/copies/show", { memory_id: 3 }]);
		expect(document.activeElement?.textContent).toBe("Copy 3 is shown on this device again.");
		expect(labels()).toContain("Show Copy 2: Home");
	});

	it("don't offer to show a forgotten copy again", async () => {
		const gone = copyOf(3, "Old", null);
		answers([compared(false, WORK, HOME, gone)], [{ ...CHOSEN, set_aside: [2, 3] }]);
		await open();
		await pick(1);
		await press("Use this copy");
		expect(labels()).toEqual(["Show the other copy again", "Close"]);
	});
});

describe("what can't be chosen", () => {
	it("is said when there is nothing to choose", async () => {
		answers([{ status: "nothing_to_choose" }]);
		await open();
		expect(dialog().textContent).toContain("There is nothing to choose for this memory.");
		expect(labels()).toEqual(["Close"]);
		expect(document.activeElement).toBe(button("Close"));
	});

	it("leaves only the copy that was written here", async () => {
		const mine = { ...WORK, written_here: true };
		answers([compared(false, mine, { ...HOME, answer: "written_here" })]);
		await open();
		expect(radios().map(({ value }) => value)).toEqual(["1"]);
		expect(dialog().textContent).toContain("You can choose that copy");
	});

	it("offers only Close when no copy can be chosen", async () => {
		const mine = { written_here: true, answer: "written_here" } as const;
		answers([compared(false, { ...WORK, ...mine }, { ...HOME, ...mine })]);
		await open();
		expect(radios()).toEqual([]);
		expect(dialog().textContent).not.toContain("You can choose that copy");
		expect(labels()).toEqual(["Close"]);
	});

	it("can be loaded again after a failure", async () => {
		answers([{ error: "internal" }, 500], [compared(false, WORK, HOME)]);
		await open();
		expect(alertText()).toBe("Could not load the copies.");
		await press("Try again");
		expect(radios()).toHaveLength(2);
	});
});

it("warns before a choice that sync can't follow as well", async () => {
	answers([compared(false, { ...WORK, better_for_sync: 2 }, HOME)]);
	await open();
	expect(dialog().textContent).not.toContain("sends its changes for Copy 2");
	await pick(1);
	expect(dialog().textContent).toContain("sends its changes for Copy 2");
});

it("keeps direction characters of other people out of its lines", async () => {
	answers([compared(false, copyOf(1, "Work\u202e", "Body\u202e\nnext"), HOME)]);
	await open();
	expect(dialog().textContent).not.toContain("\u202e");
});

it("closes with Escape, and gives the focus back", async () => {
	answers([compared(false, WORK, HOME)]);
	await open();
	const pressed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
	act(() => void document.activeElement?.dispatchEvent(pressed));
	expect(onClose).toHaveBeenCalled();
	act(() => render(null, mount));
	await settle();
	expect(restoreFocus).toHaveBeenCalled();
});
