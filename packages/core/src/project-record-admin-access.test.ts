/* A confirmed Project record is written with each affected Space's access revision, and only
 * without it on a coordinator that gives none. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import { localReadContext } from "./local-read-context.js";
import { applyConfirmedProjectRecord, previewProjectRecord } from "./project-record-admin.js";
import { initTestSchema } from "./test-utils.js";

const GROUP = "group-a";
const SECRET = "test-secret";
const target = {
	remoteUrl: "https://coordinator.example.test",
	adminSecret: SECRET,
	groupId: GROUP,
};
const garden = { projectName: "garden", scopeId: "space-a", approvedRemotes: [] };

let store: BetterSqliteCoordinatorStore;
let db: InstanceType<typeof Database>;
/** The paths that writes went to. */
let writes: string[];
/** Changes a request or its answer, as another coordinator or another admin would. */
let beforeWrite: () => void;
let older: boolean;

beforeEach(async () => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		requestVerifier: async () => false,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	writes = [];
	beforeWrite = () => {};
	older = false;
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
		if (init?.method === "POST") {
			writes.push(new URL(input).pathname.split("/").at(-1) ?? "");
			beforeWrite();
		}
		const response = await app.request(new Request(input, init));
		if (!older || init?.method === "POST" || !input.includes("project_name=")) return response;
		const { space_access_revisions: _, ...body } = (await response.json()) as object & {
			space_access_revisions?: unknown;
		};
		return Response.json(body);
	});
	await store.createGroup(GROUP);
	await store.createScope({ scopeId: "space-a", label: "A", groupId: GROUP, membershipEpoch: 1 });
	await store.enrollDevice(GROUP, { deviceId: "admin", fingerprint: "admin", publicKey: "admin" });
	await store.upsertPresence({
		groupId: GROUP,
		deviceId: "admin",
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});
	await store.grantScopeMembership({
		scopeId: "space-a",
		deviceId: "admin",
		effectId: "grant",
		membershipEpoch: 1,
	});
	store.db
		.prepare("INSERT INTO coordinator_managed_scopes VALUES ('space-a', 'c', ?, 1)")
		.run(GROUP);
	db = new Database(":memory:");
	initTestSchema(db);
});

afterEach(() => {
	vi.unstubAllGlobals();
	db.close();
});

const preview = () => previewProjectRecord(db, target, garden, () => localReadContext(db));

const confirm = async (reviewed: Awaited<ReturnType<typeof preview>>) =>
	applyConfirmedProjectRecord(db, target, {
		proposal: garden,
		expectedRevision: null,
		sourceScopeIds: reviewed.source_scope_ids,
		reviewDigest: reviewed.review_digest,
	});

const changeAccess = () =>
	store.db.prepare("UPDATE coordinator_managed_scopes SET revision = revision + 1").run();

it("writes on the path that checks the access revisions", async () => {
	const reviewed = await preview();
	expect(reviewed).not.toHaveProperty("access_unchecked");
	expect(await confirm(reviewed)).toBe("recorded");
	expect(writes).toEqual(["reviewed-access"]);
});

it("asks for a new review after access changed since the preview", async () => {
	const reviewed = await preview();
	changeAccess();

	expect(await confirm(reviewed)).toBe("recipients_changed");
	expect(writes).toEqual([]);
});

it("is refused by the coordinator when access changes just before the write", async () => {
	const reviewed = await preview();
	beforeWrite = changeAccess;

	expect(await confirm(reviewed)).toBe("recipients_changed");
	expect(await store.listProjectSpaces(GROUP)).toEqual([]);
});

it("uses the earlier reviewed path on a coordinator that gives no revisions", async () => {
	older = true;

	const reviewed = await preview();
	expect(reviewed.access_unchecked).toBe(true);
	expect(await confirm(reviewed)).toBe("recorded");
	expect(writes).toEqual(["reviewed"]);
});
