/* Removing a folder mapping over HTTP: what it refuses, what it answers, and that neither writes
 * anything or wakes an access policy. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDeviceIdentity, MemoryStore, readCoordinatorSyncConfig } from "@codemem/core";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "../../../core/src/earlier-project-mapping-test-fixtures.js";
import { installRecipientAccessChangeGate, syncRoutes } from "./sync.js";

const PATH = "/api/sync/sharing-domains/project-mappings";
const NOW = "2026-12-23T00:00:00.000Z";
const ALPHA = "https://git.example.invalid/site/alpha.git";
const BETA = "https://git.example.invalid/site/beta.git";
const REFUSAL = {
	code: "project_mapping_change_unavailable",
	error:
		"Space change unavailable: codemem can't confirm that the same devices would keep receiving this folder's memories. Nothing changed.",
};

let dir: string;
let store: MemoryStore;
let app: Hono;
let adminSecret: string;
let alpha: number;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-mapping-refusal-"));
	const keysDir = join(dir, "keys");
	vi.stubEnv("CODEMEM_KEYS_DIR", keysDir);
	store = new MemoryStore(join(dir, "mem.sqlite"));
	const [deviceId] = ensureDeviceIdentity(store.db, { keysDir });
	store.adoptEnsuredDeviceIdentity(deviceId);
	for (const scope of ["team", "other-team"])
		store.db
			.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				membership_epoch, status, created_at, updated_at)
				VALUES (?, ?, 'team', 'manual', 1, 'active', ?, ?)`)
			.run(scope, scope, NOW, NOW);
	for (const scope of ["team", "other-team"])
		store.db
			.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
			.run(scope, deviceId, NOW);
	// Alpha's folder is in Team, with the source Team setup gives it, and its policy ran just now.
	alpha = seedEarlierProjectMapping(store.db, {
		workspaceIdentity: ALPHA,
		projectPattern: "Alpha",
		scopeId: "team",
		priority: 5,
		source: "reviewed_team_setup",
	});
	for (const project of [ALPHA, BETA])
		store.db
			.prepare(`INSERT INTO recipient_policy_authority_states(canonical_project_identity,
				authority_state, generation, state_changed_at, last_attempt_at, created_at, updated_at)
				VALUES (?, 'active', 1, ?, ?, ?, ?)`)
			.run(project, NOW, NOW, NOW, NOW);
	addSession("/work/alpha", ALPHA, "team");
	adminSecret = "fixture-admin-secret";
	const readConfig = () =>
		readCoordinatorSyncConfig({
			sync_coordinator_url: "https://coord.example.test",
			sync_coordinator_groups: ["group-admin"],
			sync_coordinator_admin_secret: adminSecret,
		});
	app = new Hono();
	installRecipientAccessChangeGate(app, () => store, readConfig);
	app.route(
		"/",
		syncRoutes(() => store, undefined, { readCoordinatorConfig: readConfig }),
	);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

function addSession(cwd: string, gitRemote: string | null, scopeId: string): void {
	const session = store.db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json)
			VALUES (?, ?, 'Alpha', ?, '{}')`)
		.run(NOW, cwd, gitRemote).lastInsertRowid;
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			visibility, active, metadata_json, project, scope_id, origin_device_id)
			VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', 1, '{}', 'Alpha', ?, ?)`)
		.run(session, NOW, NOW, scopeId, store.deviceId);
}

/** Sends the request and expects every stored byte, and so every policy's last run, to stay. */
async function send(method: string, path: string, body?: unknown) {
	const before = store.db.serialize();
	const response = await app.request(path, {
		method,
		...(body !== undefined && {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	});
	expect(store.db.serialize().equals(before)).toBe(true);
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const remove = (id: number) => send("DELETE", `${PATH}/${id}`);

it("refuses to remove a stored mapping, whatever the request confirms", async () => {
	expect(await remove(alpha)).toEqual({ status: 409, body: REFUSAL });
	const confirmed = { confirmed_guardrail_tokens: ["psg_stale"] };
	expect(await send("DELETE", `${PATH}/${alpha}`, confirmed)).toEqual({
		status: 409,
		body: REFUSAL,
	});
});

it("answers that a mapping is already gone", async () => {
	expect(await remove(alpha + 1)).toEqual({ status: 200, body: { ok: true, deleted: false } });
});

it("denies removing a mapping whose Space this device can't write to", async () => {
	store.db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'team'").run();
	const denied = { status: 400, body: { error: "unauthorized_scope" } };
	expect(await remove(alpha)).toEqual(denied);
	expect(await remove(alpha + 1)).toMatchObject({ status: 200, body: { deleted: false } });
});

it("keeps the admin check ahead of both answers on another device", async () => {
	adminSecret = "";
	const denied = { status: 403, body: { error: "access_change_needs_admin_device" } };
	expect(await remove(alpha)).toEqual(denied);
	expect(await remove(alpha + 1)).toEqual(denied);
});
