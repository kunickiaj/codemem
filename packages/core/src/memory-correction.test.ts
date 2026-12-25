import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import * as attestation from "./coordinator-free-attestation.js";
import * as syncConfig from "./coordinator-sync-config.js";
import { seedEarlierProjectMove } from "./earlier-project-move-test-fixtures.js";
import { scanSecretsRetroactive } from "./maintenance/scan-secrets.js";
import { getMaintenanceJob } from "./maintenance-jobs.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { VECTOR_MODEL_MIGRATION_JOB } from "./vector-backfill-queue.js";

vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));
let store: MemoryStore;
let id: number;
beforeEach(() => {
	const deviceId = "device-local";
	vi.stubEnv("CODEMEM_DEVICE_ID", deviceId);
	store = new MemoryStore(":memory:", {
		runtimeSigningKey: { deviceId, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, deviceId);
	const session = store.startSession({ cwd: "/fixture", project: "fixture" });
	id = store.remember(session, "discovery", "Build", "Use oldtool.", 0.8, [], {
		visibility: "shared",
		narrative: "Use oldtool.",
		facts: ["Keep logs."],
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	store.close();
	vi.unstubAllEnvs();
});

it("refuses a copy without verified local creation", () => {
	const edit = draft();
	store.db.exec("DELETE FROM memory_copy_creations");
	expect(() => draft()).toThrow("memory not found");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
});

function draft() {
	const { body, revision, visibility, audience } = store.memoryCorrectionForUser(id);
	return {
		body,
		revision,
		visibility,
		audienceToken: audience?.token,
		start: 4,
		end: 11,
		replacement: "newtool",
	};
}

function pairDevice() {
	const pin = fingerprintPublicKey(CANONICAL_PUBLIC_KEY);
	store.db
		.prepare(`INSERT INTO sync_peers (peer_device_id,public_key,pinned_fingerprint,
		explicit_pairing_fingerprint,created_at) VALUES ('peer-a',?,?,?,?)`)
		.run(CANONICAL_PUBLIC_KEY, pin, pin, new Date().toISOString());
}

it("shows a new pairing as a potential recipient without attesting the store", () => {
	pairDevice();
	vi.spyOn(attestation, "readCoordinatorFreeStatus").mockReturnValue("unattested");
	const attest = vi.spyOn(attestation, "attestCoordinatorFree");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1, held: false });
	expect(attest).not.toHaveBeenCalled();
});

it("shows potential pairs separately from standalone sync eligibility", () => {
	pairDevice();
	const status = vi.spyOn(attestation, "readCoordinatorFreeStatus").mockReturnValue("managed");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1, held: true });
	const edit = draft();
	status.mockReturnValue("standalone");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1, held: false });
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("requires the reviewed direct pairings even when the device count is unchanged", () => {
	pairDevice();
	const preview = store.memoryCorrectionForUser(id);
	expect(preview.audience).toMatchObject({ space: null, devices: 1 });
	expect(JSON.stringify(preview)).not.toContain("peer-a");
	const edit = draft();
	expect(() => store.memoryCorrectionForUser(id, { ...edit, audienceToken: undefined })).toThrow(
		"stale memory",
	);
	store.db.exec("UPDATE sync_peers SET peer_device_id='peer-b'");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
	expect(store.memoryCorrectionForUser(id)).toMatchObject({ history: [], revision: edit.revision });
});

async function sharedSpace() {
	store.db.exec(`INSERT INTO replication_scopes
		(scope_id,label,kind,authority_type,coordinator_id,group_id,created_at,updated_at)
		VALUES ('space-a','Garden','team','coordinator','server','group-a','now','now');
		INSERT INTO scope_memberships(scope_id,device_id,updated_at)
		VALUES ('space-a','device-local','now'),('space-a','peer-a','now')`);
	await refreshTestScopeRows(store.db, {}, { now: new Date() });
	store.db.prepare("UPDATE memory_items SET scope_id='space-a' WHERE id=?").run(id);
}

