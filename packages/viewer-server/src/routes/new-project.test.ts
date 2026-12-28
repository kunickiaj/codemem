import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, MemoryStore, verifySignature } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "../../../core/src/coordinator-api.js";
import { setupStore } from "../../../core/src/coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "../../../core/src/coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "../../../core/src/coordinator-group-access-gate-test-harness.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "../../../core/src/coordinator-project-space-store.js";
import { initTestSchema } from "../../../core/src/test-utils.js";
import { createApp } from "../index.js";

const URL = "https://coordinator.invalid";
const SECRET = "fixture-admin";
const GROUP = "group-a";
const PROJECT = "garden";
const BASE = "/api/sync/new-project";

/** The first Space ID that the server asks for, for this group and Project. */
const FIRST_SPACE = `project-${createHash("sha256")
	.update(JSON.stringify([GROUP, PROJECT]))
	.digest("hex")
	.slice(0, 24)}`;

let directory: string;
let store: MemoryStore;
let viewer: ReturnType<typeof createApp>;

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
	directory = mkdtempSync(join(tmpdir(), "new-project-"));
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
	viewer = createApp({ storeFactory: () => store });
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

interface Wire {
	/** A coordinator from before the access revision check. */
	outdated?: boolean;
	/** Runs before a request reaches the coordinator. It may answer in its place. */
	before?: (url: string, init?: RequestInit) => Promise<Response | undefined>;
}

/** A real coordinator with a group of this device, `laptop` and `phone`, and no Spaces. */
async function coordinator(state: "adopted" | "open" = "adopted", wire: Wire = {}) {
	const remote = setupStore("SQLite");
	vi.spyOn(remote.store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => remote.store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	const [selfId, fingerprint] = ensureDeviceIdentity(store.db, {
		keysDir: join(directory, "keys"),
	});
	const publicKey = store.db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	const laptop = deviceKey("laptop");
	const phone = deviceKey("phone");
	await remote.store.createGroup(GROUP);
	await remote.store.enrollDevice(GROUP, { deviceId: selfId, publicKey, fingerprint });
	await remote.store.enrollDevice(GROUP, { ...laptop, displayName: "Laptop" });
	await remote.store.enrollDevice(GROUP, { ...phone, displayName: "Phone" });
	// Every device says it follows Project records, or the coordinator waits for it to update.
	for (const deviceId of [selfId, laptop.deviceId, phone.deviceId])
		await remote.store.upsertPresence({
			groupId: GROUP,
			deviceId,
			addresses: [],
			ttlS: 600,
			capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
		});
	const run = async (sql: string, ...values: unknown[]) => remote.db.prepare(sql).run(...values);
	if (state === "adopted") await closeGroup(run, GROUP, "adopted");
	/** Every write that reached one of the Project record paths. */
	const recordWrites: string[] = [];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		if (init?.method === "POST" && url.includes("/project-spaces"))
			recordWrites.push(url.slice(url.indexOf("/project-spaces")));
		const answered = await wire.before?.(url, init);
		if (answered) return answered;
		if (!wire.outdated) return app.request(url, init);
		return outdatedAnswer(await app.request(url, init), url);
	});
	const records = () => remote.store.listProjectSpaces(GROUP);
	const scopeIds = async () =>
		(await remote.store.listScopes({ groupId: GROUP, includeInactive: true })).map(
			(scope) => scope.scope_id,
		);
	const members = (scopeId: string) =>
		remote.db
			.prepare(
				"SELECT device_id FROM coordinator_scope_memberships WHERE scope_id = ? AND status = 'active' ORDER BY device_id",
			)
			.pluck()
			.all(scopeId) as string[];
	const createSpace = (scopeId: string) =>
		remote.store.createScope({ scopeId, label: PROJECT, groupId: GROUP });
	return { remote, selfId, laptop, phone, recordWrites, records, scopeIds, members, createSpace };
}

type Coordinator = Awaited<ReturnType<typeof coordinator>>;

async function outdatedAnswer(response: Response, url: string): Promise<Response> {
	if (url.endsWith("/reviewed-access"))
		return Response.json({ error: "not_found" }, { status: 404 });
	if (!url.includes("/project-spaces?")) return response;
	const { space_access_revisions: _, ...body } = (await response.json()) as Record<string, unknown>;
	return Response.json(body, { status: response.status });
}

