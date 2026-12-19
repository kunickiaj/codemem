import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../internal", () => ({
	dialogToneClassName: () => "",
	resolveCurrentDialog: vi.fn(),
}));

import { SyncDialogBody } from "./sync-dialog-body";

let mount: HTMLDivElement | null = null;

afterEach(() => {
	if (mount) act(() => render(null, mount as HTMLDivElement));
	mount?.remove();
	mount = null;
});

it("lists a confirmation's details inside its description", () => {
	// Arrange
	mount = document.createElement("div");
	document.body.appendChild(mount);

	// Act
	act(() => {
		render(
			<SyncDialogBody
				descriptionId="confirm-description"
				titleId="confirm-title"
				request={{
					kind: "confirm",
					title: "Join this coordinator?",
					description: "These paired devices stop receiving memories:",
					details: ["laptop: 1 memory (docs: 1)", "studio: no memories yet"],
				}}
			/>,
			mount as HTMLDivElement,
		);
	});

	// Assert: the list is part of the text the dialog announces as its description.
	const description = mount.querySelector("#confirm-description");
	const items = Array.from(description?.querySelectorAll("li") ?? []).map((li) => li.textContent);
	expect(items).toEqual(["laptop: 1 memory (docs: 1)", "studio: no memories yet"]);
});
