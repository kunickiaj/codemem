import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, MemoryStore, verifySignature } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "../../../core/src/coordinator-api.js";
import { setupStore } from "../../../core/src/coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "../../../core/src/coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "../../../core/src/coordinator-group-access-gate-test-harness.js";
import { initTestSchema } from "../../../core/src/test-utils.js";
import { createApp } from "../index.js";

const URL = "https://coordinator.invalid";
const SECRET = "fixture-admin";
const GROUP = "group-a";
const SPACE = "space-1";
const BASE = "/api/sync/space-access";
const ONE = `${BASE}/${GROUP}/${SPACE}`;

let directory: string;
let store: MemoryStore;

const configure = (value: Record<string, unknown> = {}) =>
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_coordinator_url: URL,
			sync_coordinator_groups: [GROUP],
			sync_coordinator_admin_secret: SECRET,
			...value,
		}),
	);

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "space-access-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	for (const name of ["URL", "GROUP", "GROUPS", "ADMIN_SECRET"])
		vi.stubEnv(`CODEMEM_SYNC_COORDINATOR_${name}`, undefined);
	configure();
	const dbPath = join(directory, "db.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	db.close();
	store = new MemoryStore(dbPath);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/**
 * A real coordinator with an adopted group of this device, which has no access, and `laptop`,
 * which has access to the Space and an entry for it. `phone` has neither.
 */
async function coordinator(state: "adopted" | "open" = "adopted") {
	const remote = setupStore("SQLite");
	vi.spyOn(remote.store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => remote.store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	const [deviceId, fingerprint] = ensureDeviceIdentity(store.db, {
		keysDir: join(directory, "keys"),
	});
	const publicKey = store.db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	const laptop = deviceKey("laptop");
	const phone = deviceKey("phone");
	await remote.store.createGroup(GROUP);
	await remote.store.enrollDevice(GROUP, {
		deviceId,
		publicKey,
		fingerprint,
		displayName: "Admin Mac",
	});
	await remote.store.enrollDevice(GROUP, { ...laptop, displayName: "Laptop" });
	await remote.store.enrollDevice(GROUP, { ...phone, displayName: "Phone" });
	await remote.store.createScope({
		scopeId: SPACE,
		label: "Team code",
		groupId: GROUP,
		coordinatorId: "coordinator",
	});
	await remote.store.grantScopeMembership({
		scopeId: SPACE,
		deviceId: laptop.deviceId,
		effectId: "grant",
	});
	const run = async (sql: string, ...values: string[]) => remote.db.prepare(sql).run(...values);
	if (state === "adopted") {
		await closeGroup(run, GROUP, "adopted");
		await run(
			"INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)",
			SPACE,
			GROUP,
		);
		await run(
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'device', ?, ?, NULL)",
			SPACE,
			laptop.deviceId,
			laptop.fingerprint,
		);
	}
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
	const access = () =>
		remote.db
			.prepare(
				"SELECT device_id FROM coordinator_scope_memberships WHERE status = 'active' ORDER BY device_id",
			)
			.pluck()
			.all();
	return { selfId: deviceId, laptop, phone, access };
}

type Answer = Record<string, unknown> & {
	devices?: unknown[];
	revision?: number;
	digest?: string;
	needsUpgradeConfirmation?: boolean;
};

async function call(path: string, body?: Record<string, unknown>) {
	const app = createApp({ storeFactory: () => store });
	const response = await app.request(path, {
		method: body ? "POST" : "GET",
		headers: { "Content-Type": "application/json" },
		body: body && JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Answer };
}

const errorOf = async (path: string, body?: Record<string, unknown>) => {
	const answer = await call(path, body);
	return [answer.status, answer.body.error];
};

async function review(deviceIds: string[]) {
	const { body: space } = await call(ONE);
	const edit = { revision: space.revision, deviceIds };
	const { body: preview } = await call(`${ONE}/preview`, edit);
	return { edit, preview };
}

describe("Space access in an adopted group", () => {
	it("lists the group's Spaces, this device being in none of them", async () => {
		await coordinator();
		expect((await call(BASE)).body).toEqual({
			spaces: [{ groupId: GROUP, spaceId: SPACE, name: "Team code" }],
		});
	});

	it("says which devices are chosen and have access, by name", async () => {
		const { laptop, phone, selfId } = await coordinator();
		const { body } = await call(ONE);
		expect(body).toMatchObject({ revision: 1, personAndTeamEntries: 0 });
		expect(body.devices).toEqual([
			expect.objectContaining({ deviceId: selfId, name: "Admin Mac", thisDevice: true }),
			expect.objectContaining({ deviceId: laptop.deviceId, selected: true, hasAccess: true }),
			expect.objectContaining({ deviceId: phone.deviceId, selected: false, hasAccess: false }),
		]);
		expect(JSON.stringify(body)).not.toContain(laptop.fingerprint);
	});

	it("previews who gains and loses access, then saves that", async () => {
		const { laptop, phone, access } = await coordinator();
		const { edit, preview } = await review([phone.deviceId]);
		expect(preview).toMatchObject({ gains: ["Phone"], loses: ["Laptop"] });
		expect(access()).toEqual([laptop.deviceId]);

		const saved = await call(`${ONE}/commit`, {
			...edit,
			digest: preview.digest,
			adminDevicesUpgraded: preview.needsUpgradeConfirmation,
		});

		expect(saved).toEqual({ status: 200, body: { revision: 2 } });
		expect(access()).toEqual([phone.deviceId]);
	});

	it("saves nothing when the Space changed after the preview", async () => {
		const { laptop, phone, access } = await coordinator();
		const { edit, preview } = await review([laptop.deviceId, phone.deviceId]);
		const body = { ...edit, digest: preview.digest, adminDevicesUpgraded: true };
		await call(`${ONE}/commit`, body);

		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_changed"]);
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_changed"]);
		expect(access()).toHaveLength(2);
	});

	it("saves nothing for a digest that wasn't previewed", async () => {
		const { laptop, access } = await coordinator();
		const body = { revision: 1, deviceIds: [], digest: "0".repeat(64), adminDevicesUpgraded: true };
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_changed"]);
		expect(access()).toEqual([laptop.deviceId]);
	});

	it.each([
		["no revision", { deviceIds: [] }],
		["a device list that isn't one", { revision: 1, deviceIds: "all" }],
		["a device ID that isn't text", { revision: 1, deviceIds: [1] }],
	])("refuses a change with %s", async (_name, body) => {
		await coordinator();
		expect(await errorOf(`${ONE}/preview`, body)).toEqual([400, "space_access_invalid_input"]);
	});

	it("refuses a device that isn't in the group, and a Space of another group", async () => {
		await coordinator();
		const unknown = { revision: 1, deviceIds: ["nobody"] };
		expect(await errorOf(`${ONE}/preview`, unknown)).toEqual([409, "space_access_device_unknown"]);
		expect(await errorOf(`${BASE}/group-b/${SPACE}`)).toEqual([
			404,
			"space_access_space_not_found",
		]);
	});

	it("does nothing for a group that isn't adopted", async () => {
		const { laptop, access } = await coordinator("open");
		expect((await call(BASE)).body).toEqual({ spaces: [] });
		const body = { revision: 0, deviceIds: [], digest: "d" };
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_group_not_adopted"]);
		expect(access()).toEqual([laptop.deviceId]);
	});

	it("sends nothing from a device without the admin secret", async () => {
		await coordinator();
		configure({ sync_coordinator_admin_secret: "" });
		const sent = vi.fn();
		vi.stubGlobal("fetch", sent);
		expect((await call(BASE)).body).toEqual({ spaces: [] });
		expect(await errorOf(ONE)).toEqual([403, "space_access_needs_admin_device"]);
		expect(sent).not.toHaveBeenCalled();
	});

	it("says when the coordinator can't be reached", async () => {
		await coordinator();
		vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
		expect(await errorOf(ONE)).toEqual([503, "space_access_unavailable"]);
	});
});