it("uses the session project for peer filters after an earlier version moved it", async () => {
	await sharedSpace();
	store.db.exec(`INSERT INTO sync_peers(peer_device_id,projects_include_json,created_at)
		VALUES('peer-a','["new-project"]','now')`);
	seedEarlierProjectMove(store.db, id, "new-project");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1 });
});

it("leaves out a device whose filter excludes the memory's own project when its session names none", async () => {
	await sharedSpace();
	store.db.exec(`INSERT INTO sync_peers(peer_device_id,projects_exclude_json,created_at)
		VALUES('peer-a','["garden"]','now')`);
	store.db.exec("UPDATE sessions SET project=NULL; UPDATE memory_items SET project='orchard'");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1 });
	store.db.exec("UPDATE memory_items SET project='garden'");
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 0 });
});

it("requires fresh review after an earlier version's move even with the same audience count", async () => {
	await sharedSpace();
	const edit = draft();
	seedEarlierProjectMove(store.db, id, "new-project");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("keeps the reviewed audience when a project change is refused", async () => {
	await sharedSpace();
	store.db.exec(`INSERT INTO sync_peers(peer_device_id,projects_include_json,created_at)
		VALUES('peer-a','["fixture"]','now')`);
	const edit = draft();
	const { audience } = store.memoryCorrectionForUser(id);
	expect(() => store.moveMemoryProjectForUser(id, "new-project")).toThrow(
		expect.objectContaining({ code: "project_change_unavailable" }),
	);
	expect(store.memoryCorrectionForUser(id).audience).toEqual(audience);
	expect(store.memoryCorrectionForUser(id, edit).revision).toBe(edit.revision + 1);
	expect(store.memoryCorrectionForUser(id).audience).toEqual(audience);
});

it("keeps confirmed membership between daemon ticks but expires the review after three intervals", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await sharedSpace();
	vi.setSystemTime(Date.now() + 90_000);
	const edit = draft();
	expect(store.memoryCorrectionForUser(id, edit).revision).toBe(edit.revision + 1);
	const next = draft();
	vi.setSystemTime(Date.now() + 271_000);
	expect(() => store.memoryCorrectionForUser(id, next)).toThrow("memory not found");
});

it("shows held Space sync when project records are unconfirmed", async () => {
	await sharedSpace();
	const edit = draft();
	const configured = syncConfig.readCoordinatorSyncConfig({
		sync_coordinator_url: "https://example.org",
		sync_coordinator_group: "group-a",
	});
	vi.spyOn(syncConfig, "readCoordinatorSyncConfig").mockReturnValue(configured);
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 1, held: true });
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it.each(["local", "manual", "invite"])(
	"preserves %s corrections without implying sync and binds the scope",
	(authority) => {
		const scopeId = authority === "local" ? "legacy-shared-review" : "non-sending";
		store.db
			.prepare(`INSERT OR IGNORE INTO replication_scopes
		(scope_id,label,authority_type,created_at,updated_at) VALUES (?,'Review',?,'now','now')`)
			.run(scopeId, authority);
		store.db
			.prepare(`INSERT INTO scope_memberships(scope_id,device_id,updated_at)
		VALUES (?,'device-local','now'),(?,'peer-a','now')`)
			.run(scopeId, scopeId);
		store.db.prepare("UPDATE memory_items SET scope_id=? WHERE id=?").run(scopeId, id);
		expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ devices: 0, held: true });
		expect(store.memoryCorrectionForUser(id, draft()).history).toHaveLength(1);
		const edit = { ...draft(), replacement: "third" };
		store.db.prepare("UPDATE memory_items SET scope_id='local-default' WHERE id=?").run(id);
		expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
	},
);

it("does not treat a coordinator row using the default ID as direct sharing", () => {
	store.db.exec(`INSERT OR REPLACE INTO replication_scopes
		(scope_id,label,authority_type,created_at,updated_at)
		VALUES ('local-default','Reserved','coordinator','now','now')`);
	expect(() => draft()).toThrow("memory not found");
});

