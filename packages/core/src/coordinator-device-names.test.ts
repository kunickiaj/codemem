import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	coordinatorCreateInviteAction,
	coordinatorEnrollDeviceAction,
	coordinatorImportInviteAction,
	coordinatorListDevicesAction,
} from "./coordinator-actions.js";
import {
	ADMIN,
	COORDINATOR,
	coordinator,
	type Device,
	GROUP,
	keyFields,
	newDevice,
	SPACE,
	spaceWithTwoMembers,
	testDirectory,
	type World,
} from "./coordinator-stored-device-test-fixture.js";
import {
	getCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";

const UNREADABLE = "Lap\0top";
const REFUSED = [
	["a null character", UNREADABLE, "invalid"],
	["a line break", "Lap\ntop", "invalid"],
	["121 characters", "x".repeat(121), "too_long"],
] as const;
const REFUSED_IDS = [
	["a null character", "dev\0ice"],
	["a line break", "dev\nice"],
	["257 characters", "d".repeat(257)],
] as const;

async function joinByLink(w: World, device: Device, policy: string, displayName: string) {
	const expiresAt = new Date(Date.now() + 1_000_000).toISOString();
	const { token } = await w.store.createInvite({ groupId: GROUP, policy, expiresAt });
	return w.post("/v1/join", { token, ...keyFields(device), display_name: displayName });
}

/** Each route that stores the name a device sends, and the table it writes. */
const ROUTES = {
	"joining by link": {
		table: "enrolled_devices",
		field: "recipient_display_name",
		send: (w: World, device: Device, name: string) => joinByLink(w, device, "auto_admit", name),
	},
	"asking to join": {
		table: "coordinator_join_requests",
		field: "recipient_display_name",
		send: (w: World, device: Device, name: string) =>
			joinByLink(w, device, "approval_required", name),
	},
	"adding a device as an admin": {
		table: "enrolled_devices",
		field: "display_name",
		send: (w: World, device: Device, name: string) => {
			const body = { group_id: GROUP, ...keyFields(device), display_name: name };
			return w.post("/v1/admin/devices", body, ADMIN);
		},
	},
};

describe.each(["SQLite", "D1"] as const)("%s", (backend) => {
	describe.each(Object.entries(ROUTES))("%s", (_route, { table, field, send }) => {
		it.each(REFUSED)("refuses a name with %s and stores nothing", async (_case, name, error) => {
			const w = await coordinator(backend);
			const device = newDevice("device");
			const answer = await send(w, device, name);
			expect(answer).toMatchObject({ status: 400, body: { error: `${field}_${error}` } });
			expect(w.storedName(table, device)).toBeUndefined();
		});

		it.each(REFUSED_IDS)("refuses a device ID with %s and stores nothing", async (_case, id) => {
			const w = await coordinator(backend);
			const device = { ...newDevice("device"), deviceId: id };
			const answer = await send(w, device, "Laptop");
			expect(answer).toEqual({ status: 400, body: { error: "device_id_invalid" } });
			expect(w.storedName(table, device)).toBeUndefined();
			const admin = { groupId: GROUP, remoteUrl: COORDINATOR, adminSecret: "fixture-admin" };
			expect(await coordinatorListDevicesAction(admin)).toEqual([]);
		});

		it("accepts a device that sends its ID, and tidies spaces", async () => {
			const w = await coordinator(backend);
			const [unnamed, named] = [newDevice("unnamed"), newDevice("named")];
			expect((await send(w, unnamed, unnamed.deviceId)).status).toBe(200);
			expect((await send(w, named, "  My   laptop ")).status).toBe(200);
			expect(w.storedName(table, unnamed)).toBe(unnamed.deviceId);
			expect(w.storedName(table, named)).toBe("My laptop");
		});
	});

	it.each([
		["unreadable", UNREADABLE, null],
		["readable", "My laptop", "My laptop"],
	])("approves a request that was stored with an %s name", async (_case, stored, expected) => {
		const w = await coordinator(backend);
		const device = newDevice("device");
		const { body } = await joinByLink(w, device, "approval_required", "Laptop");
		w.db.prepare("UPDATE coordinator_join_requests SET display_name = ?").run(stored);
		const approve = { request_id: body.request_id };
		const answer = await w.post("/v1/admin/join-requests/approve", approve, ADMIN);
		expect(answer.status).toBe(200);
		expect(w.storedName("enrolled_devices", device)).toBe(expected);
		expect(w.storedName("coordinator_join_requests", device)).toBe(stored);
	});

	it.each(REFUSED_IDS)("only denies a stored request whose ID has %s", async (_case, deviceId) => {
		const w = await coordinator(backend);
		const { body } = await joinByLink(w, newDevice("device"), "approval_required", "Laptop");
		w.db.prepare("UPDATE coordinator_join_requests SET device_id = ?").run(deviceId);
		const review = (verdict: string) =>
			w.post(`/v1/admin/join-requests/${verdict}`, { request_id: body.request_id }, ADMIN);
		expect(await review("approve")).toEqual({ status: 403, body: { error: "device_id_invalid" } });
		expect(w.db.prepare("SELECT COUNT(*) FROM enrolled_devices").pluck().get()).toBe(0);
		expect((await review("deny")).status).toBe(200);
	});
});

it.each(["auto_admit", "approval_required"])(
	"says that the name is the reason and keeps the link usable: %s",
	async (policy) => {
		const w = await coordinator("SQLite");
		const device = newDevice("device");
		const expiresAt = new Date(Date.now() + 1_000_000).toISOString();
		const { token } = await w.store.createInvite({ groupId: GROUP, policy, expiresAt });
		const join = (name: string) =>
			w.post("/v1/join", { token, ...keyFields(device), display_name: name });
		expect((await join(UNREADABLE)).body.detail).toBe(
			"The device's name has hidden or control characters, or more than 120 characters. Use another name, then try again. The invitation stays valid.",
		);
		expect((await join("Laptop")).status).toBe(200);
	},
);

describe("accepting an ordinary code", () => {
	async function accept(recipientDisplayName: string) {
		const w = await coordinator("SQLite");
		const invite = await coordinatorCreateInviteAction({
			groupId: GROUP,
			coordinatorUrl: COORDINATOR,
			policy: "auto_admit",
			ttlHours: 1,
			remoteUrl: COORDINATOR,
			adminSecret: "fixture-admin",
		});
		await coordinatorImportInviteAction({
			inviteValue: String(invite.encoded),
			dbPath: join(testDirectory(), "device.sqlite"),
			keysDir: join(testDirectory(), "device-keys"),
			configPath: join(testDirectory(), "config.json"),
			confirmCoordinatorJoin: true,
			recipientDisplayName,
		});
		return w.db.prepare("SELECT display_name FROM enrolled_devices").pluck().get();
	}

	it("sends the person's name", async () => {
		expect(await accept("Alex")).toBe("Alex");
	});

	it("sends the device's own name when the person's name would be refused", async () => {
		const name = await accept(UNREADABLE);
		expect(name).toBeTruthy();
		expect(name).not.toContain("\0");
	});
});

describe.each(["SQLite", "D1"] as const)("lists with a stored name on %s", (backend) => {
	it.each([
		["a null character", UNREADABLE],
		["bytes", Buffer.from("Laptop")],
	])("keeps a device whose name has %s", async (_case, name) => {
		const f = await spaceWithTwoMembers(backend);
		f.damage(f.other, name);

		const { body } = await f.get(`/v1/scopes/${SPACE}/members`);
		expect(body.items).toHaveLength(2);
		expect(body.items).toContainEqual(
			expect.objectContaining({
				enrollment: expect.objectContaining({
					device_id: f.other.deviceId,
					display_name: "Unnamed device",
				}),
			}),
		);
		const view = (await f.get("/v1/group-view")).body as {
			devices: { enrollment: { device_id: string; display_name: string } }[];
			items: { members: { device_id: string }[] }[];
		};
		const names = view.devices.map(({ enrollment }) => enrollment.display_name).sort();
		expect(names).toEqual(["Laptop", "Unnamed device"]);
		expect(view.items[0]?.members).toHaveLength(2);
		expect(f.storedName("enrolled_devices", f.other)).toEqual(name);
	});

	// The client checks the answer as 0.55 and 0.56 do.
	it.each(["other", "reader"] as const)("lets a device read its lists: %s", async (damaged) => {
		const f = await spaceWithTwoMembers(backend);
		f.damage(f[damaged], UNREADABLE);
		const { groups } = await refreshScopeMembershipCache(f.reader.db, {
			groupIds: [GROUP],
			remoteUrl: COORDINATOR,
			coordinatorId: COORDINATOR,
			keysDir: f.reader.keysDir,
		});
		expect(groups).toMatchObject([{ status: "refreshed", membershipCount: 2, error: null }]);
		for (const { deviceId } of [f.reader, f.other]) {
			const access = getCachedScopeAuthorization(f.reader.db, { deviceId, scopeId: SPACE });
			expect(access.authorized).toBe(true);
		}
		expect((await f.get("/v1/group-view")).status).toBe(200);
	});

	it("still shows a stored name that it can read as it is", async () => {
		const f = await spaceWithTwoMembers(backend);
		f.damage(f.other, "Lap\ntop");
		const { body } = await f.get(`/v1/scopes/${SPACE}/members`);
		expect(JSON.stringify(body)).toContain(JSON.stringify("Lap\ntop"));
	});
});

it("checks the name and the ID when this computer's own coordinator adds a device", async () => {
	const device = newDevice("device");
	const { publicKey, fingerprint } = device;
	const add = (displayName: string, deviceId = device.deviceId) =>
		coordinatorEnrollDeviceAction({
			deviceDb: null,
			dbPath: join(testDirectory(), "coordinator.sqlite"),
			groupId: GROUP,
			deviceId,
			publicKey,
			fingerprint,
			displayName,
		});
	await expect(add(UNREADABLE)).rejects.toThrow("display_name_invalid");
	await expect(add("Laptop", "dev\0ice")).rejects.toThrow("device_id_invalid");
});
