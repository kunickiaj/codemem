import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createBetterSqliteCoordinatorApp } from "./better-sqlite-coordinator-runtime.js";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import { SOURCE_ATTACHMENT_FEATURE } from "./coordinator-source-attachment-sql.js";
import {
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	readLegacySourceHistoryState,
} from "./legacy-source-history-store.js";
import { readOpaqueProjectAssignment } from "./opaque-project-assignment.js";
import {
	cancelExpiredSpaceAttempt,
	filteredOutMembers,
	moveSpaceProject,
	planSpaceProjects,
	type SpaceMigrationOptions,
} from "./space-migration-admin.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const coordinatorUrl = "https://coordinator.example.test";
const groupId = "home-group";
const space = "home-space";
const adminSecret = "fixture-admin-secret";
let directory: string;
let coordinator: BetterSqliteCoordinatorStore;
let app: ReturnType<typeof createBetterSqliteCoordinatorApp>;
let db: Database.Database;
let adminId: string;
let backend: DeviceRemovalBackend;

const requestExecutor: RequestJsonExecutor = async (method, url, opts) => {
	const response = await app.request(
		new Request(url, { method, headers: opts?.headers, body: opts?.bodyBytes }),
	);
	const text = await response.text();
	return [response.status, text ? (JSON.parse(text) as Record<string, unknown>) : null];
};

async function enroll(deviceId: string, publicKey: string) {
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("fixture key id missing");
	coordinator.db
		.prepare(`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, key_id, created_at)
			VALUES (?, ?, ?, ?, ?, 'seed')`)
		.run(groupId, deviceId, publicKey, fingerprintPublicKey(publicKey), keyId);
	coordinator.db
		.prepare(`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
			VALUES (?, ?, 1, 'seed')`)
		.run(space, deviceId);
	coordinator.db
		.prepare(`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
			VALUES (?, ?, '[]', 'seed', '2099-01-01T00:00:00Z', ?)`)
		.run(groupId, deviceId, JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }));
	return { deviceId, keyId };
}

async function otherDevice(deviceId: string) {
	const { publicKey } = generateKeyPairSync("ed25519");
	const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
	const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
	return enroll(deviceId, `ssh-ed25519 ${wire.toString("base64")}`);
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "space-migration-admin-"));
	const coordinatorPath = join(directory, "coordinator.sqlite");
	coordinator = new BetterSqliteCoordinatorStore(coordinatorPath);
	app = createBetterSqliteCoordinatorApp({
		dbPath: coordinatorPath,
		sourceAttachmentAck: true,
		sourceAttachmentAdmin: true,
		runtime: { adminSecret: () => adminSecret, now: () => new Date().toISOString() },
	});
	backend = {
		all: async ({ sql, values, read }) =>
			read
				? { results: coordinator.db.prepare(sql).all(...values) }
				: { meta: coordinator.db.prepare(sql).run(...values) },
		batch: async (statements) =>
			coordinator.db
				.transaction(() =>
					statements.map((s) => coordinator.db.prepare(s.sql)[s.read ? "all" : "run"](...s.values)),
				)
				.immediate()
				.map((value) => (Array.isArray(value) ? { results: value } : { meta: value })),
	};
	coordinator.db
		.prepare("INSERT INTO groups(group_id, created_at) VALUES (?, 'seed')")
		.run(groupId);
	coordinator.db
		.prepare(`INSERT INTO coordinator_scopes(scope_id, label, group_id, kind, authority_type,
			coordinator_id, membership_epoch, created_at, updated_at)
			VALUES (?, 'Home', ?, 'team', 'coordinator', ?, 1, 'seed', 'seed')`)
		.run(space, groupId, coordinatorUrl);
	db = new Database(join(directory, "admin.sqlite"));
	initTestSchema(db);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	const keysDir = join(directory, "keys");
	[adminId] = ensureDeviceIdentity(db, { keysDir });
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("fixture public key missing");
	await enroll(adminId, publicKey);
});

afterEach(async () => {
	db.close();
	await coordinator.close();
	rmSync(directory, { recursive: true, force: true });
});

function options(overrides: Partial<SpaceMigrationOptions> = {}): SpaceMigrationOptions {
	return {
		db,
		dbPath: db.name,
		keysDir: join(directory, "keys"),
		deviceId: adminId,
		config: {
			syncCoordinatorUrl: coordinatorUrl,
			syncCoordinatorAdminSecret: adminSecret,
			syncCoordinatorTimeoutS: 3,
		},
		groupId,
		sourceScopeId: space,
		requestExecutor,
		waitMs: 0,
		pollMs: 0,
		sleep: async () => {},
		...overrides,
	};
}

function memberships(scopeId: string) {
	return coordinator.db
		.prepare(
			"SELECT device_id FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
		)
		.pluck()
		.all(scopeId);
}