interface Answer {
	error?: string;
	detail?: string;
	result?: string;
	revision?: number;
	setup?: { id: string; name: string; reused: boolean };
	access?: { revision: number; inventory: string; devices: unknown[] };
	existing?: { space: { spaceId: string; name: string }; otherProjects: string[] };
	preview?: { review_digest: string; devices: unknown[] };
	digest?: string;
}

async function post(path: string, body: Record<string, unknown> = {}): Promise<Answer> {
	const response = await viewer.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return (await response.json()) as Answer;
}

const start = () => post(BASE, { project_name: PROJECT });

async function saveAccess(started: Answer, deviceIds: string[]) {
	const path = `${BASE}/${started.setup?.id}`;
	const { revision, inventory } = started.access ?? {};
	const edit = { revision, inventory, deviceIds };
	const preview = await post(`${path}/preview`, edit);
	const saved = await post(`${path}/access`, {
		...edit,
		digest: preview.digest ?? "none",
		adminDevicesUpgraded: true,
	});
	return { path, preview, saved };
}

/** Starts, gives `laptop` and this device access, and previews the record. */
async function reviewed(remote: Coordinator) {
	const started = await start();
	const { path } = await saveAccess(started, [remote.laptop.deviceId, remote.selfId]);
	const { preview } = await post(`${path}/record/preview`);
	const write = () => post(`${path}/record`, { review_digest: preview?.review_digest });
	return { path, write, spaceId: (await remote.scopeIds()).at(-1) ?? "" };
}

/** An entry that adds no device, saved by another admin. Only the revision shows it. */
async function addPersonEntry({ remote }: Coordinator, scopeId: string) {
	remote.db
		.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'identity', 'someone', NULL, NULL)",
		)
		.run(scopeId);
	remote.db
		.prepare("UPDATE coordinator_managed_scopes SET revision = revision + 1 WHERE scope_id = ?")
		.run(scopeId);
}

