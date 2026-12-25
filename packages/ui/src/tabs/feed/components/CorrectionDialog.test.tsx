import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openActionMenu } from "../../../menu-test-utils";
import { FeedItemMenu } from "./FeedItemMenu";

vi.mock("../../../lib/notice", () => ({ showGlobalNotice: vi.fn() }));

const body = "🌿\r\nThe interval is one day. Keep this sentence.";
const memory = {
	audience: { space: "Garden", devices: 2, held: false, token: "a".repeat(64) },
	body,
	visibility: "shared",
	revision: 7,
	history: [{ before: "one hour", after: "one day", changedAt: "2026-12-17T18:00:00Z" }],
};
let mount: HTMLDivElement;
const request = vi.fn();
const onSaved = vi.fn();

beforeEach(() => {
	vi.stubGlobal("fetch", request.mockReset());
	onSaved.mockReset();
	mount = document.createElement("div");
	document.body.append(mount);
	act(() =>
		render(
			<FeedItemMenu
				title="Watering schedule"
				disabled={false}
				onForget={vi.fn()}
				correction={{ memoryId: 42, onSaved }}
			/>,
			mount,
		),
	);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.unstubAllGlobals();
});

function button(label: string) {
	const control = Array.from(document.querySelectorAll("button")).find(
		(item) => item.textContent === label,
	);
	if (!control) throw new Error(`Missing ${label}`);
	return control;
}

async function open(
	visibility = "shared",
	space: string | null = "Garden",
	options = { held: false },
) {
	const audience = visibility === "shared" ? { ...memory.audience, space, ...options } : null;
	request.mockResolvedValueOnce(Response.json({ ...memory, visibility, audience }));
	openActionMenu(mount);
	await vi.waitFor(() => expect(button("Correct memory…")).toBeDefined());
	act(() => button("Correct memory…").click());
	await vi.waitFor(() => expect(document.querySelector("#correctionBody")).toBeTruthy());
}

function selectText() {
	const field = document.querySelector<HTMLTextAreaElement>("#correctionBody");
	const start = field.value.indexOf("one day");
	act(() => {
		field.setSelectionRange(start, start + 7);
		field.dispatchEvent(new Event("select", { bubbles: true }));
	});
}

