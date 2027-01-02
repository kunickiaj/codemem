import { type ComponentChildren, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../components/primitives/radix-dialog", () => ({
	RadixDialog: ({ children, open }: { children?: ComponentChildren; open: boolean }) =>
		open ? <div role="dialog">{children}</div> : null,
}));

import type { Follow, WorkProgress } from "../lib/api/admin-work";
import { type AdminWorkState, useAdminWork } from "./admin-work-progress";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";
import { RecipientPolicyTeamMemberRemoval } from "./recipient-policy-team-member-removal";
import { SpaceAccessDialog } from "./space-access-dialog";

const WAITING: WorkProgress = {
	...{ step: "removing", done: 7, total: 20, isWaiting: true, requests: 30 },
};
const LIMIT =
	"The coordinator limits admin requests each minute, counted across all admin devices. This continues in about a minute. To stop, close this dialog.";

let mount: HTMLElement;

beforeEach(() => {
	mount = document.createElement("div");
	document.body.append(mount);
});

afterEach(() => {
	act(() => render(null, mount));
	mount.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));
const button = (label: string) => {
	const found = [...document.querySelectorAll("button")].find(
		(item) => item.textContent === label || item.getAttribute("aria-label") === label,
	);
	if (!found) throw new Error(`button missing: ${label}`);
	return found;
};
async function press(label: string) {
	act(() => button(label).click());
	await settle();
}

/** A save that ends only when the test says so. */
function openSave() {
	let follow: Follow = {};
	let finish: (result: unknown) => void = () => {};
	return {
		commit: vi.fn((...given: unknown[]) => {
			follow = given.at(-1) as Follow;
			return new Promise<never>((resolve) => {
				finish = resolve as typeof finish;
			});
		}),
		report: (progress: WorkProgress) => act(() => follow.onProgress?.(progress)),
		isStopped: () => follow.signal?.aborted,
		finish: async (result: unknown) => {
			finish(result);
			await settle();
		},
	};
}

it("stops the removal of a person when it closes, and refreshes Sharing", async () => {
	const save = openSave();
	const onRemoved = vi.fn();
	const preview = {
		...{ teamName: "Product", identityId: "casey", displayName: "Casey" },
		...{ devices: [], pendingInvitations: [], expectedDigest: "digest-1" },
	};
	act(() =>
		render(
			<RecipientPolicyTeamMemberRemoval
				actions={{
					people: async () => null,
					preview: async () => preview,
					commit: save.commit,
					retryRevokes: vi.fn(),
				}}
				disabled={false}
				members={[{ identityId: "casey", displayName: "Casey" }]}
				onRemoved={onRemoved}
				teamId="team-product"
				teamName="Product"
			/>,
			mount,
		),
	);
	await press("Remove a member from Product");
	act(() => mount.querySelector<HTMLInputElement>('input[type="radio"]')?.click());
	await press("Review removal");
	await press("Remove Casey");
	expect(button("Close").disabled).toBe(true);

	save.report(WAITING);
	expect(mount.textContent).toContain(LIMIT);
	expect(mount.textContent).toContain("Spaces done: 7 of 20");
	await press("Close");

	expect(save.isStopped()).toBe(true);
	expect(onRemoved).toHaveBeenCalledOnce();
	await save.finish({ appliedHere: true, invitations: [] });
	expect(mount.querySelector('[role="dialog"]')).toBeNull();
	await press("Remove a member from Product");
	expect(mount.textContent).toContain("Choose a member.");
});

it("stops a Team's change when it closes, and refreshes Sharing", async () => {
	const save = openSave();
	const onChanged = vi.fn();
	const laptop = { deviceId: "device-l", name: "Laptop", shortId: "device-l", person: "Ada" };
	const team = {
		...{ managed: true, takesReviewedOnly: false, people: [], withoutOwner: [] },
		devices: [{ ...laptop, enabled: true, state: "included" }],
	};
	const preview = {
		...{ digest: "digest-1", nothingToSave: false, changesTeam: true, person: null },
		...{ spaces: [], onThisDevice: [], ownEntries: [], ownEntriesUnread: [] },
		...{ missingReviews: [], refusedHere: [], checkedHere: true, warnings: [] },
		needsUpgradeConfirmation: false,
	};
	const calls = {
		load: async () => team,
		loadCopy: async () => null,
		preview: async () => preview,
		commit: save.commit,
	} as unknown as Parameters<typeof RecipientPolicyTeamDevices>[0]["managedCalls"];
	act(() =>
		render(
			<RecipientPolicyTeamDevices
				disabled={false}
				displayName="Core"
				managedCalls={calls}
				onChanged={onChanged}
				teamId="team-a"
			/>,
			mount,
		),
	);
	await press("People and devices in Core");
	await press("Exclude Laptop (device-l)");
	await press("Save");
	expect(button("Close People and devices").disabled).toBe(true);

	save.report(WAITING);
	expect(mount.textContent).toContain(LIMIT);
	await press("Close People and devices");

	expect(save.isStopped()).toBe(true);
	expect(onChanged).toHaveBeenCalledOnce();
	expect(mount.querySelector('[role="dialog"]')).toBeNull();
});

