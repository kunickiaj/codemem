/* ADR 0009 Decisions 6 and 8: a first record notifies the Space its memories already sit in. The
 * admin writes it through the coordinator, and two devices in that Space read the change. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import { toJson } from "./db.js";
import { localReadContext } from "./local-read-context.js";
import { applyConfirmedProjectRecord, previewProjectRecord } from "./project-record-admin.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { applyProjectSpaceRefiles } from "./project-space-refile.js";
import { applyProjectSpaceRemovals } from "./project-space-send.js";
import { authorityId } from "./scope-membership-cache.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

const ORIGIN = "https://coordinator.example.test";
const GROUP = "group-a";
const SECRET = "test-secret";
const SPACE_A = "space-a";
const SPACE_B = "space-b";
const STAMP = "2026-12-19T00:00:00.000Z";
const CHOSEN = toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" });
const admin = { remoteUrl: ORIGIN, adminSecret: SECRET, groupId: GROUP };

let dir: string;
let store: BetterSqliteCoordinatorStore;
let app: ReturnType<typeof createCoordinatorApp>;
let dbs: Array<InstanceType<typeof Database>>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-record-sources-"));
	dbs = [];
	store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(store, "close").mockResolvedValue();
	app = createCoordinatorApp({
		storeFactory: () => store,
		// Signature checks are covered by the shared authorizer. This seam keeps requests in-process.
		requestVerifier: async () => true,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
	});
	vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		app.request(new Request(input, init)),
	);
	await store.createGroup(GROUP);
	for (const scopeId of [SPACE_A, SPACE_B])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
	await enroll("admin", [SPACE_A, SPACE_B]);
	await enroll("dev-author", [SPACE_A]);
	await enroll("dev-member", [SPACE_A]);
	const path = join(dir, "config.json");
	writeFileSync(
		path,
		JSON.stringify({ sync_coordinator_url: ORIGIN, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", path);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	for (const db of dbs) db.close();
	rmSync(dir, { recursive: true, force: true });
});

async function enroll(deviceId: string, scopeIds: string[]): Promise<void> {
	await store.enrollDevice(GROUP, { deviceId, fingerprint: deviceId, publicKey: deviceId });
	await store.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});
	for (const scopeId of scopeIds)
		await store.grantScopeMembership({
			scopeId,
			deviceId,
			effectId: `grant:${scopeId}:${deviceId}`,
			membershipEpoch: 1,
		});
}

/** A device's store, in Space A only, holding one memory of `garden` there written by `author`. */
async function deviceWithMemory(deviceId: string, author: string) {
	const db = new Database(":memory:");
	dbs.push(db);
	initTestSchema(db);
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, 'fp', ?)",
	).run(deviceId, CANONICAL_PUBLIC_KEY, STAMP);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
		SPACE_A,
		SPACE_A,
		GROUP,
		STAMP,
		STAMP,
	);
	db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
		updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(SPACE_A, deviceId, STAMP);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, `keys-${deviceId}`) });
	const sessionId = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '/work/garden', 'garden', 'user', 'test', ?)`)
		.run(STAMP, CHOSEN).lastInsertRowid;
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id, project, metadata_json)
		VALUES (?, 'discovery', 'garden note', 'body', ?, ?, 'key:garden', 1, 1, 'shared', ?, ?,
			'garden', '{}')`).run(sessionId, STAMP, STAMP, SPACE_A, author);
	return db;
}

/** Reads this device's records and changes from the coordinator, as a sync pass would. */
async function readRecords(db: InstanceType<typeof Database>, deviceId: string) {
	return refreshProjectSpaceCache(
		db,
		{ coordinatorId: authorityId(ORIGIN), groupId: GROUP },
		async ({ afterRevision, nonce }) => {
			const response = await app.request(
				`${ORIGIN}/v1/project-spaces?group_id=${GROUP}&after_revision=${afterRevision}`,
				{
					headers: {
						"X-Opencode-Device": deviceId,
						"X-Opencode-Signature": "v2:test-signature",
						"X-Opencode-Timestamp": String(Math.floor(Date.now() / 1000)),
						"X-Opencode-Nonce": nonce,
					},
				},
			);
			return response.json();
		},
	);
}

const scopeOf = (db: InstanceType<typeof Database>) =>
	db.prepare("SELECT scope_id FROM memory_items WHERE active = 1").pluck().all();

describe("a first record for a Project whose memories sit in another Space", () => {
	it("moves an author only in that Space to Local only, and its other members drop their copies", async () => {
		const adminDb = await deviceWithMemory("admin", "dev-author");
		const author = await deviceWithMemory("dev-author", "dev-author");
		const member = await deviceWithMemory("dev-member", "dev-author");

		const proposal = { projectName: "garden", scopeId: SPACE_B, approvedRemotes: [] };
		const preview = await previewProjectRecord(adminDb, admin, proposal, () =>
			localReadContext(adminDb),
		);
		expect(preview.source_scope_ids).toEqual([SPACE_A]);
		expect(
			await applyConfirmedProjectRecord(adminDb, admin, {
				proposal,
				expectedRevision: null,
				sourceScopeIds: preview.source_scope_ids,
				reviewDigest: preview.review_digest,
			}),
		).toBe("recorded");

		expect(await readRecords(author, "dev-author")).toMatchObject({ status: "refreshed" });
		expect(applyProjectSpaceRefiles(author)).toHaveLength(1);
		expect(scopeOf(author)).toEqual(["local-default"]);

		expect(await readRecords(member, "dev-member")).toMatchObject({ status: "refreshed" });
		expect(applyProjectSpaceRemovals(member)).toHaveLength(1);
		expect(scopeOf(member)).toEqual([]);
	});
});
