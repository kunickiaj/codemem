// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { RefusedAccess } from "./devices-refused-access";

const mount = document.createElement("div");
afterEach(() => render(null, mount));

async function show(report: Awaited<ReturnType<typeof load>>) {
	load.mockResolvedValue(report);
	await act(async () => {
		render(<RefusedAccess load={load} revision={1} />, mount);
	});
}
const load = vi.fn<NonNullable<Parameters<typeof RefusedAccess>[0]["load"]>>();

it("names each device, Space and the command that ends the access", async () => {
	await show({
		summary:
			"Devices still had access in 1 place in a group whose access the coordinator manages, after a removal or exclusion.",
		items: [
			{
				device: "Desktop",
				space: "Engineering",
				why: "although it's excluded in a Team's device review",
				command: "codemem coordinator domain access g s --remove-device d",
			},
		],
	});

	expect(mount.textContent).toContain("still had access in 1 place");
	expect(mount.querySelector("li")?.textContent).toBe(
		`Desktop still has access to "Engineering" although it's excluded in a Team's device review. To end the access, run codemem coordinator domain access g s --remove-device d`,
	);
});

it("says which Team gives the access and what the command ends", async () => {
	await show({
		summary: "Devices still had access in 1 place.",
		items: [
			{
				device: "Desktop",
				space: "Engineering",
				why: "although it's excluded in a Team's device review",
				through: "It has access through Team t.",
				command: "codemem coordinator team exclude t d",
			},
		],
	});

	expect(mount.querySelector("li")?.textContent).toContain(
		"device review. It has access through Team t. To end the access, run codemem coordinator team exclude t d",
	);
});

it("shows nothing when there is nothing to end", async () => {
	await show({ summary: null, items: [] });

	expect(mount.textContent).toBe("");
});
