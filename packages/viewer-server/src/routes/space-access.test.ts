import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, MemoryStore, verifySignature } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	addTeam,
	giveOwner,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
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
	const rekey = async (target: string) => {
		const next = deviceKey(`${target}-new`);
		await remote.store.enrollDevice(GROUP, { ...next, deviceId: target });
	};
	/** Files a Project into the Space, as another admin's change would. */
	const file = (name: string, revision = 1) =>
		run(
			`INSERT OR REPLACE INTO coordinator_project_spaces
			 VALUES ('${GROUP}', ?, '${SPACE}', '[]', ${revision}, 'then')`,
			name,
		);
	return { selfId: deviceId, laptop, phone, access, rekey, file, remote, app };
}

type Answer = Record<string, unknown> & {
	devices?: unknown[];
	revision?: number;
	gains?: unknown[];
	staysRemoved?: unknown[];
	returning?: unknown[];
	needsReview?: unknown[];
	inventory?: string;
	digest?: string;
	projects?: string[] | null;
	projectsDigest?: string;
	detail?: string;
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
	const edit = { revision: space.revision, inventory: space.inventory, deviceIds };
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
		expect(body).toMatchObject({ revision: 1, teams: [], people: [] });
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
		expect(preview).toMatchObject({ gains: [{ name: "Phone" }], loses: [{ name: "Laptop" }] });
		expect(access()).toEqual([laptop.deviceId]);

		const saved = await call(`${ONE}/commit`, {
			...edit,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: preview.needsUpgradeConfirmation,
		});

		expect(saved).toEqual({ status: 200, body: { revision: 2 } });
		expect(access()).toEqual([phone.deviceId]);
	});

	it("leaves out the warnings that the dialog's headings say", async () => {
		const { phone } = await coordinator();
		const { preview } = await review([phone.deviceId]);
		expect(preview).toMatchObject({ loses: [{ name: "Laptop" }], warnings: [] });
	});

	it("gives no access to a device that this device refuses", async () => {
		const { phone, laptop, access } = await coordinator();
		const { edit, preview } = await review([laptop.deviceId, phone.deviceId]);
		store.db
			.prepare(
				`INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
				 device_id, generation, reason_code, created_at, updated_at)
				 VALUES ('project', ?, ?, 1, 'removed', 'then', 'then')`,
			)
			.run(SPACE, phone.deviceId);

		const refused = await call(`${ONE}/preview`, edit);
		expect(refused.body).toMatchObject({ refusedHere: [{ name: "Phone" }] });
		const body = {
			...edit,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: true,
		};
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_device_refused_here"]);
		expect(access()).toEqual([laptop.deviceId]);
	});

	it("saves nothing when the Space changed after the preview", async () => {
		const { laptop, phone, access } = await coordinator();
		const { edit, preview } = await review([laptop.deviceId, phone.deviceId]);
		const body = {
			...edit,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: true,
		};
		await call(`${ONE}/commit`, body);

		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_changed"]);
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_changed"]);
		expect(access()).toHaveLength(2);
	});

	it("saves nothing for a digest that wasn't previewed", async () => {
		const { laptop, access } = await coordinator();
		const { body: space } = await call(ONE);
		const body = {
			revision: 1,
			inventory: space.inventory,
			deviceIds: [],
			digest: "0".repeat(64),
			projectsDigest: "0".repeat(64),
			adminDevicesUpgraded: true,
		};
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([409, "space_access_changed"]);
		expect(access()).toEqual([laptop.deviceId]);
	});
});

describe("what the person saw of a change to Space access", () => {
	it("saves nothing for a key that replaced the one the person chose", async () => {
		const { phone, rekey, access, laptop } = await coordinator();
		const { body: space } = await call(ONE);
		await rekey(phone.deviceId);
		const edit = { revision: 1, inventory: space.inventory, deviceIds: [phone.deviceId] };
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_changed"]);
		expect(access()).toEqual([laptop.deviceId]);
	});

	it("leaves a device unchosen when its key changed since it got access", async () => {
		const { laptop, remote } = await coordinator();
		// The entry was written for a key that the device has since replaced.
		remote.db
			.prepare("UPDATE coordinator_space_audience_entries SET key_fingerprint = ?")
			.run("a".repeat(64));
		const { body } = await call(ONE);
		expect(body.devices).toContainEqual(
			expect.objectContaining({ deviceId: laptop.deviceId, selected: false, keyChanged: true }),
		);
	});
});

const isSave = (url: string, init?: RequestInit) =>
	init?.method === "POST" && /\/audience(\/reviewed-projects)?$/.test(url);