it("binds the reviewed manual membership even if the scope does not send", () => {
	store.db.exec(`INSERT INTO replication_scopes
		(scope_id,label,authority_type,created_at,updated_at)
		VALUES ('scope-manual','Review','manual','now','now');
		INSERT INTO scope_memberships(scope_id,device_id,updated_at)
		VALUES ('scope-manual','device-local','now');
		UPDATE memory_items SET scope_id='scope-manual'`);
	const edit = draft();
	store.db.exec("UPDATE scope_memberships SET membership_epoch=membership_epoch+1");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("shows the verified Space without member identifiers and saves under unchanged access", async () => {
	await sharedSpace();
	const preview = store.memoryCorrectionForUser(id);
	expect(preview.audience).toMatchObject({ space: "Garden", devices: 1 });
	expect(JSON.stringify(preview)).not.toContain("peer-a");
	expect(store.memoryCorrectionForUser(id, draft()).revision).toBe(preview.revision + 1);
});

it("requires fresh review after one verified device replaces another", async () => {
	await sharedSpace();
	const edit = draft();
	store.db.exec("UPDATE scope_memberships SET device_id='peer-b' WHERE device_id='peer-a'");
	await refreshTestScopeRows(store.db, {}, { now: new Date() });
	expect(store.memoryCorrectionForUser(id).audience).toMatchObject({ space: "Garden", devices: 1 });
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("withholds the preview when an active member loses its proof", async () => {
	await sharedSpace();
	store.db.exec("DELETE FROM scope_membership_authorization_evidence WHERE device_id='peer-a'");
	expect(() => draft()).toThrow("memory not found");
});

it.each([
	["scope", "UPDATE memory_items SET scope_id='local-default'"],
	["recipient", "UPDATE scope_memberships SET status='revoked' WHERE device_id='peer-a'"],
	["owner", "UPDATE scope_memberships SET status='revoked' WHERE device_id='device-local'"],
	["freshness", "UPDATE scope_membership_cache_state SET last_success_at='2000-01-01'"],
	["failed refresh", "UPDATE scope_membership_cache_state SET last_error='failed'"],
	["missing confirmation", "DELETE FROM scope_membership_cache_state"],
])("rejects changed Space %s before writing history or a revision", async (_, sql) => {
	await sharedSpace();
	const edit = draft();
	store.db.exec(sql);
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow(/stale memory|memory not found/);
	expect(store.db.prepare("SELECT rev FROM memory_items WHERE id=?").pluck().get(id)).toBe(
		edit.revision,
	);
	expect(store.db.prepare("SELECT * FROM local_memory_corrections").all()).toEqual([]);
});

it("filters both sides of history on reads and saves under new scanner rules", () => {
	store.memoryCorrectionForUser(id, draft());
	store.memoryCorrectionForUser(id, { ...draft(), replacement: "safeone" });
	store.scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /newtool/g }] });
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
	const saved = store.memoryCorrectionForUser(id, { ...draft(), replacement: "safetwo" });
	expect(saved.history).toHaveLength(1);
	expect(saved.history[0]?.before).toContain("safeone");
});

it.each([undefined, 1])(
	"clears older history without revising the live memory (maxRowBytes: %s)",
	(maxRowBytes) => {
		for (let index = 0; index < 12; index++) {
			store.memoryCorrectionForUser(id, { ...draft(), replacement: `tool00${index % 10}` });
		}
		const scanner = new SecretScanner({ rules: [{ kind: "fixture", pattern: /oldtool/g }] });
		const sweep = (dryRun: boolean) =>
			scanSecretsRetroactive(store.db, { scanner, dryRun, maxRowBytes });
		const prior = draft();
		const ops = () => store.db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
		const before = ops();
		const preview = sweep(true);
		expect(preview).toMatchObject({ updated: 1, detections: [{ kind: "fixture", count: 1 }] });
		if (maxRowBytes === 1)
			expect(preview).toMatchObject({ skippedOversized: 1, samples: [{ redactedTitle: null }] });
		expect(store.memoryCorrectionForUser(id).history).toHaveLength(10);
		expect(sweep(false)).toMatchObject({ updated: 1, unpropagatedRedactions: [] });
		expect(store.memoryCorrectionForUser(id).history).toEqual([]);
		expect(draft()).toEqual(prior);
		expect(ops()).toBe(before);
		expect(sweep(false).updated).toBe(0);
	},
);

