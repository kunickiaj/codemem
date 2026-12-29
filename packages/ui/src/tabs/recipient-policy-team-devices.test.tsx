import { type ComponentChildren, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({
		ariaLabelledby,
		children,
		contentId,
		open,
	}: {
		ariaLabelledby?: string;
		children?: ComponentChildren;
		contentId: string;
		open: boolean;
	}) =>
		open ? (
			<div aria-labelledby={ariaLabelledby} id={contentId} role="dialog">
				{children}
			</div>
		) : null,
}));

import { TeamDeviceReviewApiError, type TeamReviewDevice } from "../lib/api/team-device-review";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";

const device = (overrides: Partial<TeamReviewDevice>): TeamReviewDevice => ({
	deviceId: "device-greenroom",
	displayName: "greenroom",
	identityId: "identity-adam",
	identityDisplayName: "adam",
	assignmentVersion: 2,
	decision: null,
	eligible: false,
	leftOutByRecovery: false,
	...overrides,
});

let mount: HTMLElement;

beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	render(null, mount);
	mount.remove();
});

const flush = () =>
	act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});

const button = (label: string) =>
	[...document.querySelectorAll("button")].find(
		(candidate) =>
			candidate.textContent === label || candidate.getAttribute("aria-label") === label,
	) as HTMLButtonElement | undefined;

async function openDevices(props: Partial<Parameters<typeof RecipientPolicyTeamDevices>[0]> = {}) {
	const onChanged = vi.fn();
	const loadDevices =
		props.loadDevices ??
		vi.fn().mockResolvedValue([
			device({}),
			device({
				deviceId: "device-mac",
				displayName: "Mac",
				eligible: true,
				decision: "included",
			}),
		]);
	const saveDecision =
		props.saveDecision ??
		vi.fn().mockResolvedValue(device({ decision: "included", eligible: true }));
	// Most of these Teams aren't ones that the coordinator manages.
	const managedCalls = props.managedCalls ?? {
		load: vi.fn().mockResolvedValue(null),
		loadCopy: vi.fn().mockResolvedValue(null),
		preview: vi.fn(),
		commit: vi.fn(),
	};
	act(() => {
		render(
			<RecipientPolicyTeamDevices
				disabled={false}
				displayName="SRE"
				managedCalls={managedCalls}
				loadDevices={loadDevices}
				onChanged={onChanged}
				saveDecision={saveDecision}
				teamId="team-sre"
			/>,
			mount,
		);
	});
	act(() => button("People and devices in SRE")?.click());
	await flush();
	return { loadDevices, saveDecision, onChanged };
}

describe("Team devices", () => {
	it("lists member devices with whether each receives the Team", async () => {
		await openDevices();

		const rows = [...document.querySelectorAll(".recipient-policy-team-device")].map((row) => [
			row.querySelector("strong")?.textContent,
			row.querySelector(".badge")?.textContent,
			row.querySelector(".badge")?.className,
		]);
		// Devices that receive the Team come first.
		expect(rows).toEqual([
			["Mac", "Receives this Team", "badge badge-online"],
			["greenroom", "Not included", "badge badge-offline"],
		]);
		expect(button("Include greenroom")).toBeDefined();
		expect(button("Exclude Mac")).toBeDefined();
	});

	it("includes a device only after the reviewer confirms it", async () => {
		const { saveDecision, onChanged } = await openDevices();

		act(() => button("Include greenroom")?.click());
		expect(saveDecision).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("greenroom will receive SRE's Projects.");
		act(() => button("Include device")?.click());
		await flush();

		expect(saveDecision).toHaveBeenCalledWith({
			teamId: "team-sre",
			deviceId: "device-greenroom",
			decision: "included",
			assignmentVersion: 2,
		});
		expect(onChanged).toHaveBeenCalled();
		expect(document.querySelector("[role=status]")?.textContent).toBe(
			"greenroom now receives SRE.",
		);
		expect(button("Exclude greenroom")).toBeDefined();
	});

	it("explains a refused change and keeps the list", async () => {
		await openDevices({
			saveDecision: vi
				.fn()
				.mockRejectedValue(new TeamDeviceReviewApiError(409, "device_assignment_changed")),
		});

		act(() => button("Include greenroom")?.click());
		act(() => button("Include device")?.click());
		await flush();

		expect(document.querySelector("[role=alert]")?.textContent).toContain(
			"moved to another person since you opened the list",
		);
		// The confirmation stays open under the device, so the change can be retried or cancelled.
		expect(button("Include device")?.disabled).toBe(false);
		expect(button("Cancel")).toBeDefined();
	});

	it("offers no change for a device a Team recovery excluded", async () => {
		await openDevices({
			loadDevices: vi.fn().mockResolvedValue([device({ leftOutByRecovery: true })]),
		});

		expect(document.body.textContent).toContain("Excluded by a Team recovery");
		expect(button("Include greenroom")).toBeUndefined();
	});

	it("can be closed while a device list never finishes loading", async () => {
		await openDevices({ loadDevices: vi.fn(() => new Promise<TeamReviewDevice[]>(() => {})) });

		expect(document.body.textContent).toContain("Loading devices…");
		act(() => button("Close People and devices")?.click());

		expect(document.getElementById("recipientPolicyTeamDevicesDialog")).toBeNull();
	});

	it("ignores a list that finishes loading after the dialog was closed and reopened", async () => {
		const resolvers: Array<(devices: TeamReviewDevice[]) => void> = [];
		const loadDevices = vi.fn(
			() => new Promise<TeamReviewDevice[]>((resolve) => resolvers.push(resolve)),
		);
		await openDevices({ loadDevices });
		act(() => button("Close People and devices")?.click());
		act(() => button("People and devices in SRE")?.click());
		await flush();

		await act(async () => resolvers[1]?.([device({ displayName: "current list" })]));
		await act(async () => resolvers[0]?.([device({ displayName: "stale list" })]));

		expect(document.body.textContent).toContain("current list");
		expect(document.body.textContent).not.toContain("stale list");
		expect(document.body.textContent).not.toContain("Loading devices…");
	});

	it("explains a Team that doesn't use reviewed devices", async () => {
		await openDevices({
			loadDevices: vi
				.fn()
				.mockRejectedValue(new TeamDeviceReviewApiError(409, "team_not_reviewable")),
		});

		expect(document.querySelector("[role=alert]")?.textContent).toContain(
			"doesn't use reviewed devices",
		);
	});
});