/** Answers as the coordinator, with `invitations` added to the preview. */
function previewsWith(app: Parameters<typeof intercept>[0], invitations: Record<string, unknown>) {
	intercept(app, async (url, init) => {
		if (!url.endsWith("/audience/preview")) return null;
		const real = await app.request(url, init);
		return Response.json({ ...((await real.json()) as object), invitations });
	});
}

describe("the email invitations that saving Space access cancels", () => {
	it("passes on what the coordinator answers, before and after the save", async () => {
		const { phone, app } = await coordinator();
		const addresses = ["a@example.test", "b@example.test"];
		const answered = { checked: true, cancelled: 2, may_be_others: true, addresses };
		const passedOn = { checked: true, cancelled: 2, mayBeOthers: true, addresses };
		previewsWith(app, answered);
		const { edit, preview } = await review([phone.deviceId]);
		expect(preview).toMatchObject({ invitations: passedOn });
		intercept(app, async (url, init) => {
			if (!isSave(url, init)) return null;
			const real = await app.request(url, init);
			return Response.json({ ...((await real.json()) as object), invitations: answered });
		});
		const { body } = await call(`${ONE}/commit`, confirmed({ edit, preview }));
		expect(body).toMatchObject({ revision: 2, invitations: passedOn });
	});

	it("says that the save's answer was lost, and sends the save once", async () => {
		const { phone, app } = await coordinator();
		const { edit, preview } = await review([phone.deviceId]);
		let saves = 0;
		intercept(app, async (url, init) => {
			if (!isSave(url, init)) return null;
			saves++;
			await app.request(url, init);
			throw new Error("socket closed");
		});

		const { body } = await call(`${ONE}/commit`, confirmed({ edit, preview }));

		expect(body).toEqual({ revision: 2, withoutAnswer: true });
		expect(saves).toBe(1);
	});

	it("says what to do when the save is refused because they can't be checked", async () => {
		const { phone, app } = await coordinator();
		previewsWith(app, { checked: false, may_be_others: true });
		const { edit, preview } = await review([phone.deviceId]);
		expect(preview).toMatchObject({ invitations: { checked: false, mayBeOthers: true } });
		intercept(app, async (url, init) =>
			isSave(url, init)
				? Response.json({ error: "audience_invitations_unchecked" }, { status: 409 })
				: null,
		);
		const answer = await call(`${ONE}/commit`, confirmed({ edit, preview }));
		expect(answer.status).toBe(409);
		expect(answer.body).toMatchObject({
			error: "space_access_invitations_unchecked",
			detail: expect.stringContaining("Nothing was saved."),
		});
	});
});

describe("how Space access shows devices and their keys", () => {
	it("shows enough of two IDs that start alike", async () => {
		const { remote } = await coordinator();
		for (const suffix of ["one", "two"])
			await remote.store.enrollDevice(GROUP, {
				...deviceKey(`same-start-${suffix}`),
				deviceId: `shared-prefix-${suffix}`,
				displayName: "Laptop",
			});
		const { body } = await call(ONE);
		const shown = (body.devices as Array<{ deviceId: string; shortId: string }>).filter((device) =>
			device.deviceId.startsWith("shared-prefix-"),
		);
		expect(shown.map((device) => device.shortId).sort()).toEqual([
			"shared-prefix-o",
			"shared-prefix-t",
		]);
	});

	it("drops the old entry of a changed key only when the person says so", async () => {
		const { laptop, phone, remote } = await coordinator();
		const stale = "a".repeat(64);
		const entries = () =>
			remote.db
				.prepare("SELECT key_fingerprint FROM coordinator_space_audience_entries")
				.pluck()
				.all();
		remote.db
			.prepare("UPDATE coordinator_space_audience_entries SET key_fingerprint = ?")
			.run(stale);
		const { body: space } = await call(ONE);
		const edit = {
			revision: space.revision,
			inventory: space.inventory,
			deviceIds: [phone.deviceId],
		};

		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_key_choice_needed"]);
		expect(entries()).toEqual([stale]);

		const chosen = { ...edit, removeOldEntries: [laptop.deviceId] };
		const { body: preview } = await call(`${ONE}/preview`, chosen);
		const body = {
			...chosen,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: true,
		};
		expect((await call(`${ONE}/commit`, body)).status).toBe(200);
		expect(entries()).toEqual([phone.fingerprint]);
	});

	it("tells apart two devices with one name", async () => {
		const { phone, remote } = await coordinator();
		remote.db
			.prepare("UPDATE enrolled_devices SET display_name = 'Laptop' WHERE device_id = ?")
			.run(phone.deviceId);
		const { preview } = await review([phone.deviceId]);
		const [gained] = preview.gains as Array<{ name: string; shortId: string }>;
		expect(gained).toEqual({ name: "Laptop", shortId: expect.any(String) });
		expect(phone.deviceId.startsWith(gained?.shortId ?? "none")).toBe(true);
	});
});