it("persists a fresh semantic repair even when the initial embedding is pending", () => {
	const job = () => getMaintenanceJob(store.db, VECTOR_MODEL_MIGRATION_JOB)?.metadata;
	const previous = Number(job()?.queue_revision ?? 0);
	store.memoryCorrectionForUser(id, draft());
	expect(Number(job()?.queue_revision)).toBeGreaterThan(previous);
	expect(job()?.pending_upsert_memory_ids).toContain(id);
});

it("treats invalid structured facts as an unavailable memory", () => {
	store.db.prepare("UPDATE memory_items SET facts='invalid' WHERE id=?").run(id);
	expect(() => draft()).toThrow("memory not found");
});

it("corrects a selected passage and retains independent facts, searchability and local history", () => {
	const edit = draft();
	expect(edit.visibility).toBe("shared");
	const result = store.memoryCorrectionForUser(id, edit);
	expect(result.body).toBe("Use newtool.\n- Keep logs.");
	expect(result.revision).toBe(edit.revision + 1);
	expect(result.history).toEqual([
		{ before: edit.body, after: result.body, changedAt: expect.any(String) },
	]);
	expect(store.get(id)).toMatchObject({ body_text: result.body });
	const search = store.db.prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH ?");
	expect(search.all("oldtool")).toHaveLength(0);
	expect(search.all("newtool")).toHaveLength(1);
	expect(
		store.db
			.prepare("SELECT 1 FROM replication_ops WHERE clock_rev=? AND op_type='upsert'")
			.get(result.revision),
	).toBeTruthy();
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
});

it("keeps private edits private and clears history on forget", () => {
	store.updateMemoryVisibilityForUser(id, "private");
	expect(store.memoryCorrectionForUser(id, draft()).visibility).toBe("private");
	expect(store.forgetForUser(id)).toBe(true);
	expect(store.db.prepare("SELECT * FROM local_memory_corrections").all()).toHaveLength(0);
	expect(() => draft()).toThrow("memory not found");
});

it("keeps consecutive edits but drops the history on a separate redaction", () => {
	store.memoryCorrectionForUser(id, draft());
	const next = store.memoryCorrectionForUser(id, { ...draft(), replacement: "latest" });
	expect(next.history.map((entry) => entry.after)).toEqual([
		next.body,
		"Use newtool.\n- Keep logs.",
	]);
	store.db.prepare("UPDATE memory_items SET body_text='redacted' WHERE id=?").run(id);
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
});

it("rejects a stale preview after sharing changes", () => {
	const edit = draft();
	store.updateMemoryVisibilityForUser(id, "private");
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("stale memory");
	expect(store.memoryCorrectionForUser(id).history).toEqual([]);
});

it.each(["canMutateMemory", "memoryOwnedBySelf"] as const)(
	"requires %s for both reads and commits",
	(method) => {
		const edit = draft();
		vi.spyOn(store, method).mockReturnValue(false);
		expect(() => draft()).toThrow("memory not found");
		expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("memory not found");
	},
);

it("rolls back history and content together if replication fails", () => {
	const edit = draft();
	store.db.exec(`CREATE TRIGGER refuse_op BEFORE INSERT ON replication_ops
		BEGIN SELECT RAISE(ABORT,'op failed'); END;`);
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("op failed");
	expect(store.memoryCorrectionForUser(id)).toMatchObject({ body: edit.body, history: [] });
});

it.each([
	{ start: -1 },
	{ end: 999 },
	{ end: 4 },
	{ replacement: " " },
	{ replacement: "oldtool" },
	{ replacement: "\ud800" },
])("rejects invalid selection or replacement %j", (change) => {
	const edit = { ...draft(), ...change };
	expect(() => store.memoryCorrectionForUser(id, edit)).toThrow("invalid correction");
});
