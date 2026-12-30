import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, ensureDeviceIdentity, MemoryStore, verifySignature } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	addTeam,
	limiterWithClock,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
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
	/** A coordinator that checks revisions but lists no Projects with an access preview. */
	noProjectList?: boolean;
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
		if (wire.noProjectList) return unlistedAnswer(() => app.request(url, init), url);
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
	/** Sends a request to the coordinator itself, past the wire's changes. */
	const deliver = async (url: string | URL | Request, init?: RequestInit) =>
		app.request(String(url), init);
	const reads = { records, scopeIds, members, createSpace, deliver, recordWrites };
	return { remote, selfId, laptop, phone, ...reads };
}

type Coordinator = Awaited<ReturnType<typeof coordinator>>;

async function unlistedAnswer(
	deliver: () => Response | Promise<Response>,
	url: string,
): Promise<Response> {
	if (url.endsWith("/reviewed-projects"))
		return Response.json({ error: "not_found" }, { status: 404 });
	const response = await deliver();
	if (!url.endsWith("/audience/preview")) return response;
	const { projects: _, ...body } = (await response.json()) as Record<string, unknown>;
	return Response.json(body, { status: response.status });
}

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
	setup?: {
		id: string;
		name: string;
		reused: boolean;
		space: { groupId: string; spaceId: string; name: string };
	};
	access?: { revision: number; inventory: string; devices: unknown[] };
	existing?: { space: { spaceId: string; name: string }; projects: string[] };
	/** The Projects that a refusal is about. */
	projects?: string[];
	preview?: { review_digest: string; devices: unknown[] };
	digest?: string;
	projectsDigest?: string;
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