describe("what Space access refuses and can't confirm", () => {
	it("doesn't say that nothing was saved when the answer to a save is an error", async () => {
		const { phone, app } = await coordinator();
		const { edit, preview } = await review([phone.deviceId]);
		vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
			init?.method === "POST" && url.endsWith("/audience/reviewed-projects")
				? Promise.resolve(Response.json({ error: "audience_unavailable" }, { status: 503 }))
				: app.request(url, init),
		);
		const body = {
			...edit,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: true,
		};
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([502, "space_access_unconfirmed"]);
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
		const { body: space } = await call(ONE);
		const unknown = { revision: 1, inventory: space.inventory, deviceIds: ["nobody"] };
		expect(await errorOf(`${ONE}/preview`, unknown)).toEqual([409, "space_access_device_unknown"]);
		expect(await errorOf(`${BASE}/group-b/${SPACE}`)).toEqual([
			404,
			"space_access_space_not_found",
		]);
	});

	it("does nothing for a group that isn't adopted", async () => {
		const { laptop, access } = await coordinator("open");
		expect((await call(BASE)).body).toEqual({ spaces: [] });
		const body = { revision: 0, inventory: "i", deviceIds: [], digest: "d" };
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

const confirmed = ({ edit, preview }: Awaited<ReturnType<typeof review>>) => ({
	...edit,
	digest: preview.digest,
	projectsDigest: preview.projectsDigest,
	adminDevicesUpgraded: true,
});

/** Sends each request for a coordinator's audience route to `answer` first. */
function intercept(
	app: { request: (url: string, init?: RequestInit) => Response | Promise<Response> },
	answer: (url: string, init?: RequestInit) => Promise<Response | null>,
) {
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		return (await answer(url, init)) ?? app.request(url, init);
	});
}

/** Names for a Team and people on this device. */
function nameHere() {
	const now = "2026-01-01T00:00:00.000Z";
	store.db
		.prepare(
			`INSERT INTO policy_teams(team_id, display_name, status, idempotency_key, provenance,
			  revision, migration_state, created_at, updated_at)
			 VALUES ('team-a', 'Core', 'active', 'key', 'test', 'r1', 'user_managed', ?, ?)`,
		)
		.run(now, now);
	store.db
		.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('laptop-person', 'Ada', 0, 'active', ?, ?)`,
		)
		.run(now, now);
}

/** The Space shared with Teams and people as named, starting from what is chosen now. */
async function share(chosen: {
	teamIds?: string[];
	identityIds?: string[];
	removeOldEntries?: string[];
	keepDirect?: string[];
}) {
	const { body: space } = await call(ONE);
	const devices = space.devices as { deviceId: string; selected: boolean }[];
	const edit = {
		revision: space.revision,
		inventory: space.inventory,
		deviceIds: devices.filter(({ selected }) => selected).map(({ deviceId }) => deviceId),
		...chosen,
	};
	const { status, body: preview } = await call(`${ONE}/preview`, edit);
	return { status, edit, preview };
}

const team = { groupId: GROUP, teamId: "team-a" };

async function withTeam(deviceMode: "person_all_devices" | "reviewed_allowlist") {
	const real = await coordinator();
	const { laptop, phone, selfId, remote } = real;
	const device = { deviceId: selfId, dbPath: store.dbPath, keysDir: join(directory, "keys") };
	const adopted = { db: remote.db, target: { remoteUrl: URL, adminSecret: SECRET, device } };
	addTeam(adopted, { ...team, deviceId: laptop.deviceId, scopeIds: [] });
	await storeRoster(adopted, team, {
		deviceMode,
		people: ["laptop-person"],
		choices: { [laptop.deviceId]: "included" },
	});
	nameHere();
	const saveNow = async (reviewed: Awaited<ReturnType<typeof share>>) =>
		(await call(`${ONE}/commit`, confirmed(reviewed))).status;
	return { ...real, adopted, laptop, phone, saveNow };
}

describe("sharing a Space with a Team or a person", () => {
	it("offers the connected Team and the person, and replaces the device's own entry", async () => {
		const { laptop, access, saveNow } = await withTeam("reviewed_allowlist");
		expect((await call(ONE)).body).toMatchObject({
			teams: [{ teamId: "team-a", name: "Core", selected: false }],
			people: [{ identityId: "laptop-person", name: "Ada", selected: false }],
		});

		const shared = await share({ teamIds: ["team-a"], identityIds: [] });
		expect(shared.preview).toMatchObject({
			gains: [],
			loses: [],
			coveredNow: [{ name: "Laptop" }],
			addedTeams: [{ name: "Core", people: [{ name: "Ada" }], takesReviewedOnly: true }],
		});
		expect(await saveNow(shared)).toBe(200);
		expect(access()).toEqual([laptop.deviceId]);
		const { body } = await call(ONE);
		expect(body.teams).toMatchObject([{ selected: true }]);
		expect(body.devices).toContainEqual(
			expect.objectContaining({ deviceId: laptop.deviceId, selected: false, hasAccess: true }),
		);

		const ended = await share({ teamIds: [], identityIds: [] });
		expect(ended.preview).toMatchObject({ loses: [{ name: "Laptop" }] });
		expect(await saveNow(ended)).toBe(200);
		expect(access()).toEqual([]);
	});

	it("tells two people of the same name apart", async () => {
		const { remote, laptop, phone } = await coordinator();
		const ids = [`identity-invited-${"5e".repeat(16)}`, `identity-invited-${"7a".repeat(16)}`];
		giveOwner(remote, laptop.deviceId, ids[0] as string);
		giveOwner(remote, phone.deviceId, ids[1] as string);
		const add = store.db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES (?, 'Ada', 0, 'active', 'then', 'then')`,
		);
		for (const id of ids) add.run(id);

		expect((await call(ONE)).body.people).toMatchObject([
			{ name: "Ada", shortId: "5e5e5e5e" },
			{ name: "Ada", shortId: "7a7a7a7a" },
		]);
	});

	it("gives a waiting device access when nothing else changes, and keeps own entries", async () => {
		const { adopted, laptop, phone, selfId, access, saveNow } =
			await withTeam("person_all_devices");
		const { body: space } = await call(ONE);
		const both = {
			revision: space.revision,
			inventory: space.inventory,
			deviceIds: [laptop.deviceId, selfId],
			identityIds: ["laptop-person"],
		};
		const { body: preview } = await call(`${ONE}/preview`, both);
		await call(`${ONE}/commit`, confirmed({ edit: both, preview }));
		giveOwner(adopted, phone.deviceId, "laptop-person");
		// Its entry was written without an ownership record, and stays that way.
		giveOwner(adopted, selfId, "self-person");
		const stored = () =>
			adopted.db.prepare("SELECT * FROM coordinator_space_audience_entries").all();
		const before = stored();

		const again = await share({});

		expect(again.preview).toMatchObject({ gains: [{ name: "Phone" }], loses: [], coveredNow: [] });
		expect(await saveNow(again)).toBe(200);
		expect(access()).toEqual([laptop.deviceId, phone.deviceId, selfId].sort());
		expect(stored()).toEqual(before);
		expect(await share({})).toMatchObject({
			status: 409,
			preview: { error: "space_access_nothing_to_change" },
		});
	});

	it("saves nothing when the Team's device rule changed after the review", async () => {
		const { adopted, laptop, saveNow } = await withTeam("reviewed_allowlist");
		const shared = await share({ teamIds: ["team-a"] });
		await storeRoster(adopted, team, {
			deviceMode: "person_all_devices",
			people: ["laptop-person"],
			choices: { [laptop.deviceId]: "included" },
		});
		expect(await saveNow(shared)).toBe(409);
		expect((await call(ONE)).body.teams).toMatchObject([{ selected: false }]);
	});

	it("takes out a device by name that the new Team hasn't reviewed", async () => {
		const { laptop, access, adopted, saveNow } = await withTeam("reviewed_allowlist");
		const identityIds = ["laptop-person"];
		expect(await saveNow(await share({ identityIds }))).toBe(200);
		await storeRoster(adopted, team, { deviceMode: "reviewed_allowlist", people: identityIds });

		const both = { teamIds: ["team-a"], identityIds };
		const { deviceId } = laptop;
		expect((await share(both)).preview.needsReview).toMatchObject([{ deviceId, name: "Laptop" }]);
		expect(access()).toEqual([deviceId]);
		const without = await share({ ...both, removeOldEntries: [deviceId] });
		expect(without.preview).toMatchObject({ needsReview: [], loses: [{ name: "Laptop" }] });
		expect(await saveNow(without)).toBe(200);
		expect(access()).toEqual([]);
	});

	it("names the device whose owner has to sign in first", async () => {
		const { phone, remote } = await withTeam("person_all_devices");
		remote.db
			.prepare("UPDATE enrolled_devices SET identity_id = 'laptop-person' WHERE device_id = ?")
			.run(phone.deviceId);
		const { status, preview } = await share({ teamIds: ["team-a"] });
		expect(status).toBe(409);
		expect(preview.detail).toContain(`Phone (${phone.deviceId.slice(0, 8)}) is enrolled`);
	});
});