const CHANGES = {
	equal: async () => {},
	extra: async ({ remote, phone, laptop }: Coordinator, scopeId: string) => {
		const columns = remote.db
			.prepare("SELECT name FROM pragma_table_info('coordinator_scope_memberships')")
			.pluck()
			.all() as string[];
		const values = columns.map((column) => (column === "device_id" ? "?" : column));
		remote.db
			.prepare(
				`INSERT INTO coordinator_scope_memberships (${columns.join(",")})
				 SELECT ${values.join(",")} FROM coordinator_scope_memberships
				 WHERE scope_id = ? AND device_id = ?`,
			)
			.run(phone.deviceId, scopeId, laptop.deviceId);
	},
	missing: async ({ remote, laptop }: Coordinator, scopeId: string) => {
		remote.db
			.prepare(
				"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(scopeId, laptop.deviceId);
	},
	keyChanged: async ({ remote, laptop }: Coordinator) => {
		// An adopted group takes no new key for a device with access, so it is written directly.
		const next = deviceKey("laptop-new");
		remote.db
			.prepare(
				"UPDATE enrolled_devices SET public_key = ?, fingerprint = ?, key_id = '' WHERE device_id = ?",
			)
			.run(next.publicKey, next.fingerprint, laptop.deviceId);
	},
};

type Group = "open" | "adopted";
type Space = "new" | "reused" | "notEmpty";
type Members = keyof typeof CHANGES;
type Path = "with" | "without";

const CELLS = (["open", "adopted"] as Group[]).flatMap((group) =>
	(["new", "reused", "notEmpty"] as Space[]).flatMap((space) =>
		(Object.keys(CHANGES) as Members[]).flatMap((members) =>
			(["with", "without"] as Path[]).map((path) => ({ group, space, members, path })),
		),
	),
);

function expected({ group, members, path }: (typeof CELLS)[number]): string {
	if (group === "open") return "space_access_group_not_adopted";
	if (path === "without") return "space_access_coordinator_outdated";
	return members === "equal" ? "recorded" : "space_access_destination_changed";
}

/** A Space that the Project's first try left, empty or with an entry and a member. */
async function leftBehind(remote: Coordinator, space: Space) {
	if (space === "new") return;
	await remote.createSpace(FIRST_SPACE);
	if (space === "reused") return;
	await addPersonEntry(remote, FIRST_SPACE);
}

/** The whole flow, with the change made between the record's review and its write. */
async function share(remote: Coordinator, members: Members) {
	const started = await start();
	if (!started.setup) return { outcome: started.error };
	const { path } = await saveAccess(started, [remote.laptop.deviceId, remote.selfId]);
	const { preview } = await post(`${path}/record/preview`);
	const spaceId = (await remote.scopeIds()).at(-1) ?? "";
	await CHANGES[members](remote, spaceId);
	const written = await post(`${path}/record`, { review_digest: preview?.review_digest });
	return { outcome: written.error ?? written.result, spaceId };
}

describe("every case of sharing a new Project", () => {
	it.each(CELLS)(
		"$group group, $space Space, members $members, $path the new path",
		async (cell) => {
			const remote = await coordinator(cell.group, { outdated: cell.path === "without" });
			// An open group's Spaces have no audience, so there is nothing to leave behind.
			if (cell.group === "adopted") await leftBehind(remote, cell.space);
			const spacesBefore = await remote.scopeIds();

			const { outcome, spaceId } = await share(remote, cell.members);

			expect(outcome).toBe(expected(cell));
			const written = outcome === "recorded";
			expect(remote.recordWrites).toEqual(written ? ["/project-spaces/reviewed-access"] : []);
			const used = cell.space === "notEmpty" ? `${FIRST_SPACE}-2` : FIRST_SPACE;
			expect((await remote.records()).map((record) => record.scope_id)).toEqual(
				written ? [used] : [],
			);
			if (spaceId) expect(spaceId).toBe(used);
			// Nothing is created where the flow stops before its Space.
			if (!spaceId) expect(await remote.scopeIds()).toEqual(spacesBefore);
		},
	);
});

describe("a change by another admin", () => {
	it("refuses the write after an entry was added since the review", async () => {
		const remote = await coordinator();
		const { write, spaceId } = await reviewed(remote);
		await addPersonEntry(remote, spaceId);

		expect((await write()).error).toBe("space_access_destination_changed");
		expect(await remote.records()).toEqual([]);
		expect(remote.recordWrites).toEqual([]);
	});

	it("is refused by the coordinator when it lands during the write", async () => {
		let during: (() => Promise<void>) | undefined;
		const remote = await coordinator("adopted", {
			before: async (url) => {
				if (url.endsWith("/reviewed-access")) await during?.();
				return undefined;
			},
		});
		const { write, spaceId } = await reviewed(remote);
		during = () => addPersonEntry(remote, spaceId);

		expect((await write()).error).toBe("space_access_recipients_changed");
		expect(await remote.records()).toEqual([]);
	});

	it("refuses the record after a change between the access save and the review", async () => {
		const remote = await coordinator();
		const started = await start();
		const { path } = await saveAccess(started, [remote.laptop.deviceId]);
		await addPersonEntry(remote, FIRST_SPACE);

		const review = await post(`${path}/record/preview`);

		expect(review.error).toBe("space_access_destination_changed");
		expect(remote.recordWrites).toEqual([]);
	});

	it("refuses the access change when the empty Space changed after the start", async () => {
		const remote = await coordinator();
		const started = await start();
		await addPersonEntry(remote, FIRST_SPACE);

		const { preview, saved } = await saveAccess(started, [remote.laptop.deviceId]);

		expect(preview.error).toBe("space_access_changed");
		expect(saved.error).toBe("space_access_changed");
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});
});

describe("the Space for a new Project", () => {
	it("is used again after a cancel, and no second one is made", async () => {
		const remote = await coordinator();
		const first = await start();
		const second = await start();

		expect(first.setup).toMatchObject({ name: PROJECT, reused: false });
		expect(second.setup).toMatchObject({ name: PROJECT, reused: true });
		expect(await remote.scopeIds()).toEqual([FIRST_SPACE]);
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});

	it.each([
		[
			"a member",
			(remote: Coordinator) =>
				remote.remote.db
					.prepare(
						`INSERT INTO coordinator_scope_memberships
						 (scope_id, device_id, role, status, membership_epoch, updated_at)
						 VALUES (?, ?, 'member', 'revoked', 1, 'then')`,
					)
					.run(FIRST_SPACE, remote.phone.deviceId),
		],
		[
			"a record",
			(remote: Coordinator) =>
				remote.remote.store.setProjectSpace({
					groupId: GROUP,
					projectName: "orchard",
					scopeId: FIRST_SPACE,
					approvedRemotes: [],
					effectId: "orchard",
				}),
		],
	])("isn't used again when it has %s", async (_name, use) => {
		const remote = await coordinator();
		await remote.createSpace(FIRST_SPACE);
		await use(remote);

		expect((await start()).setup).toMatchObject({ name: `${PROJECT} (2)`, reused: false });
		expect(await remote.scopeIds()).toEqual([FIRST_SPACE, `${FIRST_SPACE}-2`]);
	});

	it("is found again after a creation that the coordinator didn't confirm", async () => {
		let lose = true;
		const remote = await coordinator("adopted", {
			before: async (url, init) => {
				if (!lose || init?.method !== "POST" || !url.endsWith("/scopes")) return undefined;
				lose = false;
				await remote.createSpace(FIRST_SPACE);
				throw new TypeError("fetch failed");
			},
		});

		expect((await start()).error).toBe("space_access_create_unconfirmed");
		expect((await start()).setup).toMatchObject({ reused: true });
		expect(await remote.scopeIds()).toEqual([FIRST_SPACE]);
	});

	it("isn't made for a Project that has a record, and lists the Projects with it", async () => {
		const remote = await coordinator();
		await remote.createSpace("shared");
		for (const projectName of [PROJECT, "orchard"])
			await remote.remote.store.setProjectSpace({
				groupId: GROUP,
				projectName,
				scopeId: "shared",
				approvedRemotes: [],
				effectId: projectName,
			});

		expect((await start()).existing).toEqual({
			space: { groupId: GROUP, spaceId: "shared", name: PROJECT },
			otherProjects: ["orchard"],
		});
		expect(await remote.scopeIds()).toEqual(["shared"]);
	});
});

describe("what a new Project reports", () => {
	it("asks for a coordinator update when only the write path is missing", async () => {
		const remote = await coordinator("adopted", {
			before: async (url) =>
				url.endsWith("/reviewed-access")
					? Response.json({ error: "not_found" }, { status: 404 })
					: undefined,
		});
		const { write } = await reviewed(remote);

		const answer = await write();

		expect(answer.error).toBe("space_access_coordinator_outdated");
		expect(answer.detail).toContain("Update the coordinator");
		expect(remote.recordWrites).toEqual(["/project-spaces/reviewed-access"]);
		expect(await remote.records()).toEqual([]);
	});

	it("shows a write with a lost answer as unconfirmed, then as recorded", async () => {
		let lose = false;
		const remote = await coordinator("adopted", {
			before: async (url) => {
				if (lose && url.endsWith("/reviewed-access")) throw new TypeError("fetch failed");
				return undefined;
			},
		});
		const { path, write, spaceId } = await reviewed(remote);
		lose = true;

		expect((await write()).error).toBe("space_access_record_unconfirmed");

		// The write did reach the coordinator: the next review reads that.
		await remote.remote.store.setProjectSpace({
			groupId: GROUP,
			projectName: PROJECT,
			scopeId: spaceId,
			approvedRemotes: [],
			effectId: "landed",
		});
		expect(await post(`${path}/record/preview`)).toEqual({ result: "recorded" });
	});

	it("writes no record before access is saved, or for an unknown setup", async () => {
		const remote = await coordinator();
		const { setup } = await start();

		const early = await post(`${BASE}/${setup?.id}/record`, { review_digest: "d" });
		const unknown = await post(`${BASE}/nothing/record`, { review_digest: "d" });

		expect(early.error).toBe("space_access_access_not_saved");
		expect(unknown.error).toBe("space_access_setup_expired");
		expect(remote.recordWrites).toEqual([]);
	});

	it.each([
		["no admin secret", { sync_coordinator_admin_secret: "" }, "needs_admin_device"],
		["two groups", { sync_coordinator_groups: [GROUP, "group-b"] }, "needs_one_group"],
	])("creates nothing with %s", async (_name, config, error) => {
		const remote = await coordinator();
		configure(config);

		expect((await start()).error).toBe(`space_access_${error}`);
		expect(await remote.scopeIds()).toEqual([]);
	});
});
