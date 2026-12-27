// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeviceQuestion } from "../lib/api/device-questions";
import { DeviceQuestions, type DeviceQuestionsApi } from "./device-questions";
import { mountDevices } from "./devices";

const OWN: DeviceQuestion = {
	kind: "confirm_own_device",
	device_id: "device-a",
	name: "Travel laptop",
	fingerprint: "key-now",
	earlier_fingerprints: [],
	assigned: true,
	revision: "revision-a",
};
const CHANGED: DeviceQuestion = {
	...OWN,
	kind: "approve_key",
	device_id: "device-b",
	name: null,
	earlier_fingerprints: ["key-before"],
};

let mount: HTMLElement;

beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
});

function fakeApi(questions: DeviceQuestion[], overrides: Partial<DeviceQuestionsApi> = {}) {
	return {
		load: vi.fn(async () => questions),
		answer: vi.fn(async () => undefined),
		confirm: vi.fn(async () => true),
		...overrides,
	};
}

async function show(api: DeviceQuestionsApi, revision = 1) {
	await act(async () => render(<DeviceQuestions api={api} revision={revision} />, mount));
}

async function press(label: string) {
	const button = mount.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!button) throw new Error(`Missing button ${label}`);
	await act(async () => button.click());
	// The answer ends in another read, which starts after the first render.
	await act(async () => {});
}

const status = () => mount.querySelector('[role="status"]')?.textContent;

it("shows nothing when nothing is open", async () => {
	await show(fakeApi([]));
	expect(mount.textContent).toBe("");
});

it("shows device, ID and key in the dialog, and sends what it showed", async () => {
	const load = vi.fn<DeviceQuestionsApi["load"]>().mockResolvedValueOnce([OWN]);
	const api = fakeApi([], { load: load.mockResolvedValue([]) });
	await show(api);
	await press("Confirm Travel laptop is yours");
	const dialog = vi.mocked(api.confirm).mock.calls[0]?.[0];
	expect(dialog?.title).toContain("Travel laptop");
	expect(dialog?.description).toContain("Compare all of it");
	expect(dialog?.details).toEqual(["Device ID device-a", "Fingerprint key-now"]);
	expect(api.answer).toHaveBeenCalledWith(OWN);
	expect(status()).toBe("Confirmed Travel laptop.");
	expect(document.activeElement).toBe(mount.querySelector('[role="status"]'));
	expect(mount.querySelector("li")).toBeNull();
});

it("keeps a device that nothing assigns closed until it is opened", async () => {
	const other: DeviceQuestion = { ...OWN, device_id: "device-c", name: "Mia", assigned: false };
	const api = fakeApi([OWN, other]);

	await show(api);

	const details = [...mount.querySelectorAll("details")].find(
		(one) => one.querySelector("summary")?.textContent === "Other paired devices",
	);
	expect(details?.open).toBe(false);
	expect(details?.textContent).toContain("Paired with this device.");
	expect(details?.textContent).not.toContain("Travel laptop");
	await press("Confirm Mia is yours");
	expect(api.answer).toHaveBeenCalledWith(other);
	expect(status()).toBe("Confirmed Mia. Answer on your other devices too.");
	expect(vi.mocked(api.confirm).mock.calls[0]?.[0].description).toContain(
		"To take back a wrong answer, unpair the device. That doesn't undo what it already changed.",
	);
});

it("shows the earlier and the new key of a changed device", async () => {
	const api = fakeApi([CHANGED]);
	await show(api);
	expect(mount.textContent).toContain("Earlier fingerprint key-before");
	expect(mount.textContent).toContain("New fingerprint key-now");
	await press("Review the new key of device-b");
	expect(vi.mocked(api.confirm).mock.calls[0]?.[0].details).toEqual([
		"Device ID device-b",
		"Earlier fingerprint key-before",
		"New fingerprint key-now",
	]);
	expect(api.answer).toHaveBeenCalledWith(CHANGED);
});

it("shows no control or direction characters from another device", async () => {
	const api = fakeApi([{ ...CHANGED, name: "Lap\u202etop\u0007", device_id: "device\u2066-b" }]);
	await show(api);
	await press("Review the new key of Lap top ");
	const { title, details } = vi.mocked(api.confirm).mock.calls[0]?.[0] ?? {};
	expect(title).toBe("Approve the new key of Lap top ?");
	expect(details?.[0]).toBe("Device ID device -b");
	expect(mount.textContent).not.toMatch(/[\p{Cc}\p{Cf}]/u);
});

it("sends nothing when the person cancels", async () => {
	const api = fakeApi([OWN], { confirm: vi.fn(async () => false) });
	await show(api);
	await press("Confirm Travel laptop is yours");
	expect(api.answer).not.toHaveBeenCalled();
});

it("says when the answer was refused and reads the questions again", async () => {
	const api = fakeApi([OWN], {
		answer: vi.fn(async () => {
			throw new Error("This device's key or Identity changed.");
		}),
	});
	await show(api);
	await press("Confirm Travel laptop is yours");
	expect(status()).toBe("This device's key or Identity changed.");
	expect(api.load).toHaveBeenCalledTimes(2);
});

it("reads the questions again when Devices reloads, and offers a retry when that fails", async () => {
	const api = fakeApi([OWN]);
	await show(api, 1);
	vi.mocked(api.load).mockRejectedValueOnce(new Error("offline"));
	await show(api, 2);
	expect(api.load).toHaveBeenCalledTimes(2);
	expect(mount.textContent).toContain("could not be loaded");
	expect(mount.textContent).toContain("Travel laptop");
});

it("is part of Devices, except while Devices loads", async () => {
	const api = fakeApi([OWN]);
	const intent = {
		version: 1,
		teams: [],
		identities: [],
		teamMemberships: [],
		identityDevices: [],
		projectRecipients: [],
	} as unknown as Parameters<typeof mountDevices>[1];
	const open = (loading: boolean) =>
		act(async () =>
			mountDevices(mount, intent, { version: 1, items: [] }, [], [], {
				deviceQuestionsApi: api,
				deviceQuestionsRevision: 1,
				loading,
			}),
		);
	await open(true);
	expect(api.load).not.toHaveBeenCalled();
	await open(false);
	await act(async () => {});
	expect(mount.querySelector("#devices-questions-heading")?.textContent).toBe("Confirm devices");
});