describe("choosing which devices keep direct access", () => {
	it("keeps the direct access that the person chooses, in the same save", async () => {
		const { adopted, laptop, phone, access, saveNow } = await withTeam("person_all_devices");
		giveOwner(adopted, phone.deviceId, "laptop-person");
		const { deviceId } = laptop;

		const shared = await share({ teamIds: ["team-a"], keepDirect: [deviceId] });

		expect(shared.preview).toMatchObject({
			gains: [{ name: "Phone" }],
			coveredNow: [],
			keptDirect: [{ deviceId, name: "Laptop" }],
			stillOnTheirOwn: [],
		});
		expect(await saveNow(shared)).toBe(200);
		expect(access()).toEqual([deviceId, phone.deviceId].sort());
		const { body } = await call(ONE);
		expect(body.teams).toMatchObject([{ selected: true }]);
		expect(body.devices).toContainEqual(expect.objectContaining({ deviceId, selected: true }));
		expect(body.devices).toContainEqual(
			expect.objectContaining({ deviceId: phone.deviceId, selected: false }),
		);
	});

	it("saves nothing when the save keeps other direct access than the review showed", async () => {
		const { laptop, saveNow } = await withTeam("person_all_devices");
		const { deviceId } = laptop;
		const replaced = await share({ teamIds: ["team-a"] });
		const kept = await share({ teamIds: ["team-a"], keepDirect: [deviceId] });
		expect(replaced.preview.coveredNow).toMatchObject([{ deviceId, name: "Laptop" }]);

		expect(await saveNow({ ...replaced, edit: kept.edit })).toBe(409);
		expect(await saveNow({ ...kept, edit: replaced.edit })).toBe(409);
		expect((await call(ONE)).body.teams).toMatchObject([{ selected: false }]);
	});

	it.each([
		["isn't a list", () => "laptop"],
		["names a device that the same change takes out", (deviceId: string) => [deviceId]],
	])("refuses a choice of direct access that %s", async (_what, keepDirect) => {
		const { laptop } = await withTeam("person_all_devices");
		const choice = keepDirect(laptop.deviceId) as string[];
		const { body: space } = await call(ONE);
		const { revision, inventory } = space;
		const edit = { revision, inventory, deviceIds: [], teamIds: ["team-a"], keepDirect: choice };
		expect(await call(`${ONE}/preview`, edit)).toMatchObject({
			status: 400,
			body: { error: "space_access_invalid_input" },
		});
	});

	it("only gives waiting devices access when a choice of direct access is all there is", async () => {
		const { adopted, laptop, phone, saveNow } = await withTeam("person_all_devices");
		expect(await saveNow(await share({ identityIds: ["laptop-person"] }))).toBe(200);
		giveOwner(adopted, phone.deviceId, "laptop-person");
		const { preview } = await share({ keepDirect: [laptop.deviceId] });
		expect(preview).toMatchObject({ gains: [{ name: "Phone" }], loses: [], stillOnTheirOwn: [] });
	});
});

