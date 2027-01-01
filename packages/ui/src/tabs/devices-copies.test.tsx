// @vitest-environment jsdom
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceCopies, SetAsideCopy } from "../lib/api/copy-choice";
import {
	CopiesNotUsed,
	type DeviceCopiesApi,
	DeviceCopiesProvider,
	DeviceCopyChoices,
	useDeviceCopies,
} from "./devices-copies";
import { DeviceWaitingChanges } from "./devices-waiting-changes";

const restartFeed = vi.hoisted(() => vi.fn());
vi.mock("./feed", () => ({ restartFeedOnNextLoad: restartFeed }));

let mount: HTMLElement;
beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});
afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
});

const NONE: DeviceCopies = { can_choose: true, devices: [], not_used: { copies: [], total: 0 } };
const choices = (...titles: string[]): DeviceCopies["devices"] => [
	{
		peer_device_id: "laptop",
		choices: titles.map((title, index) => ({ memory_id: index + 1, title })),
		more: false,
	},
];
const unused = (fields: Partial<SetAsideCopy> = {}): SetAsideCopy => ({
	id: 7,
	title: "Deploy steps",
	state: "set_aside",
	written_here: false,
	space: { id: "home", label: "Home" },
	set_aside_at: "2026-12-30T10:00:00.000Z",
	only_one_left: false,
	newer_than_used: false,
	...fields,
});

/** Answers the reads in turn, and then with the last one. */
function fakeApi(...reads: DeviceCopies[]) {
	const load = vi.fn<DeviceCopiesApi["load"]>().mockResolvedValue(reads.at(-1) ?? NONE);
	for (const read of reads.slice(0, -1)) load.mockResolvedValueOnce(read);
	return {
		load,
		show: vi.fn<DeviceCopiesApi["show"]>(async () => ({ status: "shown", newer_copy: null })),
		choose: vi.fn<DeviceCopiesApi["choose"]>(async (_id, restoreFocus) => {
			restoreFocus();
			return true;
		}),
	};
}

function Page({ api, revision }: { api: DeviceCopiesApi; revision: number | undefined }) {
	return (
		<DeviceCopiesProvider value={useDeviceCopies({ api, revision })}>
			<h2 id="devices-heading" tabIndex={-1}>
				Devices
			</h2>
			<DeviceCopyChoices peerId="laptop" />
			<DeviceCopyChoices peerId="phone" />
			<CopiesNotUsed />
		</DeviceCopiesProvider>
	);
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));

async function show(api: DeviceCopiesApi, revision: number | null = 1) {
	await act(async () => render(<Page api={api} revision={revision ?? undefined} />, mount));
	await settle();
}
async function press(label: string) {
	const button = mount.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!button) throw new Error(`Missing button ${label}`);
	button.focus();
	await act(async () => button.click());
	await settle();
}

