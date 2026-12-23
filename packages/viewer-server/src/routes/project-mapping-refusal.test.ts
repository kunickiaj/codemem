/* The folder mapping requests over HTTP: which change they refuse, what they answer, and that
 * neither a refusal nor an answer writes anything or wakes an access policy. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDeviceIdentity, MemoryStore, readCoordinatorSyncConfig } from "@codemem/core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "../../../core/src/earlier-project-mapping-test-fixtures.js";
import { installRecipientAccessChangeGate, syncRoutes } from "./sync.js";

const PATH = "/api/sync/sharing-domains/project-mappings";
const NOW = "2026-12-23T00:00:00.000Z";
const ALPHA = "https://git.example.invalid/site/alpha.git";
const BETA = "https://git.example.invalid/site/beta.git";
const REFUSAL = {
	code: "project_mapping_change_unavailable",
	error:
		"Space change unavailable: codemem can't confirm that the same devices would keep receiving this folder's memories. No memories changed.",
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

function addSession(
	cwd: string | null,
	gitRemote: string | null,
	scopeId: string,
	workspaceId: string | null = null,
): void {
	const session = store.db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json)
			VALUES (?, ?, 'Alpha', ?, '{}')`)
		.run(NOW, cwd, gitRemote).lastInsertRowid;
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			visibility, active, metadata_json, project, scope_id, origin_device_id, workspace_id)
			VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', 1, '{}', 'Alpha', ?, ?, ?)`)
		.run(session, NOW, NOW, scopeId, store.deviceId, workspaceId);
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
const save = (mapping: unknown) => send("PUT", PATH, mapping);
const saveAll = (mappings: unknown[]) => send("PUT", `${PATH}/bulk`, { mappings });
const checkAll = (mappings: unknown[]) => send("POST", `${PATH}/bulk/check`, { mappings });
const remove = (id: number) => send("DELETE", `${PATH}/${id}`);

const STORED = {
	workspace_identity: ALPHA,
	project_pattern: "Alpha",
	scope_id: "team",
	priority: 5,
	source: "reviewed_team_setup",
};
const mapped = () => ({ id: alpha, ...STORED });

describe("a mapping that is already stored as requested", () => {
	it.each<[string, () => Record<string, unknown>]>([
		["without a source", () => ({ id: alpha, scope_id: "team" })],
		["with its source", mapped],
		["by its folder", () => ({ workspace_identity: ALPHA, scope_id: "team" })],
		["with an old confirmation", () => ({ ...mapped(), confirmed_guardrail_tokens: ["psg_old"] })],
	])("is answered from the stored row when it is sent %s", async (_sent, request) => {
		const saved = { ...mapped(), created_at: expect.any(String), updated_at: expect.any(String) };

		expect(await save(request())).toEqual({
			status: 200,
			body: {
				ok: true,
				mapping: { ...saved, guardrail_warnings: [] },
				guardrail_warnings: [],
			},
		});
		expect(await saveAll([request()])).toMatchObject({ status: 200, body: { mappings: [saved] } });
		expect(await checkAll([request()])).toEqual({
			status: 200,
			body: { ok: true, accepted: true, refusal: null, guardrail_warnings: [] },
		});
	});
});

const changes: Record<string, () => Record<string, unknown>> = {
	"a first Space": () => ({ workspace_identity: BETA, scope_id: "team" }),
	"a first Space on this device": () => ({ workspace_identity: BETA, scope_id: "local-default" }),
	"a broad pattern": () => ({ project_pattern: "/home/fixture-user/*", scope_id: "team" }),
	"another Space": () => ({ ...mapped(), scope_id: "other-team" }),
	"this device's own Space": () => ({ id: alpha, scope_id: "local-default" }),
	"another folder": () => ({ ...mapped(), workspace_identity: BETA }),
	"another priority": () => ({ ...mapped(), priority: 6 }),
	"another source": () => ({ ...mapped(), source: "user" }),
	"a mapping that is gone": () => ({ ...mapped(), id: alpha + 1 }),
};

describe("a request for a change", () => {
	it.each(Object.keys(changes))("is refused with one answer for %s", async (name) => {
		const change = changes[name]?.() ?? {};
		const tokens = { confirmed_guardrail_tokens: ["psg_stale"] };

		expect(await save(change)).toEqual({ status: 409, body: REFUSAL });
		expect(await save({ ...change, ...tokens })).toEqual({ status: 409, body: REFUSAL });
		for (const batch of [[change], [mapped(), change], [change, mapped()]]) {
			expect(await saveAll(batch)).toEqual({ status: 409, body: REFUSAL });
			expect(await checkAll(batch)).toEqual({
				status: 200,
				body: { ok: true, accepted: false, refusal: REFUSAL, guardrail_warnings: [] },
			});
		}
	});

	it("gets the same answer whatever else is stored, readable or not", async () => {
		const change = { workspace_identity: BETA, project_pattern: "Alpha", scope_id: "team" };
		const answers = [await save(change), await checkAll([change])];
		// Another folder with the name, in a Space this device can't read.
		addSession("/work/other/alpha", null, "hidden-space");
		expect([await save(change), await checkAll([change])]).toEqual(answers);
	});

	it("is refused for a removal, whatever it confirms", async () => {
		expect(await remove(alpha)).toEqual({ status: 409, body: REFUSAL });
		const confirmed = { confirmed_guardrail_tokens: ["psg_stale"] };
		expect(await send("DELETE", `${PATH}/${alpha}`, confirmed)).toEqual({
			status: 409,
			body: REFUSAL,
		});
	});
});

it("answers that a mapping is already gone", async () => {
	expect(await remove(alpha + 1)).toEqual({ status: 200, body: { ok: true, deleted: false } });
});

it.each([
	["an unknown Space", "gone", "scope_id gone is not an active Sharing domain"],
	["no Space", "", "scope_id must be a non-empty string"],
])("keeps the answer for %s, without warnings", async (_value, scopeId, error) => {
	const mapping = { workspace_identity: BETA, project_pattern: "Beta", scope_id: scopeId };
	for (const response of [
		await save(mapping),
		await saveAll([mapped(), mapping]),
		await checkAll([mapped(), mapping]),
	])
		expect(response).toEqual({ status: 400, body: { error } });
});

it("tells an earlier Viewer why a group with a folder without a stable identity can't be saved", async () => {
	const unmapped = { workspace_identity: "unmapped:abc123", scope_id: "team" };
	const refusal = {
		error: "unmapped_project_local_only",
		message:
			"Unmapped projects need a stable path, git remote, or workspace id before assigning a Sharing domain.",
	};
	expect(await save(unmapped)).toEqual({ status: 400, body: refusal });
	const others = [mapped, ...Object.values(changes)].map((other) => other());
	for (const batch of [
		[unmapped],
		...others.flatMap((other) => [
			[other, unmapped],
			[unmapped, other],
		]),
	]) {
		expect(await saveAll(batch)).toEqual({ status: 400, body: refusal });
		expect(await checkAll(batch)).toEqual({
			status: 200,
			body: { ok: true, accepted: false, refusal, guardrail_warnings: [] },
		});
	}
});

it("keeps the answer for a request that isn't allowed ahead of one that would change", async () => {
	store.db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'other-team'")
		.run();
	const first = { workspace_identity: BETA, scope_id: "team" };
	const unmapped = { workspace_identity: "unmapped:abc123", scope_id: "team" };
	for (const [request, error] of [
		[{ ...mapped(), scope_id: "other-team" }, "unauthorized_scope"],
		[{ ...first, scope_id: "gone" }, "scope_id gone is not an active Sharing domain"],
		[
			{ ...first, workspace_identity: "peer-received:device-a:project:beta" },
			"peer-received projects cannot be assigned on this device",
		],
	] as const)
		for (const batch of [
			[request, first],
			[first, request],
			[first, request, unmapped],
		]) {
			expect(await saveAll(batch)).toEqual({ status: 400, body: { error } });
			expect(await checkAll(batch)).toEqual({ status: 400, body: { error } });
		}
});

it("answers for a folder named like a Project from another device without using its memories", async () => {
	const reserved = "peer-received:device-a:project:alpha";
	const stored = { workspace_identity: reserved, project_pattern: "Alpha", scope_id: "team" };
	const id = seedEarlierProjectMapping(store.db, {
		workspaceIdentity: reserved,
		projectPattern: "Alpha",
		scopeId: "team",
	});
	const answers = async () => {
		const all = [];
		for (const mapping of [
			stored,
			{ ...stored, scope_id: "local-default" },
			{ ...stored, workspace_identity: `${reserved}-new` },
		])
			all.push(await save(mapping), await saveAll([mapping]), await checkAll([mapping]));
		return all;
	};
	const withoutMemories = await answers();
	expect(withoutMemories[0]).toMatchObject({ status: 200, body: { mapping: { id, ...stored } } });
	expect(withoutMemories[2]).toMatchObject({ status: 200, body: { accepted: true } });
	expect(withoutMemories[3]).toEqual({ status: 409, body: REFUSAL });
	const received = { error: "peer-received projects cannot be assigned on this device" };
	expect(withoutMemories.slice(6)).toEqual(Array(3).fill({ status: 400, body: received }));

	store.db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'other-team'")
		.run();
	// In a Space this device left, in one it never had, and then in one it can read.
	for (const scopeId of ["other-team", "hidden-space", "team"]) {
		addSession(null, null, scopeId, reserved);
		addSession(null, null, scopeId, `${reserved}-new`);
		expect(await answers()).toEqual(withoutMemories);
	}
});

it("denies a Space this device can't write to before it compares the mapping", async () => {
	store.db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = 'team'").run();
	const denied = { status: 400, body: { error: "unauthorized_scope" } };
	for (const mapping of [mapped(), { ...mapped(), priority: 6 }]) {
		expect(await save(mapping)).toEqual(denied);
		expect(await saveAll([mapping])).toEqual(denied);
		expect(await checkAll([mapping])).toEqual(denied);
	}
	expect(await remove(alpha)).toEqual(denied);
	expect(await remove(alpha + 1)).toMatchObject({ status: 200, body: { deleted: false } });
});

it("keeps the admin check ahead of both answers on another device", async () => {
	adminSecret = "";
	const denied = { status: 403, body: { error: "access_change_needs_admin_device" } };
	for (const mapping of [mapped(), { ...mapped(), scope_id: "other-team" }]) {
		expect(await save(mapping)).toEqual(denied);
		expect(await saveAll([mapping])).toEqual(denied);
	}
	expect(await remove(alpha)).toEqual(denied);
	expect(await remove(alpha + 1)).toEqual(denied);
	expect(await save({ id: alpha, scope_id: "local-default" })).toEqual({
		status: 409,
		body: REFUSAL,
	});
});