describe("an older coordinator", () => {
	it("doesn't add a Team on a coordinator that can't check it in the save", async () => {
		const { app, laptop, access } = await withTeam("person_all_devices");
		const reviewed = confirmed(await share({ teamIds: ["team-a"] }));
		let saves = 0;
		intercept(app, async (url, init) => {
			if (init?.method === "POST" && !url.endsWith("/preview")) saves += 1;
			if (!url.endsWith("/audience/preview")) return null;
			const { teams: _, ...body } = (await (await app.request(url, init)).json()) as Record<
				string,
				unknown
			>;
			return Response.json(body);
		});
		const refusal = {
			error: "space_access_team_needs_newer_coordinator",
			detail: expect.stringContaining("No access changes were saved. Update the coordinator"),
		};
		const { status, preview } = await share({ teamIds: ["team-a"] });
		expect(status).toBe(409);
		expect(preview).toMatchObject(refusal);
		expect(await call(`${ONE}/commit`, reviewed)).toMatchObject({ status: 409, body: refusal });
		expect(saves).toBe(0);
		expect(access()).toEqual([laptop.deviceId]);
		expect((await share({ identityIds: ["laptop-person"] })).status).toBe(200);
	});
});

describe("a device that its Team hasn't reviewed", () => {
	it("stops a save about another device, and can be taken out by the person", async () => {
		const { laptop, phone, selfId, remote, access } = await coordinator();
		const device = { deviceId: selfId, dbPath: store.dbPath, keysDir: join(directory, "keys") };
		const adopted = { db: remote.db, target: { remoteUrl: URL, adminSecret: SECRET, device } };
		addTeam(adopted, { ...team, deviceId: phone.deviceId, scopeIds: [] });
		await storeRoster(adopted, team, {
			deviceMode: "reviewed_allowlist",
			people: ["phone-person"],
			choices: { [phone.deviceId]: "included" },
		});
		remote.db.exec(
			`INSERT INTO coordinator_space_audience_entries VALUES ('${SPACE}', 'team', 'team-a', NULL, NULL)`,
		);
		giveOwner(adopted, laptop.deviceId, "phone-person");

		const other = await review([laptop.deviceId, phone.deviceId]);
		expect(other.preview.needsReview).toMatchObject([
			{ name: "Laptop", team: { shortId: "team-a" } },
		]);
		const refused = await call(`${ONE}/commit`, confirmed(other));
		expect([refused.status, refused.body.error]).toEqual([409, "space_access_device_needs_review"]);
		expect(access()).toEqual([laptop.deviceId]);

		const without = await review([phone.deviceId]);
		expect(without.preview.needsReview).toEqual([]);
		expect((await call(`${ONE}/commit`, confirmed(without))).status).toBe(200);
		expect(access()).toEqual([phone.deviceId]);
	});
});

