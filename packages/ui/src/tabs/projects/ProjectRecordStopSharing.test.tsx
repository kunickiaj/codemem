/* Stop sharing, from Choose Space to the coordinator's record: the real dialogs, Viewer routes and
 * coordinator, all in this process. */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const notice = vi.hoisted(() => vi.fn());
vi.mock("../../lib/notice", () => ({ showGlobalNotice: notice }));

import { ProjectRecordDialogHost } from "./ProjectRecordDialogs";
import { ProjectSpaceCell } from "./ProjectSpaceCell";
import { createProjectRecordClickFixture } from "./project-record-click-fixture.js";
import { projectRecordsState, recordDialog, refreshProjectRecords } from "./project-record-state";

let coordinator: Awaited<ReturnType<typeof createProjectRecordClickFixture>>;
let mount: HTMLDivElement;

beforeEach(async () => {
	notice.mockReset();
	coordinator = await createProjectRecordClickFixture();
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(async () => {
	act(() => render(null, mount));
	mount.remove();
	recordDialog.value = null;
	projectRecordsState.value = { status: "loading" };
	await coordinator.close();
});

const button = (name: string) =>
	[...document.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.textContent === name,
	);

/** Waits for a button that can be clicked, then clicks it. */
async function click(name: string): Promise<void> {
	await vi.waitFor(() => expect(button(name)?.disabled).toBe(false));
	await act(async () => button(name)?.click());
}

/** Opens Choose Space for garden, chooses This device only and previews it. */
async function previewStopSharing(): Promise<void> {
	await act(async () => {
		await refreshProjectRecords();
	});
	act(() =>
		render(
			<>
				<ProjectRecordDialogHost scopeLabels={{}} />
				<ProjectSpaceCell projectName="garden" scopeLabels={{}} />
			</>,
			mount,
		),
	);
	await click("Garden team");
	await vi.waitFor(() => expect(document.querySelector("#projectRecordSpace")).not.toBeNull());
	const select = document.querySelector<HTMLSelectElement>("#projectRecordSpace");
	act(() => {
		if (!select) return;
		select.value = "";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await click("Preview change");
	await vi.waitFor(() =>
		expect(document.querySelector("h2")?.textContent).toBe("Stop sharing garden?"),
	);
}

// The coordinator accepts 64 remotes. The Viewer files a Project with at most 50.
it.each([1, 51, 64])("deletes a record that approves %i remotes", async (count) => {
	const remotes = Array.from({ length: count }, (_, index) => `example.com/team/garden-${index}`);
	await coordinator.record(remotes);
	expect((await coordinator.records())[0]?.approved_remotes).toHaveLength(count);
	await previewStopSharing();

	await click("Stop sharing garden");

	await vi.waitFor(() => expect(notice).toHaveBeenCalledWith("garden is no longer shared"));
	expect(await coordinator.records()).toEqual([]);
});

it("deletes a record while a current member of its Space is no longer enrolled", async () => {
	await coordinator.record([]);
	await coordinator.removeStudioEnrollment();
	await previewStopSharing();
	expect(button("Waiting for updates")).toBeUndefined();

	await click("Stop sharing garden");

	await vi.waitFor(() => expect(notice).toHaveBeenCalledWith("garden is no longer shared"));
	expect(await coordinator.records()).toEqual([]);
});
