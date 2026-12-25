/* ADR 0009 Decision 2: the admin previews a record change and writes it for the revision and
 * recipients the preview showed. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import {
	applyConfirmedProjectRecord,
	previewProjectRecord,
	projectRecordRemoteForm,
	type ReviewableProjectRecordPreview,
} from "./project-record-admin.js";
import { initTestSchema } from "./test-utils.js";

const ORIGIN = "https://coordinator.example.test";
const GROUP = "group-a";
const SECRET = "test-secret";
const target = { remoteUrl: ORIGIN, adminSecret: SECRET, groupId: GROUP };

let store: BetterSqliteCoordinatorStore;
let db: InstanceType<typeof Database>;

async function enroll(deviceId: string, features: string[], scopeIds: string[]): Promise<void> {
	await store.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await store.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: features },
	});
	for (const scopeId of scopeIds)
		await store.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}:${deviceId}`,
			membershipEpoch: 1,
		});
}

beforeEach(async () => {
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		// Admin routes check the secret. No device-signed route is used here.
		requestVerifier: async () => false,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		app.request(new Request(input, init)),
	);
	await store.createGroup(GROUP);
	for (const scopeId of ["space-a", "space-b"])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
	await enroll("admin", [PROJECT_SPACE_RECORDS_FEATURE], ["space-a", "space-b"]);
	await enroll("studio", [PROJECT_SPACE_RECORDS_FEATURE], ["space-b"]);
	db = new Database(":memory:");
	initTestSchema(db);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES ('admin', 'k', 'fp', 'now')",
	).run();
});

afterEach(() => {
	vi.unstubAllGlobals();
	db.close();
});

const garden = (scopeId: string | null) => ({
	projectName: "garden",
	scopeId,
	approvedRemotes: [],
});

/** Confirms a preview of garden, as the Viewer and CLI do. */
const confirm = (preview: ReviewableProjectRecordPreview) =>
	applyConfirmedProjectRecord(db, target, {
		proposal: garden(preview.proposed.scope_id),
		expectedRevision: preview.current?.revision ?? null,
		sourceScopeIds: preview.source_scope_ids,
		reviewDigest: preview.review_digest,
	});

describe("changing a Project's record as an admin", () => {
	it("previews from the coordinator's members and records the change", async () => {
		const session = db
			.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
				VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
			.run().lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			active, scope_id, origin_device_id, project)
			VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 'local-default', 'admin', 'garden')`).run(
			session,
		);
		const preview = await previewProjectRecord(db, target, garden("space-b"));
		expect(preview.current).toBeNull();
		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			["studio", "gains", 1],
		]);

		expect(await confirm(preview)).toBe("recorded");
		// The admin's refile files its memory into B.
		db.prepare("UPDATE memory_items SET scope_id = 'space-b'").run();
		const moved = await previewProjectRecord(db, target, garden("space-a"));
		expect(moved.current).toMatchObject({ scope_id: "space-b", revision: 1 });
		expect(moved.devices.map((d) => [d.device_id, d.access])).toEqual([["studio", "loses"]]);
	});

	it("reports a record changed since the preview as a conflict", async () => {
		const preview = await previewProjectRecord(db, target, garden("space-b"));
		await confirm(await previewProjectRecord(db, target, garden("space-a")));

		expect(await confirm(preview)).toBe("conflict");
	});

	it("deletes a record", async () => {
		await confirm(await previewProjectRecord(db, target, garden("space-b")));

		const preview = await previewProjectRecord(db, target, garden(null));
		expect(await confirm(preview)).toBe("recorded");
		expect((await previewProjectRecord(db, target, garden(null))).current).toBeNull();
	});

	it("does not delete from a preview that another process made", async () => {
		await confirm(await previewProjectRecord(db, target, garden("space-b")));
		vi.resetModules();
		const otherProcess = await import("./project-record-admin.js");
		const preview = await otherProcess.previewProjectRecord(db, target, garden(null));

		expect(await confirm(preview)).toBe("conflict");
		expect(await store.listProjectSpaces(GROUP)).toHaveLength(1);
	});

	it("names older clients and reports the coordinator holding the change", async () => {
		await enroll("legacy", [], ["space-b"]);

		const preview = await previewProjectRecord(db, target, garden("space-b"));
		expect(preview.older_clients.map((d) => d.device_id)).toEqual(["legacy"]);
		expect(await confirm(preview)).toBe("older_clients");
	});

	it("refuses a Space the coordinator does not have", async () => {
		await expect(previewProjectRecord(db, target, garden("space-z"))).rejects.toThrow(
			"project_space_scope_not_found",
		);
	});
});

describe("reading a remote for a Project record", () => {
	it.each([
		["git@example.test:team/garden.git", "example.test/team/garden"],
		["https://Example.test:2222/team/garden.git", "example.test:2222/team/garden"],
		["example.test/team/garden", "example.test/team/garden"],
		// An approved form keeps its port through a preview and apply.
		["example.test:2222/team/garden", "example.test:2222/team/garden"],
	])("reads %s as %s", (remote, form) => {
		expect(projectRecordRemoteForm(remote)).toBe(form);
	});

	it.each(["not a remote", "C:/work/garden", "example.test"])("refuses %s", (remote) => {
		expect(projectRecordRemoteForm(remote)).toBeNull();
	});
});

describe("the evidence for a first record of memories already in a Space", () => {
	it("reads the memberships of the Space the memories sit in", async () => {
		await enroll("orchard", [PROJECT_SPACE_RECORDS_FEATURE], ["space-a"]);
		const session = db
			.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
				VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
			.run().lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			active, visibility, scope_id, origin_device_id, project)
			VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 'shared', 'space-a', 'admin', 'garden')`).run(
			session,
		);

		const preview = await previewProjectRecord(db, target, garden("space-b"));

		// The admin's refile moves its memory out of A, so orchard, which saw it there, loses it.
		expect(preview.devices.map((d) => [d.device_id, d.access, d.memories])).toEqual([
			["orchard", "loses", 1],
			["studio", "gains", 1],
		]);
		expect(preview.unknown).toEqual([]);
	});
});

describe("writing a first record of memories already in a Space", () => {
	it("names that Space so its members read the change", async () => {
		await enroll("orchard", [PROJECT_SPACE_RECORDS_FEATURE], ["space-a"]);
		const session = db
			.prepare(`INSERT INTO sessions(started_at, project, metadata_json)
				VALUES ('now', 'garden', '{"project_name_source":"chosen"}')`)
			.run().lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			active, visibility, scope_id, origin_device_id, project)
			VALUES (?, 'discovery', 't', 'b', 'now', 'now', 1, 'shared', 'space-a', 'admin', 'garden')`).run(
			session,
		);

		const preview = await previewProjectRecord(db, target, garden("space-b"));
		expect(preview.source_scope_ids).toEqual(["space-a"]);
		expect(await confirm(preview)).toBe("recorded");

		expect(
			await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["space-a"] }),
		).toMatchObject([{ from_scope_id: null, source_scope_ids: ["space-a"] }]);
	});
});

describe("an approved form whose port is a scheme's default", () => {
	it.each([
		"example.test:443/team/garden",
		"example.test:80/team/garden",
		"example.test:2222/team/garden",
	])("keeps %s as entered", (form) => {
		expect(projectRecordRemoteForm(form)).toBe(form);
	});

	it.each([
		["git@example.test:team/garden.git", "example.test/team/garden"],
		["example.test:team/garden.git", "example.test/team/garden"],
	])("still reads the SCP remote %s as %s", (remote, form) => {
		expect(projectRecordRemoteForm(remote)).toBe(form);
	});
});