describe("including a device in its Team during a change to a Space", () => {
	const TEAM = "/api/sync/team-access/team-a";
	const choices = (deviceId: string) => ({ choices: [{ deviceId, decision: "included" }] });

	/** The review of a new Team that hasn't reviewed the phone, which has direct access. */
	async function reviewedSpace() {
		const real = await withTeam("reviewed_allowlist");
		giveOwner(real.adopted, real.phone.deviceId, "laptop-person");
		const both = [real.laptop.deviceId, real.phone.deviceId];
		expect((await call(`${ONE}/commit`, confirmed(await review(both)))).status).toBe(200);
		return { ...real, both, space: await share({ teamIds: ["team-a"] }) };
	}

	it("lets the same change be reviewed and saved after the Team is saved", async () => {
		const { phone, both, space, access, saveNow } = await reviewedSpace();
		expect(space.preview.needsReview).toMatchObject([
			{ deviceId: phone.deviceId, team: { teamId: "team-a", name: "Core" } },
		]);
		expect(await saveNow(space)).toBe(409);

		const change = choices(phone.deviceId);
		const { digest } = (await call(`${TEAM}/preview`, change)).body;
		expect((await call(`${TEAM}/commit`, { ...change, digest })).status).toBe(200);

		const { status, body: preview } = await call(`${ONE}/preview`, space.edit);
		expect([status, preview.needsReview]).toEqual([200, []]);
		expect(await saveNow({ ...space, preview })).toBe(200);
		expect(access()).toEqual(both.sort());
	});

	it("refuses the change when somebody else saved the Space meanwhile", async () => {
		const { laptop, phone, space, access } = await reviewedSpace();
		const change = choices(phone.deviceId);
		const { digest } = (await call(`${TEAM}/preview`, change)).body;
		expect((await call(`${TEAM}/commit`, { ...change, digest })).status).toBe(200);
		const other = await review([laptop.deviceId]);
		expect((await call(`${ONE}/commit`, confirmed(other))).status).toBe(200);

		expect(await errorOf(`${ONE}/preview`, space.edit)).toEqual([409, "space_access_changed"]);
		expect(access()).toEqual([laptop.deviceId]);
	});
});

describe("the Projects filed in a Space", () => {
	it("are in the preview, by name, and the save takes them as reviewed", async () => {
		const { phone, file, access } = await coordinator();
		await file("orchard");
		await file("garden");
		const reviewed = await review([phone.deviceId]);

		expect(reviewed.preview.projects).toEqual(["garden", "orchard"]);
		expect((await call(`${ONE}/commit`, confirmed(reviewed))).status).toBe(200);
		expect(access()).toEqual([phone.deviceId]);
	});

	it("are an empty list when none are filed", async () => {
		const { phone } = await coordinator();
		expect((await review([phone.deviceId])).preview.projects).toEqual([]);
	});

	it.each([
		["a Project was filed", "orchard", 1],
		["a filed Project's record changed", "garden", 2],
	])("stop the save when %s after the preview", async (_name, project, revision) => {
		const { laptop, phone, file, access } = await coordinator();
		await file("garden");
		const reviewed = await review([phone.deviceId]);
		await file(project, revision);

		const answer = await call(`${ONE}/commit`, confirmed(reviewed));
		expect([answer.status, answer.body.error]).toEqual([409, "space_access_projects_changed"]);
		expect(answer.body.detail).toContain("Review");
		expect(access()).toEqual([laptop.deviceId]);
	});

	it("stop a save that doesn't say which list was reviewed", async () => {
		const { laptop, phone, access } = await coordinator();
		const { projectsDigest: _, ...body } = confirmed(await review([phone.deviceId]));
		expect(await errorOf(`${ONE}/commit`, body)).toEqual([400, "space_access_invalid_input"]);
		expect(access()).toEqual([laptop.deviceId]);
	});
});