describe("the memories to choose for", () => {
	it("are listed under their device, and open the dialog for one of them", async () => {
		const api = fakeApi({ ...NONE, devices: choices("Deploy", "Release") }, NONE);
		await show(api);
		expect(mount.querySelectorAll("ul")).toHaveLength(1);
		await press("Choose a copy of Release");
		expect(api.choose).toHaveBeenCalledWith(2, expect.any(Function));
		expect(restartFeed).toHaveBeenCalledOnce();
		expect(mount.querySelector("ul")).toBeNull();
		expect(document.activeElement?.id).toBe("devices-heading");
	});

	it("keep the focus in the list while others are left", async () => {
		await show(fakeApi({ ...NONE, devices: choices("Deploy") }, { ...NONE, devices: later() }));
		await press("Choose a copy of Deploy");
		expect(document.activeElement?.className).toContain("devices-copy-choices");
	});

	it("aren't read again when nothing was chosen", async () => {
		const api = fakeApi({ ...NONE, devices: choices("Deploy") });
		api.choose.mockResolvedValue(false);
		await show(api);
		await press("Choose a copy of Deploy");
		expect(api.load).toHaveBeenCalledOnce();
		expect(restartFeed).not.toHaveBeenCalled();
	});

	it("name the command where this Viewer can't store a choice", async () => {
		await show(fakeApi({ ...NONE, can_choose: false, devices: choices("Deploy") }));
		expect(mount.querySelector("button")).toBeNull();
		expect(mount.textContent).toContain("codemem sync duplicates use <id>");
	});

	it.each([
		[true, ["Other"]],
		[false, ["Deploy", "Other"]],
	])("aren't named twice when there are buttons: %s", async (can_choose, expected) => {
		const message = "2 changes are waiting";
		const changes = [{ cause: "two_copies", count: 2, message, titles: ["Deploy", "Other"] }];
		const space = { label: "Work", note: null, changes };
		const waiting = { label: "Waiting for your choice", count: 2, spaces: [space] } as never;
		const api = fakeApi({ ...NONE, can_choose, devices: choices("Deploy") });
		const Row = () => (
			<DeviceCopiesProvider value={useDeviceCopies({ api, revision: 1 })}>
				<DeviceWaitingChanges peerId="laptop" waiting={waiting} />
			</DeviceCopiesProvider>
		);
		await act(async () => render(<Row />, mount));
		await settle();
		expect([...mount.querySelectorAll("li")].map(({ textContent }) => textContent)).toEqual(
			expected,
		);
	});

	it("say when there are more", async () => {
		const [device] = choices("Deploy") as [DeviceCopies["devices"][number]];
		await show(fakeApi({ ...NONE, devices: [{ ...device, more: true }] }));
		expect(mount.textContent).toContain("More memories need a choice.");
	});
});

const later = (): DeviceCopies["devices"] => [
	{ peer_device_id: "laptop", choices: [{ memory_id: 9, title: "Later" }], more: false },
];

describe("the copies not used here", () => {
	it("are hidden without any, and not read before Devices has loaded", async () => {
		const api = fakeApi(NONE);
		await show(api, null);
		expect(api.load).not.toHaveBeenCalled();
		await show(api);
		expect(mount.textContent).toBe("Devices");
	});

	it("can be shown again, and say so where the focus goes", async () => {
		const api = fakeApi({ ...NONE, not_used: { copies: [unused()], total: 1 } }, NONE);
		api.show.mockResolvedValue({ status: "shown", newer_copy: 3 });
		await show(api);
		await press("Show again: Deploy steps");
		expect(api.show).toHaveBeenCalledWith(7);
		expect(restartFeed).toHaveBeenCalledOnce();
		expect(document.activeElement?.textContent).toBe(
			'"Deploy steps" is shown on this device again. Another copy has a newer text.',
		);
		expect(mount.querySelector("li")).toBeNull();
	});

	it("say why a copy is still not shown", async () => {
		const api = fakeApi({ ...NONE, not_used: { copies: [unused()], total: 1 } });
		api.show.mockRejectedValue(new Error("Codemem is saving other changes."));
		await show(api);
		await press("Show again: Deploy steps");
		expect(document.activeElement?.textContent).toBe("Codemem is saving other changes.");
		expect(mount.querySelector("li")).not.toBeNull();
	});

	it("say what is special about a copy, and how many more there are", async () => {
		const copy = unused({ only_one_left: true, newer_than_used: true });
		await show(fakeApi({ ...NONE, not_used: { copies: [copy], total: 13 } }));
		expect(mount.textContent).toContain("doesn't show the memory at all");
		expect(mount.textContent).toContain("It has a newer text than the copy in use.");
		expect(mount.textContent).toContain("12 more copies aren't listed here.");
		expect(mount.textContent).toContain("codemem sync duplicates --set-aside");
	});
});

it("keeps what it showed when a later read fails", async () => {
	const api = fakeApi({ ...NONE, not_used: { copies: [unused()], total: 1 } });
	await show(api);
	api.load.mockRejectedValue(new Error("gone"));
	await show(api, 2);
	expect(mount.textContent).toContain("Deploy steps");
});