function acknowledge(device: { deviceId: string; keyId: string }, projectName: string) {
	const key = readOpaqueProjectAssignment(db, { groupId, sourceScopeId: space, projectName })?.key;
	if (!key) throw new Error("fixture assignment missing");
	return new SourceAttachmentOperations(backend).acknowledgeDrained(key, {
		...device,
		sourceGeneration: 1,
	});
}

function addMemory(project: string | null, visibility = "shared") {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES ('2026-05-24', ?)")
		.run(project);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		scope_id, visibility, rev) VALUES (?, 'discovery', 't', 'b', 'x', 'x', ?, ?, 1)`).run(
		session.lastInsertRowid,
		space,
		visibility,
	);
}

it("groups a Space's shared history by stored Project name, with Unassigned separate", () => {
	addMemory("chores");
	addMemory(" chores ");
	addMemory("garden");
	addMemory(null);
	addMemory("chores", "private");
	expect(planSpaceProjects(db, space)).toEqual([
		{ projectName: null, rows: 1 },
		{ projectName: "chores", rows: 2 },
		{ projectName: "garden", rows: 1 },
	]);
});

it("leaves out only the members this device's sync filters already keep from a Project", () => {
	insertTestPeer(db, "work");
	db.prepare("UPDATE sync_peers SET projects_include_json = ? WHERE peer_device_id = 'work'").run(
		JSON.stringify(["codemem"]),
	);
	const members = [adminId, "work", "nas"];
	expect(filteredOutMembers(db, members, { deviceId: adminId, projectName: "garden" })).toEqual([
		"work",
	]);
	expect(filteredOutMembers(db, members, { deviceId: adminId, projectName: "codemem" })).toEqual(
		[],
	);
	expect(filteredOutMembers(db, members, { deviceId: adminId, projectName: null })).toEqual([
		"work",
	]);
});

it("creates the Project with the Space's members, minus a filtered-out device, once everyone acknowledges", async () => {
	const nas = await otherDevice("nas");
	const work = await otherDevice("work");
	insertTestPeer(db, "work");
	db.prepare("UPDATE sync_peers SET projects_include_json = ? WHERE peer_device_id = 'work'").run(
		JSON.stringify(["codemem"]),
	);
	let polls = 0;
	const result = await moveSpaceProject(
		options({
			waitMs: 60_000,
			sleep: async () => {
				polls++;
				// The other devices' daemons acknowledge while the admin waits.
				await acknowledge(nas, "chores");
				await acknowledge(work, "chores");
			},
		}),
		"chores",
	);

	expect(result).toMatchObject({
		kind: "moved",
		recipients: [adminId, "nas"].toSorted(),
		excluded: ["work"],
		repaired: 0,
	});
	expect(polls).toBe(1);
	const key = readOpaqueProjectAssignment(db, {
		groupId,
		sourceScopeId: space,
		projectName: "chores",
	})?.key;
	expect(key && memberships(key.destinationScopeId)).toEqual([adminId, "nas"].toSorted());
	expect(readLegacySourceHistoryState(db, space)).toMatchObject({ kind: "installed" });
	expect(await moveSpaceProject(options(), "chores")).toEqual({ kind: "already_moved" });
});

it("refuses the commit when a device's filters change while the move waits", async () => {
	const nas = await otherDevice("nas");
	insertTestPeer(db, "nas");
	const result = await moveSpaceProject(
		options({
			waitMs: 60_000,
			sleep: async () => {
				// The admin starts keeping this Project from nas before nas acknowledges.
				db.prepare(
					"UPDATE sync_peers SET projects_include_json = ? WHERE peer_device_id = 'nas'",
				).run(JSON.stringify(["codemem"]));
				await acknowledge(nas, "chores");
			},
		}),
		"chores",
	);

	expect(result).toEqual({ kind: "refused", reason: "project_filters_changed" });
	const key = readOpaqueProjectAssignment(db, {
		groupId,
		sourceScopeId: space,
		projectName: "chores",
	})?.key;
	expect(key && memberships(key.destinationScopeId)).toEqual([]);
});

it("reports a device that has not acknowledged and cancels the attempt once it expires", async () => {
	await otherDevice("tablet");
	const result = await moveSpaceProject(options(), "garden");
	expect(result).toEqual({ kind: "waiting_for_devices", reason: "missing_acknowledgments" });
	expect(readLegacySourceHistoryState(db, space)).toMatchObject({ kind: "prepared" });

	expect(await cancelExpiredSpaceAttempt(options(), "garden")).toBe(false);
	coordinator.db.exec("UPDATE coordinator_source_attachment_attempts SET expires_at_ms = 0");
	expect(await cancelExpiredSpaceAttempt(options(), "garden")).toBe(true);
	expect(readLegacySourceHistoryState(db, space)).toMatchObject({ kind: "installed" });
});

it("resumes the attempt it already prepared once the waiting device confirms", async () => {
	const tablet = await otherDevice("tablet");
	expect(await moveSpaceProject(options(), "garden")).toEqual({
		kind: "waiting_for_devices",
		reason: "missing_acknowledgments",
	});
	expect(await acknowledge(tablet, "garden")).toEqual({ kind: "acknowledged" });

	expect(await moveSpaceProject(options(), "garden")).toMatchObject({
		kind: "moved",
		recipients: [adminId, "tablet"].toSorted(),
	});
	expect(
		coordinator.db
			.prepare("SELECT count(*) FROM coordinator_source_attachment_attempts")
			.pluck()
			.get(),
	).toBe(1);
});

/** Answers the first `times` commit requests with the coordinator's 429, then passes requests on. */
function rateLimitedCommits(times: number, retryAfterS: number | null): RequestJsonExecutor {
	let left = times;
	return async (method, url, opts) => {
		const body = opts?.bodyBytes ? JSON.parse(Buffer.from(opts.bodyBytes).toString("utf8")) : null;
		if (body?.action === "commit" && left > 0) {
			left--;
			return [
				429,
				{ error: "rate_limited", ...(retryAfterS !== null && { retry_after_s: retryAfterS }) },
			];
		}
		return requestExecutor(method, url, opts);
	};
}

/** A clock that only the move's own waits advance. */
function fakeClock() {
	let at = 0;
	const waits: number[] = [];
	return {
		waits,
		now: () => at,
		sleep: async (ms: number) => {
			waits.push(ms);
			at += ms;
		},
	};
}

it("waits out the coordinator's rate limit before committing", async () => {
	const clock = fakeClock();
	const result = await moveSpaceProject(
		options({
			requestExecutor: rateLimitedCommits(2, 7),
			waitMs: 60_000,
			pollMs: 10_000,
			...clock,
		}),
		"garden",
	);

	expect(result).toMatchObject({ kind: "moved", recipients: [adminId] });
	expect(clock.waits).toEqual([7_000, 7_000]);
});

it("waits the poll interval for a 429 without a retry time", async () => {
	const clock = fakeClock();
	const result = await moveSpaceProject(
		options({
			requestExecutor: rateLimitedCommits(1, null),
			waitMs: 60_000,
			pollMs: 10_000,
			...clock,
		}),
		"garden",
	);

	expect(result).toMatchObject({ kind: "moved" });
	expect(clock.waits).toEqual([10_000]);
});

it("stops waiting like any other timeout when the rate limit outlasts the wait", async () => {
	const clock = fakeClock();
	const result = await moveSpaceProject(
		options({
			requestExecutor: rateLimitedCommits(Number.POSITIVE_INFINITY, 30),
			waitMs: 60_000,
			pollMs: 10_000,
			...clock,
		}),
		"garden",
	);

	expect(result).toEqual({ kind: "waiting_for_devices", reason: "rate_limited" });
	expect(clock.waits).toEqual([30_000, 30_000]);
	expect(readLegacySourceHistoryState(db, space)).toMatchObject({ kind: "prepared" });
	expect(await moveSpaceProject(options(), "garden")).toMatchObject({ kind: "moved" });
});

it("refuses when a device joins between the previews and its filters were never checked", async () => {
	await otherDevice("work");
	insertTestPeer(db, "work");
	insertTestPeer(db, "late");
	db.prepare(
		"UPDATE sync_peers SET projects_include_json = ? WHERE peer_device_id IN ('work', 'late')",
	).run(JSON.stringify(["codemem"]));
	let previews = 0;
	const joining: RequestJsonExecutor = async (method, url, opts) => {
		const body = JSON.parse(Buffer.from(opts?.bodyBytes ?? []).toString() || "{}");
		if (body.action === "preview" && ++previews === 1) {
			const response = await requestExecutor(method, url, opts);
			await otherDevice("late");
			return response;
		}
		return requestExecutor(method, url, opts);
	};

	expect(await moveSpaceProject(options({ requestExecutor: joining }), "garden")).toEqual({
		kind: "refused",
		reason: "space_roster_changed",
	});
	expect(
		coordinator.db
			.prepare("SELECT count(*) FROM coordinator_source_attachment_attempts")
			.pluck()
			.get(),
	).toBe(0);
});

it("refuses before writing anything without the admin credential or an HTTPS coordinator", async () => {
	const config = { syncCoordinatorTimeoutS: 3 };
	await expect(
		moveSpaceProject(
			options({
				config: { ...config, syncCoordinatorUrl: coordinatorUrl, syncCoordinatorAdminSecret: "" },
			}),
			"garden",
		),
	).rejects.toThrow("space_migration_requires_admin_secret");
	await expect(
		moveSpaceProject(
			options({
				config: {
					...config,
					syncCoordinatorUrl: "http://coordinator.example.test",
					syncCoordinatorAdminSecret: adminSecret,
				},
			}),
			"garden",
		),
	).rejects.toThrow("space_migration_requires_https");
	expect(
		coordinator.db
			.prepare("SELECT count(*) FROM coordinator_source_attachment_attempts")
			.pluck()
			.get(),
	).toBe(0);
});