async function saveAccess(started: Answer, deviceIds: string[], teamIds?: string[]) {
	const path = `${BASE}/${started.setup?.id}`;
	const { revision, inventory } = started.access ?? {};
	const edit = { revision, inventory, deviceIds, teamIds };
	const preview = await post(`${path}/preview`, edit);
	const saved = await post(`${path}/access`, {
		...edit,
		digest: preview.digest ?? "none",
		projectsDigest: preview.projectsDigest ?? "none",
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

/**
 * Another admin's record. It is written directly, because an adopted group takes a record only
 * from a write that checks what that admin reviewed.
 */
function fileProject(
	{ remote }: Coordinator,
	projectName: string,
	{ scopeId = FIRST_SPACE, approvedRemotes = [] as string[] } = {},
) {
	remote.db
		.prepare("INSERT INTO coordinator_project_spaces VALUES (?, ?, ?, ?, 1, 'then')")
		.run(GROUP, projectName, scopeId, JSON.stringify(approvedRemotes));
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
/** "unlisted": the coordinator lists no Projects with an access preview. */
type Path = "with" | "without" | "unlisted";

const CELLS = (["open", "adopted"] as Group[]).flatMap((group) =>
	(["new", "reused", "notEmpty"] as Space[]).flatMap((space) =>
		(Object.keys(CHANGES) as Members[]).flatMap((members) =>
			(["with", "without", "unlisted"] as Path[]).map((path) => ({ group, space, members, path })),
		),
	),
);

function expected({ group, members, path }: (typeof CELLS)[number]): string {
	if (group === "open") return "space_access_group_not_adopted";
	if (path !== "with") return "space_access_coordinator_outdated";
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
	const { path, saved } = await saveAccess(started, [remote.laptop.deviceId, remote.selfId]);
	const spaceId = (await remote.scopeIds()).at(-1) ?? "";
	if (saved.error) return { outcome: saved.error, spaceId };
	const { preview } = await post(`${path}/record/preview`);
	await CHANGES[members](remote, spaceId);
	const written = await post(`${path}/record`, { review_digest: preview?.review_digest });
	return { outcome: written.error ?? written.result, spaceId };
}

describe("every case of sharing a new Project", () => {
	it.each(CELLS)(
		"$group group, $space Space, members $members, $path the new path",
		async (cell) => {
			const remote = await coordinator(cell.group, {
				outdated: cell.path === "without",
				noProjectList: cell.path === "unlisted",
			});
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
			// An old coordinator is refused before anybody gets access.
			if (spaceId && cell.path === "unlisted") expect(remote.members(spaceId)).toEqual([]);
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
		// The Space's own access dialog can be opened from a later refusal.
		expect(first.setup?.space).toMatchObject({ groupId: expect.any(String), name: PROJECT });
		expect(first.setup?.space.spaceId).toMatch(/^project-/);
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
		["a record", (remote: Coordinator) => fileProject(remote, "orchard")],
	])("isn't used again when it has %s", async (_name, use) => {
		const remote = await coordinator();
		await remote.createSpace(FIRST_SPACE);
		use(remote);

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
			fileProject(remote, projectName, { scopeId: "shared" });

		expect((await start()).existing).toEqual({
			space: { groupId: GROUP, spaceId: "shared", name: PROJECT },
			projects: [PROJECT, "orchard"],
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

describe("another Project filed into the Space during setup", () => {
	it("gets no access from the access preview or the save", async () => {
		const remote = await coordinator();
		const started = await start();
		const path = `${BASE}/${started.setup?.id}`;
		const { revision, inventory } = started.access ?? {};
		const edit = { revision, inventory, deviceIds: [remote.laptop.deviceId] };
		const { digest, projectsDigest } = await post(`${path}/preview`, edit);
		fileProject(remote, "orchard");

		const previewed = await post(`${path}/preview`, edit);
		const saved = await post(`${path}/access`, {
			...edit,
			digest,
			projectsDigest,
			adminDevicesUpgraded: true,
		});

		expect(previewed.error).toBe("space_access_space_taken");
		expect(saved.error).toBe("space_access_space_taken");
		expect(saved.projects).toEqual(["orchard"]);
		expect(remote.members(FIRST_SPACE)).toEqual([]);
		expect((await start()).setup).toMatchObject({ name: `${PROJECT} (2)` });
	});

	it("is noticed when it is filed while the save is reviewed", async () => {
		let file = false;
		const remote = await coordinator("adopted", {
			before: async (url) => {
				if (!file || !url.endsWith("/audience/preview")) return undefined;
				file = false;
				fileProject(remote, "orchard");
				return undefined;
			},
		});
		const started = await start();
		const path = `${BASE}/${started.setup?.id}`;
		const { revision, inventory } = started.access ?? {};
		const edit = { revision, inventory, deviceIds: [remote.laptop.deviceId] };
		const { digest, projectsDigest } = await post(`${path}/preview`, edit);
		file = true;

		const saved = await post(`${path}/access`, {
			...edit,
			digest,
			projectsDigest,
			adminDevicesUpgraded: true,
		});

		expect(saved.error).toBe("space_access_space_taken");
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});

	it("stops the record preview and the write", async () => {
		const remote = await coordinator();
		const { path, write } = await reviewed(remote);
		fileProject(remote, "orchard");

		const previewed = await post(`${path}/record/preview`);
		const written = await write();

		expect(previewed.projects).toEqual(["orchard"]);
		expect(written.error).toBe("space_access_space_taken");
		expect(remote.recordWrites).toEqual([]);
	});
});

describe("the Project list at the access save", () => {
	const previewed = async (remote: Coordinator) => {
		const started = await start();
		const path = `${BASE}/${started.setup?.id}`;
		const { revision, inventory } = started.access ?? {};
		const edit = { revision, inventory, deviceIds: [remote.laptop.deviceId] };
		const { digest, projectsDigest } = await post(`${path}/preview`, edit);
		const reviewed = { ...edit, digest, projectsDigest, adminDevicesUpgraded: true };
		return { path, edit, save: () => post(`${path}/access`, reviewed) };
	};

	it("has to be empty, also of this Project's own name", async () => {
		const remote = await coordinator();
		const { path, edit, save } = await previewed(remote);
		fileProject(remote, PROJECT);

		const again = await post(`${path}/preview`, edit);
		const saved = await save();

		expect(again).toMatchObject({ error: "space_access_space_taken", projects: [PROJECT] });
		expect(saved).toMatchObject({ error: "space_access_space_taken", projects: [PROJECT] });
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});

	it("is checked by the coordinator when a Project is filed while the save is sent", async () => {
		let file = () => {};
		const remote = await coordinator("adopted", {
			before: async (url) => {
				if (url.endsWith("/reviewed-projects")) file();
				return undefined;
			},
		});
		const { save } = await previewed(remote);
		file = () => fileProject(remote, "orchard");

		expect((await save()).error).toBe("space_access_projects_changed");
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});

	it("never falls back to the save without the check", async () => {
		const sent: string[] = [];
		const remote = await coordinator("adopted", {
			before: async (url, init) => {
				if (init?.method === "POST" && url.includes("/audience")) sent.push(url);
				return url.endsWith("/reviewed-projects")
					? Response.json({ error: "not_found" }, { status: 404 })
					: undefined;
			},
		});
		const { save } = await previewed(remote);

		expect((await save()).error).toBe("space_access_access_unconfirmed");
		expect(sent.filter((url) => url.endsWith("/audience"))).toEqual([]);
		expect(remote.members(FIRST_SPACE)).toEqual([]);
	});
});

describe("a setup after the Viewer is pointed somewhere else", () => {
	it("is refused by every step on another coordinator with the same group ID", async () => {
		const remote = await coordinator();
		const { path, write } = await reviewed(remote);
		const pending = await start();
		configure({ sync_coordinator_url: "https://other.invalid" });

		const answers = await Promise.all([
			post(`${BASE}/${pending.setup?.id}/preview`, { revision: 1, inventory: "i", deviceIds: [] }),
			post(`${BASE}/${pending.setup?.id}/access`, { revision: 1, inventory: "i", deviceIds: [] }),
			post(`${path}/record/preview`),
			write(),
		]);

		expect(answers.map((answer) => answer.error)).toEqual(
			Array(4).fill("space_access_setup_expired"),
		);
		expect(remote.recordWrites).toEqual([]);
	});
});

/** Lets the request reach the coordinator, then loses its answer. */
function losingAnswers(suffix: string) {
	const lost = { next: false };
	const wire: Wire = {
		before: async (url, init) => {
			if (!lost.next || init?.method !== "POST" || !url.endsWith(suffix)) return undefined;
			lost.next = false;
			await lost.deliver?.(url, init);
			throw new TypeError("fetch failed");
		},
	};
	return Object.assign(lost as typeof lost & { deliver?: typeof fetch }, { wire });
}

describe("a record that already exists", () => {
	it.each([
		["the same remotes", []],
		["other remotes", ["example.com/team/garden"]],
	])("isn't this setup's when another admin wrote it with %s", async (_name, approvedRemotes) => {
		const remote = await coordinator();
		const { path, write, spaceId } = await reviewed(remote);
		fileProject(remote, PROJECT, { scopeId: spaceId, approvedRemotes });
		const before = await remote.records();

		const previewed = await post(`${path}/record/preview`);
		const written = await write();

		expect(previewed.error).toBe("space_access_record_conflict");
		expect(written.error).toBe("space_access_record_conflict");
		expect(await remote.records()).toEqual(before);
	});

	it("is this setup's after its own write got no answer", async () => {
		const lost = losingAnswers("/reviewed-access");
		const remote = await coordinator("adopted", lost.wire);
		lost.deliver = remote.deliver;
		const { path, write } = await reviewed(remote);
		lost.next = true;

		expect((await write()).error).toBe("space_access_record_unconfirmed");
		const written = await remote.records();

		expect(await post(`${path}/record/preview`)).toEqual({ result: "recorded" });
		expect(await write()).toEqual({ result: "recorded" });
		expect(await remote.records()).toEqual(written);
	});

	it("isn't this setup's when another admin wrote it after its write was lost", async () => {
		const lost = losingAnswers("/reviewed-access");
		const remote = await coordinator("adopted", lost.wire);
		const { path, write, spaceId } = await reviewed(remote);
		// The request never arrives, so the record that follows is somebody else's.
		lost.next = true;
		expect((await write()).error).toBe("space_access_record_unconfirmed");
		fileProject(remote, PROJECT, { scopeId: spaceId });

		expect((await post(`${path}/record/preview`)).error).toBe("space_access_record_conflict");
	});
});

describe("an answer that doesn't come from the coordinator", () => {
	it.each([
		["an empty 200", () => Response.json({})],
		["a 204", () => new Response(null, { status: 204 })],
		[
			"another change",
			() => Response.json({ ok: true, change: { effect_id: "x" } }, { status: 201 }),
		],
	])("isn't taken as a written record: %s", async (_name, answer) => {
		const remote = await coordinator("adopted", {
			before: async (url) => (url.endsWith("/reviewed-access") ? answer() : undefined),
		});
		const { write } = await reviewed(remote);

		expect((await write()).error).toBe("space_access_record_unconfirmed");
		expect(await remote.records()).toEqual([]);
	});
});

describe("the review of the record at the coordinator's request limit", () => {
	const limited = () => Response.json({ error: "rate_limited", retry_after_s: 2 }, { status: 429 });
	beforeEach(() => limiterWithClock().skipWaits());

	it("waits, and then shows the record", async () => {
		let readsUntilLimit = Number.POSITIVE_INFINITY;
		const remote = await coordinator("adopted", {
			before: async (url) => {
				if (!url.includes("/project-spaces?")) return undefined;
				readsUntilLimit -= 1;
				return readsUntilLimit === 0 ? limited() : undefined;
			},
		});
		const { path } = await saveAccess(await start(), [remote.laptop.deviceId]);
		// The first read finds the Projects filed in the Space, and the second one is the review.
		readsUntilLimit = 2;

		expect((await post(`${path}/record/preview`)).preview).toBeDefined();
		expect(readsUntilLimit).toBeLessThan(0);
	});

	it("doesn't take its own record for another admin's", async () => {
		let isLimited = false;
		const remote = await coordinator("adopted", {
			before: async (url) =>
				isLimited && url.endsWith("/reviewed-access") ? limited() : undefined,
		});
		const { path, write } = await reviewed(remote);
		expect((await write()).result).toBe("recorded");
		isLimited = true;

		expect((await post(`${path}/record/preview`)).error).toBe("space_access_rate_limited");
	});

	it.each(["/project-spaces?", "/scopes?", "/members", "/devices?"])(
		"writes no record once the page is gone after a wait, while it reads %s",
		async (read) => {
			const page = new AbortController();
			const sentAfter: string[] = [];
			let isWriting = false;
			let recordReads = 0;
			const answerWrite = (url: string) => {
				if (page.signal.aborted) sentAfter.push(url);
				if (url.includes("/project-spaces?")) recordReads += 1;
				if (recordReads === 1) return limited();
				// The second read is the one after the wait, and the third belongs to the review.
				if (recordReads === 3 && url.includes(read)) page.abort();
				return undefined;
			};
			const remote = await coordinator("adopted", {
				before: async (url) => (isWriting ? answerWrite(url) : undefined),
			});
			const { path } = await saveAccess(await start(), [remote.laptop.deviceId]);
			const { preview } = await post(`${path}/record/preview`);
			isWriting = true;

			await viewer.request(`${path}/record`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ review_digest: preview?.review_digest }),
				signal: page.signal,
			});

			expect(page.signal.aborted).toBe(true);
			expect(sentAfter).toEqual([]);
			expect(await remote.records()).toEqual([]);
		},
	);
});

describe("an access save that gets no answer", () => {
	it("stays unconfirmed even though the Space reads as saved", async () => {
		const lost = losingAnswers("/audience/reviewed-projects");
		const remote = await coordinator("adopted", lost.wire);
		lost.deliver = remote.deliver;
		const started = await start();
		lost.next = true;

		const { path, saved } = await saveAccess(started, [remote.laptop.deviceId]);

		expect(saved.error).toBe("space_access_access_unconfirmed");
		expect(remote.members(FIRST_SPACE)).toEqual([remote.laptop.deviceId]);
		expect((await post(`${path}/record/preview`)).error).toBe("space_access_access_not_saved");
		expect((await start()).setup).toMatchObject({ name: `${PROJECT} (2)` });
	});
});

describe("a record write that got no answer, then a request for other remotes", () => {
	const sent = ["example.com/team/garden"];
	const other = ["example.com/team/orchard"];
	const earlier = { result: "recorded_earlier", approved_remotes: sent };

	/** Access is saved, and the write of `sent` reaches nothing but `deliver` decides. */
	async function lostWrite() {
		const lost = losingAnswers("/reviewed-access");
		const remote = await coordinator("adopted", lost.wire);
		const started = await start();
		const { path } = await saveAccess(started, [remote.laptop.deviceId, remote.selfId]);
		const review = async (approved_remotes: string[]) => {
			const answer = await post(`${path}/record/preview`, { approved_remotes });
			return { answer, digest: answer.preview?.review_digest ?? "none" };
		};
		const confirm = (approved_remotes: string[], review_digest: string) =>
			post(`${path}/record`, { approved_remotes, review_digest });
		return { lost, remote, review, confirm };
	}

	it("says that the earlier remotes were saved, at preview and at confirm", async () => {
		const { lost, remote, review, confirm } = await lostWrite();
		lost.deliver = remote.deliver;
		const { digest } = await review(sent);
		lost.next = true;
		expect((await confirm(sent, digest)).error).toBe("space_access_record_unconfirmed");
		const written = await remote.records();

		expect((await review(other)).answer).toEqual(earlier);
		expect(await confirm(other, digest)).toEqual(earlier);
		expect((await review(sent)).answer).toEqual({ result: "recorded" });
		expect(await confirm(sent, digest)).toEqual({ result: "recorded" });
		expect(await remote.records()).toEqual(written);
	});

	it("says so when the earlier write lands while the new one is sent", async () => {
		const { lost, remote, review, confirm } = await lostWrite();
		let arrive = async () => {};
		let held: (() => Promise<unknown>) | undefined;
		// The first write is held back instead of reaching the coordinator.
		lost.deliver = async (url, init) => {
			held = () => remote.deliver(url, init);
			return new Response();
		};
		const first = await review(sent);
		lost.next = true;
		expect((await confirm(sent, first.digest)).error).toBe("space_access_record_unconfirmed");
		const second = await review(other);
		arrive = async () => {
			await held?.();
		};
		const plain = globalThis.fetch;
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (init?.method === "POST" && url.endsWith("/reviewed-access")) {
				const late = arrive;
				arrive = async () => {};
				await late();
			}
			return plain(url, init);
		});

		expect(await confirm(other, second.digest)).toEqual(earlier);
		expect((await remote.records()).map((record) => record.approved_remotes)).toEqual([sent]);
	});
});

it("doesn't share a new Project with a Team that the coordinator can't check in the save", async () => {
	const wire: Wire = {};
	const remote = await coordinator("adopted", wire);
	const device = {
		deviceId: remote.selfId,
		dbPath: store.dbPath,
		keysDir: join(directory, "keys"),
	};
	const adopted = {
		db: remote.remote.db,
		target: { remoteUrl: URL, adminSecret: SECRET, device },
	};
	const team = { groupId: GROUP, teamId: "team-a" };
	addTeam(adopted, { ...team, deviceId: remote.laptop.deviceId, scopeIds: [] });
	await storeRoster(adopted, team, { people: ["laptop-person"] });
	const started = await start();
	let saves = 0;
	wire.before = async (url, init) => {
		if (init?.method === "POST" && !url.endsWith("/preview")) saves += 1;
		if (!url.endsWith("/audience/preview")) return undefined;
		const answer = (await (await remote.deliver(url, init)).json()) as Record<string, unknown>;
		const { teams: _, ...body } = answer;
		return Response.json(body);
	};
	const { preview, saved } = await saveAccess(started, [], ["team-a"]);
	expect([preview.error, saved.error]).toEqual(
		Array(2).fill("space_access_team_needs_newer_coordinator"),
	);
	expect(saves).toBe(0);
	expect(remote.members(FIRST_SPACE)).toEqual([]);

	wire.before = undefined;
	expect((await saveAccess(started, [], ["team-a"])).saved.error).toBeUndefined();
	expect(remote.members(FIRST_SPACE)).toEqual([remote.laptop.deviceId]);
});