it("stops a Space's review when it closes", async () => {
	const onClose = vi.fn();
	let sent: AbortSignal | null | undefined;
	const access = { revision: 3, inventory: "keys-1", devices: [], people: [] };
	const teams = [{ teamId: "team-a", name: "Core", shortId: "team-a", selected: false }];
	const answer = async (path: string, init?: RequestInit) => {
		if (path.startsWith("/api/sync/admin-work/"))
			return Response.json({ progress: { ...WAITING, step: null, total: 0 } });
		if (!path.endsWith("/preview")) return Response.json({ ...access, teams });
		sent = init?.signal;
		return new Promise<Response>(() => {});
	};
	vi.stubGlobal("fetch", vi.fn(answer));
	const target = { groupId: "group-a", spaceId: "space-1", name: "Team code" };
	act(() =>
		render(<SpaceAccessDialog onClose={onClose} onSaved={vi.fn()} target={target} />, mount),
	);
	await settle();
	act(() => mount.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
	vi.useFakeTimers();
	act(() => button("Review changes").click());
	expect(button("Close").disabled).toBe(true);

	await act(async () => void (await vi.advanceTimersByTimeAsync(100_000)));
	expect(mount.textContent).toContain(LIMIT);
	expect(mount.textContent).not.toContain(" of 0");
	act(() => button("Close").click());
	expect(onClose).toHaveBeenCalledOnce();

	act(() => render(null, mount));
	expect(sent?.aborted).toBe(true);
});

it("says why loading a Space takes long", async () => {
	vi.useFakeTimers();
	let sent: AbortSignal | null | undefined;
	const answer = async (path: string, init?: RequestInit) => {
		if (path.startsWith("/api/sync/admin-work/"))
			return Response.json({ progress: { ...WAITING, step: null, total: 0 } });
		sent = init?.signal;
		return new Promise<Response>(() => {});
	};
	vi.stubGlobal("fetch", vi.fn(answer));
	const target = { groupId: "group-a", spaceId: "space-1", name: "Team code" };
	act(() =>
		render(<SpaceAccessDialog onClose={vi.fn()} onSaved={vi.fn()} target={target} />, mount),
	);
	await act(async () => void (await vi.advanceTimersByTimeAsync(2_500)));

	expect(mount.textContent).toContain(LIMIT);
	act(() => render(null, mount));
	expect(sent?.aborted).toBe(true);
});

it("stops reading a Team when it closes", async () => {
	let follow: Follow = {};
	const load = vi.fn((_teamId: string, given: Follow) => {
		follow = given;
		return new Promise<never>(() => {});
	});
	const calls = { load, loadCopy: async () => null } as unknown as Parameters<
		typeof RecipientPolicyTeamDevices
	>[0]["managedCalls"];
	act(() =>
		render(
			<RecipientPolicyTeamDevices
				disabled={false}
				displayName="Core"
				managedCalls={calls}
				teamId="team-a"
			/>,
			mount,
		),
	);
	await press("People and devices in Core");
	act(() => follow.onProgress?.({ ...WAITING, step: null, total: 0 }));
	expect(mount.textContent).toContain(LIMIT);
	await press("Close People and devices");

	expect(follow.signal?.aborted).toBe(true);
});

it("starts no further step of a change after its dialog is gone", async () => {
	let work: AdminWorkState | undefined;
	const Dialog = () => {
		work = useAdminWork();
		return null;
	};
	act(() => render(<Dialog />, mount));
	act(() => render(null, mount));
	const send = vi.fn(async () => undefined);

	await expect(work?.run(send)).rejects.toThrow("The dialog closed");
	expect(send).not.toHaveBeenCalled();
});