describe("Projects in a save that the coordinator refuses or can't check", () => {
	it.each([
		["audience_projects_changed", "space_access_projects_changed", "Review it again."],
		["codemem_update_required", "space_access_update_required", "Update codemem"],
	])("says what to do when the coordinator answers %s to the save", async (code, error, words) => {
		const { phone, app } = await coordinator();
		const reviewed = await review([phone.deviceId]);
		intercept(app, async (url) =>
			url.endsWith("/reviewed-projects") ? Response.json({ error: code }, { status: 409 }) : null,
		);
		const answer = await call(`${ONE}/commit`, confirmed(reviewed));
		expect([answer.status, answer.body.error]).toEqual([409, error]);
		expect(answer.body.detail).toContain(words);
	});

	it("are null from an older coordinator, which gets the earlier save", async () => {
		const { phone, app } = await coordinator();
		let planned: Record<string, unknown> = {};
		const saves: string[] = [];
		intercept(app, async (url, init) => {
			if (init?.method !== "POST") return null;
			if (url.endsWith("/audience")) {
				saves.push(url);
				const nonce = new Headers(init.headers).get("X-Opencode-Nonce");
				const revision = Number(planned.revision) + 1;
				return Response.json({ ...planned, revision, commit_id: "older", request_nonce: nonce });
			}
			if (!url.endsWith("/preview")) return null;
			const answered = await app.request(url, init);
			const { projects: _, ...body } = (await answered.json()) as Record<string, unknown>;
			planned = body;
			return Response.json(body);
		});

		const reviewed = await review([phone.deviceId]);
		expect(reviewed.preview.projects).toBeNull();
		expect((await call(`${ONE}/commit`, confirmed(reviewed))).status).toBe(200);
		expect(saves).toHaveLength(1);
	});
});

type Remote = Awaited<ReturnType<typeof coordinator>>["remote"];

const pinOf = (remote: Remote, deviceId: string) =>
	remote.db
		.prepare(
			"SELECT ownership_binding_id FROM coordinator_space_audience_entries WHERE subject_id = ?",
		)
		.pluck()
		.all(deviceId);

/** As when the laptop's entry was written under an ownership record that it no longer has. */
async function staleOwnership() {
	const group = await coordinator();
	group.remote.db
		.prepare("UPDATE coordinator_space_audience_entries SET ownership_binding_id = 'earlier'")
		.run();
	const { body: space } = await call(ONE);
	const edit = {
		revision: space.revision,
		inventory: space.inventory,
		deviceIds: [group.phone.deviceId],
	};
	return { ...group, space, edit };
}

async function save(edit: Record<string, unknown>) {
	const { body: preview } = await call(`${ONE}/preview`, edit);
	return call(`${ONE}/commit`, confirmed({ edit: edit as never, preview }));
}

/** Answers the first `reads` reads of the Space with `deviceId` under another ownership record. */
function boundInReads(
	app: Awaited<ReturnType<typeof coordinator>>["app"],
	deviceId: string,
	reads: number,
) {
	let seen = 0;
	intercept(app, async (url, init) => {
		if ((init?.method ?? "GET") !== "GET" || !url.endsWith("/audience") || seen++ >= reads)
			return null;
		const answered = await app.request(url, init);
		const body = (await answered.json()) as { devices: Array<Record<string, unknown>> };
		const devices = body.devices.map((row) =>
			row.device_id === deviceId ? { ...row, ownership_binding_id: "seen" } : row,
		);
		return Response.json({ ...body, devices });
	});
}

describe("an entry whose device has another ownership record now", () => {
	it("is shown, and isn't chosen for the person", async () => {
		const { laptop, space } = await staleOwnership();
		expect(space.devices).toContainEqual(
			expect.objectContaining({
				deviceId: laptop.deviceId,
				selected: false,
				keyChanged: false,
				ownershipChanged: true,
			}),
		);
	});

	it("isn't replaced or removed by a change to another device", async () => {
		const { laptop, remote, edit } = await staleOwnership();
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_key_choice_needed"]);
		expect(pinOf(remote, laptop.deviceId)).toEqual(["earlier"]);
	});

	it("is replaced when the person selects the device", async () => {
		const { laptop, phone, remote, edit } = await staleOwnership();
		const both = { ...edit, deviceIds: [laptop.deviceId, phone.deviceId] };
		expect((await save(both)).status).toBe(200);
		expect(pinOf(remote, laptop.deviceId)).toEqual([null]);
	});

	it("is removed when the person says so", async () => {
		const { laptop, remote, edit } = await staleOwnership();
		expect((await save({ ...edit, removeOldEntries: [laptop.deviceId] })).status).toBe(200);
		expect(pinOf(remote, laptop.deviceId)).toEqual([]);
	});
});