function replace(value: string) {
	const field = document.querySelector<HTMLTextAreaElement>("#correctionReplacement");
	act(() => {
		field.value = value;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("checks eligibility on menu open and hides correction for an ineligible memory", async () => {
	expect(request).not.toHaveBeenCalled();
	request.mockResolvedValueOnce(new Response(null, { status: 404 }));
	const menu = openActionMenu(mount);
	await act(async () => {
		await Promise.resolve();
	});
	expect(request).toHaveBeenCalledWith(
		"/api/memories/correction",
		expect.objectContaining({
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: '{"memory_id":42}',
		}),
	);
	expect(menu.textContent).not.toContain("Correct memory");
});

it("reviews plain text and sharing before sending exact UTF-16 offsets and refreshing the card", async () => {
	await open();
	expect(document.querySelector("#correctionMemory")?.textContent).toContain(
		"Revision 7. Space: Garden",
	);
	expect(document.querySelector("details")?.textContent).toContain("one hour");
	selectText();
	replace("<b>two days</b>");
	act(() => button("Review correction").click());
	const dialog = document.querySelector('[role="dialog"]');
	expect(dialog.textContent).toContain("Future recall");
	expect(dialog.textContent).toContain("Revision 7. Space: Garden");
	expect(dialog.textContent).toContain("2 devices besides this one");
	expect(dialog.textContent).not.toContain(memory.audience.token);
	expect(dialog.querySelector("b")).toBeNull();
	expect(Array.from(dialog.querySelectorAll("dd"), (dd) => dd.textContent)).toEqual([
		"one day",
		"<b>two days</b>",
	]);
	expect(request).toHaveBeenCalledTimes(1);
	request.mockResolvedValueOnce(
		Response.json({ ...memory, revision: 8, body: body.replace("one day", "<b>two days</b>") }),
	);
	act(() => button("Save correction").click());
	await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
	const start = body.indexOf("one day");
	expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
		memory_id: 42,
		audienceToken: memory.audience.token,
		body,
		visibility: "shared",
		revision: 7,
		start,
		end: start + 7,
		replacement: "<b>two days</b>",
	});
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("withholds the shared editor without a reviewed audience", async () => {
	request.mockResolvedValueOnce(Response.json({ ...memory, audience: null }));
	const menu = openActionMenu(mount);
	await vi.waitFor(() => expect(menu.textContent).toContain("Corrections unavailable"));
	expect(menu.textContent).not.toContain("Correct memory");
});

it.each(["Garden", null])(
	"marks the potential audience when sync is held for %s",
	async (space) => {
		await open("shared", space, { held: true });
		expect(document.querySelector("#correctionMemory")?.textContent).toContain("Sync is on hold");
		expect(document.querySelector("#correctionMemory")?.textContent).toContain("2 devices");
	},
);

it("distinguishes direct pairing from Space access", async () => {
	await open("shared", null);
	expect(document.querySelector("#correctionMemory")?.textContent).toContain(
		"Direct sync: 2 devices paired",
	);
});

it("restores the selected passage in the editor after Back, including after CRLF", async () => {
	await open();
	selectText();
	replace("two days");
	act(() => button("Review correction").click());
	act(() => button("Back").click());
	const field = document.querySelector<HTMLTextAreaElement>("#correctionBody");
	expect(document.activeElement).toBe(field);
	expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("one day");
});

it("blocks invalid replacements and keeps private drafts on conflict without displaying server text", async () => {
	await open("private");
	replace("two days");
	expect(button("Review correction").disabled).toBe(true);
	selectText();
	for (const invalid of ["   ", "one day", "a".repeat(4097)]) {
		replace(invalid);
		expect(button("Review correction").disabled).toBe(true);
	}
	replace("two days");
	act(() => button("Review correction").click());
	expect(document.body.textContent).toContain("stay private");
	request.mockResolvedValueOnce(new Response("server detail", { status: 409 }));
	act(() => button("Save correction").click());
	await vi.waitFor(() =>
		expect(document.querySelector('[role="alert"]')?.textContent).toContain("reopen"),
	);
	expect(document.body.textContent).not.toContain("server detail");
	expect(JSON.parse(request.mock.calls[1][1].body)).not.toHaveProperty("audienceToken");
	expect(onSaved).not.toHaveBeenCalled();
	act(() => button("Back").click());
	expect(document.querySelector<HTMLTextAreaElement>("#correctionReplacement").value).toBe(
		"two days",
	);
	act(() => button("Cancel").click());
	expect(request).toHaveBeenCalledTimes(2);
	await vi.waitFor(() => expect(document.activeElement).toBe(mount.querySelector("button")));
});

/** The refusal gives the admin's steps, then the user's, and says when they may not be enough. */
function expectRefusalExplained() {
	const text = document.querySelector('[role="alert"]')?.textContent;
	expect(text).toContain("no Project record on this device matches it");
	expect(text).toContain(
		"In Projects, a coordinator admin can select the Project’s entry in the Space column to open Choose Space, choose the intended Space, and approve the memory’s recorded Git remote if appropriate.",
	);
	expect(text).toContain("Then sync this device, reopen the memory and try again.");
	expect(text).toContain("If the memory has no recorded Git remote, you may not be able to");
}

/** No record can settle two names, so this one doesn't send the user to an admin. */
function expectConflictExplained() {
	const text = document.querySelector('[role="alert"]')?.textContent;
	expect(text).toContain("it’s recorded under two different Projects");
	expect(text).toContain("This device won’t send it to other devices.");
	expect(text).toContain("You can still read or forget it.");
	expect(text).not.toContain("coordinator admin");
}

const NO_RECORD = "without a matching Project record";
const TWO_NAMES = "of a memory recorded under two Projects";

it.each([
	[NO_RECORD, { needsProjectConfirmation: true }, expectRefusalExplained],
	[TWO_NAMES, { projectsConflict: true }, expectConflictExplained],
	[
		"with both problems",
		{ needsProjectConfirmation: true, projectsConflict: true },
		expectConflictExplained,
	],
])("explains a preview %s instead of offering the editor", async (_, refusal, explained) => {
	const audience = { ...memory.audience, held: true, ...refusal };
	request.mockResolvedValueOnce(Response.json({ ...memory, audience }));
	openActionMenu(mount);
	await vi.waitFor(() => expect(button("Correct memory…")).toBeDefined());
	act(() => button("Correct memory…").click());
	await vi.waitFor(explained);
	expect(document.querySelector("textarea")).toBeNull();
	expect(button("Review correction").disabled).toBe(true);
	expect(document.querySelector("details")?.textContent).toContain("one hour");
	expect(document.activeElement).toBe(document.querySelector('[role="alert"]'));
	act(() => button("Cancel").click());
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(request).toHaveBeenCalledTimes(1);
});

it.each([
	[NO_RECORD, "project_confirmation_required", expectRefusalExplained],
	[TWO_NAMES, "project_names_conflict", expectConflictExplained],
])("keeps the draft and explains a refused save %s", async (_, code, explained) => {
	await open();
	selectText();
	replace("two days");
	act(() => button("Review correction").click());
	request.mockResolvedValueOnce(Response.json({ code, error: "server detail" }, { status: 409 }));
	act(() => button("Save correction").click());
	await vi.waitFor(explained);
	expect(document.body.textContent).not.toContain("server detail");
	expect(onSaved).not.toHaveBeenCalled();
	act(() => button("Back").click());
	expect(document.querySelector<HTMLTextAreaElement>("#correctionReplacement").value).toBe(
		"two days",
	);
});

it("prevents a result over the body limit and disables review when selection collapses", async () => {
	request.mockResolvedValueOnce(Response.json({ ...memory, body: body.padEnd(65536, ".") }));
	openActionMenu(mount);
	await vi.waitFor(() => expect(button("Correct memory…")).toBeDefined());
	act(() => button("Correct memory…").click());
	await vi.waitFor(() => expect(document.querySelector("#correctionBody")).toBeTruthy());
	selectText();
	replace("two days");
	expect(button("Review correction").disabled).toBe(true);
	replace("daily");
	expect(button("Review correction").disabled).toBe(false);
	const field = document.querySelector<HTMLTextAreaElement>("#correctionBody");
	act(() => {
		field.setSelectionRange(0, 0);
		field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "ArrowLeft" }));
	});
	expect(button("Review correction").disabled).toBe(true);
});