describe("ownership records and the entries a change writes", () => {
	it("leaves an entry without one as stored when the device has one now", async () => {
		const { laptop, phone, remote, app } = await coordinator();
		boundInReads(app, laptop.deviceId, Number.POSITIVE_INFINITY);
		const { edit } = await review([laptop.deviceId, phone.deviceId]);

		expect((await save(edit)).status).toBe(200);
		expect(pinOf(remote, laptop.deviceId)).toEqual([null]);
	});

	it("writes none that replaced the one the person saw", async () => {
		const { phone, app } = await coordinator();
		// The page's read and the route's first one see it; the shared check's read doesn't.
		boundInReads(app, phone.deviceId, 2);
		const { body: space } = await call(ONE);
		const edit = { revision: 1, inventory: space.inventory, deviceIds: [phone.deviceId] };

		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_changed"]);
	});
});

describe("devices that lost the Space", () => {
	const save = async ({ edit, preview }: Awaited<ReturnType<typeof review>>) =>
		call(`${ONE}/commit`, {
			...edit,
			digest: preview.digest,
			projectsDigest: preview.projectsDigest,
			adminDevicesUpgraded: true,
		});
	/** Ends the laptop's access and keeps its entry, as a removal from the group does. */
	async function endedLaptop() {
		const opened = await coordinator();
		await opened.remote.store.revokeScopeMembership({
			scopeId: SPACE,
			deviceId: opened.laptop.deviceId,
			effectId: "ended",
			actorType: "admin",
		});
		return opened;
	}

	it("get it again when they are chosen again, and the review shows how they lost it", async () => {
		const { laptop, phone, access } = await coordinator();
		await save(await review([phone.deviceId]));
		expect(access()).toEqual([phone.deviceId]);
		expect((await call(ONE)).body.devices).toContainEqual(
			expect.objectContaining({ name: "Laptop", hasAccess: false, lostAccess: true }),
		);

		const again = await review([phone.deviceId, laptop.deviceId]);
		expect(again.preview).toMatchObject({
			gains: [],
			staysRemoved: [],
			returning: [
				{
					name: "Laptop",
					reasons: [{ text: "an admin changed who has access", team: null }],
					removal: null,
					teamRemovals: [],
					keyFingerprint: laptop.fingerprint,
					earlierKeyFingerprint: null,
				},
			],
		});
		expect((await save(again)).status).toBe(200);
		expect(access().sort()).toEqual([laptop.deviceId, phone.deviceId].sort());
	});

	it("stay out while they are listed, unless the change gives them access again", async () => {
		const { laptop, phone, access } = await endedLaptop();
		const both = [laptop.deviceId, phone.deviceId];
		const without = await review(both);
		expect(without.preview).toMatchObject({
			gains: [{ name: "Phone" }],
			returning: [],
			staysRemoved: [{ name: "Laptop" }],
		});
		await save(without);
		expect(access()).toEqual([phone.deviceId]);

		const { body: space } = await call(ONE);
		const { revision, inventory } = space;
		const edit = { revision, inventory, deviceIds: both, addBack: [laptop.deviceId] };
		const { body: preview } = await call(`${ONE}/preview`, edit);
		expect(preview).toMatchObject({
			gains: [],
			returning: [{ name: "Laptop", earlierKeyFingerprint: laptop.fingerprint }],
		});
		expect((await save({ edit, preview })).status).toBe(200);
		expect(access()).toHaveLength(2);
	});

	it.each([
		["audience_invalid", 400, 409, "space_access_cannot_add_back"],
		["coordinator_clock_wrong", 503, 503, "space_access_clock_wrong"],
		["device_not_returnable", 409, 409, "space_access_changed"],
	])("say what to do when the coordinator answers %s", async (error, from, status, refusal) => {
		const { phone, app } = await endedLaptop();
		vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
			String(init?.body).includes("returning_devices")
				? Response.json(
						{ error, request_nonce: new Headers(init?.headers).get("X-Opencode-Nonce") },
						{ status: from },
					)
				: app.request(url, init),
		);
		const { body: space } = await call(ONE);
		const { revision, inventory } = space;
		const edit = { revision, inventory, deviceIds: [phone.deviceId] };
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([status, refusal]);
	});

	it("say that a turned off device is kept out", async () => {
		const { laptop, remote } = await endedLaptop();
		remote.db.exec("UPDATE enrolled_devices SET enabled = 0 WHERE display_name = 'Laptop'");
		const { body: space } = await call(ONE);
		const { revision, inventory } = space;
		const listed = [laptop.deviceId];
		const edit = { revision, inventory, deviceIds: listed, addBack: listed };
		expect(await errorOf(`${ONE}/preview`, edit)).toEqual([409, "space_access_device_kept_out"]);
	});
});
