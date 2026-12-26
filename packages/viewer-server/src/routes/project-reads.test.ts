/* What the Viewer shows of a Project once a memory of its session isn't readable any more. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	canonicalWorkspaceIdentity,
	LEGACY_SHARED_REVIEW_SCOPE_ID,
	readCoordinatorSyncConfig,
	resolveKeyPaths,
} from "@codemem/core";
import type { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { memoryToolRoutes } from "./memory-tools.js";
import { PROJECT_RECORDS_PATH, projectRecordRoutes } from "./project-records.js";
import { statsRoutes } from "./stats.js";
import {
	listRecipientPolicyReconciliationStatus,
	previewRecipientInvitation,
	syncRoutes,
} from "./sync.js";
import { __teamSetupTestHooks } from "./team-setup.js";

const HIDDEN = /hidden/i;

const adminConfig = () => ({
	...readCoordinatorSyncConfig({}),
	syncCoordinatorUrl: "https://coordinator.example.test",
	syncCoordinatorGroups: ["fixture-group"],
	syncCoordinatorAdminSecret: "admin-secret-for-tests",
});

let dir: string;
let fixture: DeniableStore;
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-viewer-projects-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
	app = syncRoutes(() => fixture.store, undefined, { readCoordinatorConfig: adminConfig });
	fixture.store.db
		.prepare(`UPDATE sessions SET cwd = '/work/hidden-folder', project = 'hidden-project',
				git_remote = 'https://example.test/hidden/remote.git' WHERE id = ?`)
		.run(fixture.spaces.sessionId);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

async function get(path: string): Promise<Record<string, unknown>> {
	return (await (await app.request(path)).json()) as Record<string, unknown>;
}

async function post(path: string, body: unknown, routes = app) {
	const response = await routes.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

async function firstProjectId(): Promise<string> {
	const { projects } = await get("/api/sync/projects");
	const [project] = projects as Array<{ workspace_identity: string }>;
	if (!project) throw new Error("Expected a Project");
	return project.workspace_identity;
}

it("lists a Project only while every memory of its session is readable", async () => {
	const lists = async () => [
		(await get("/api/sync/projects")).projects,
		(await get("/api/sync/sharing-domains/settings")).projects,
		__teamSetupTestHooks.projectMappingChoices(fixture.store),
	];
	for (const list of await lists()) expect(JSON.stringify(list)).toMatch(HIDDEN);
	fixture.deny();
	expect(await lists()).toEqual([[], [], []]);
});

it("forgets a Project only as far as the list shows it", async () => {
	const workspace_identity = await firstProjectId();
	const forget = () => post("/api/sync/projects/forget", { workspace_identity });
	expect(await forget()).toMatchObject({
		status: 409,
		body: { preview: { peer_owned_memory_count: 3 } },
	});
	fixture.deny();
	expect(await forget()).toEqual({ status: 404, body: { error: "project identity not found" } });
});

it("shows older shared memories without the details of a withheld session", async () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare(`UPDATE memory_items SET scope_id = ?, project = 'own-label',
				workspace_id = '/work/hidden-folder' WHERE id = ?`)
		.run(LEGACY_SHARED_REVIEW_SCOPE_ID, spaces.authorizedId);
	const review = async () =>
		(await get("/api/sync/status?includeDiagnostics=1")).legacy_shared_review;
	expect(JSON.stringify(await review())).toMatch(HIDDEN);
	deny();
	const after = await review();
	expect(after).toMatchObject({
		memory_count: 1,
		groups: [{ display_project: "own-label", memory_count: 1 }],
	});
	expect(JSON.stringify(after)).not.toMatch(HIDDEN);
});

it("detects no remote of a withheld session", async () => {
	const routes = projectRecordRoutes(() => fixture.store, adminConfig);
	const remotes = async () =>
		(await routes.request(`${PROJECT_RECORDS_PATH}/remotes?project=hidden-project`)).json();
	expect(await remotes()).toEqual({
		remotes: [{ remote: "example.test/hidden/remote", memories: 3 }],
	});
	fixture.deny();
	expect(await remotes()).toEqual({ remotes: [] });
});

it("answers no split review when access ends right before the response", async () => {
	const { store, spaces, deny } = fixture;
	const records = projectRecordRoutes(() => store, adminConfig);
	const review = async () => (await records.request(`${PROJECT_RECORDS_PATH}/review`)).status;
	expect(await review()).toBe(200);
	const readable = vi.spyOn(store, "visibleScopeIds");
	// The reader's own check still sees the Space, and access ends after it.
	readable.mockImplementationOnce(() => {
		const before = [...store.ownershipFilterContext().visibleScopeIds];
		deny();
		return before;
	});
	expect(await review()).toBe(503);
	expect(store.visibleScopeIds()).not.toContain(spaces.unauthorizedScopeId);
});

it("accepts no decision on a review item that isn't shown any more", async () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?")
		.run(spaces.authorizedId);
	const review = await get("/api/sync/recipient-policy/v1/review");
	const [item] = review.reviewItems as Array<Record<string, unknown>>;
	if (!item) throw new Error("Expected a review item");
	const decide = () =>
		post("/api/sync/recipient-policy/v1/review/resolve", {
			reviewItemId: item.reviewItemId,
			sourceFingerprint: item.sourceFingerprint,
			decision: "keep_current_setup",
		});
	deny();
	expect(await decide()).toMatchObject({ status: 404, body: { status: "not_found" } });
	store.db.exec("DELETE FROM space_read_denials");
	expect(await decide()).toMatchObject({ status: 200, body: { status: "applied" } });
});

it("names a shown session by its folder where only withheld ones tell the remote", async () => {
	const { store, deny } = fixture;
	const session = store.db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, tool_version)
			VALUES ('2026-04-01', '/work/hidden-folder', 'shown-project', 'test')`)
		.run().lastInsertRowid;
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, visibility, scope_id)
			VALUES (?, 'discovery', 'Shown', 'body', 1, 'now', 'now', 'shared', ?)`)
		.run(session, LEGACY_SHARED_REVIEW_SCOPE_ID);
	const remote = canonicalWorkspaceIdentity({
		gitRemote: "https://example.test/hidden/remote.git",
	}).value;
	store.db.exec(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
			recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
			created_at, updated_at)
		VALUES ('/work/hidden-folder', 'identity', 'someone', 'active', 'user', 'r1', 'user_managed',
			'k1', 'now', 'now')`);
	store.db
		.prepare(`INSERT INTO share_operations(operation_id, state, inviter_actor_id,
				inviter_device_ids_json, person_id, person_kind, teammate_name, history_policy,
				reviewed_project_set_digest, coordinator_group_id, invite_token_digest,
				invite_expires_at, created_at, updated_at)
			VALUES ('share', 'active', ?, '[]', 'someone', 'existing', 'Someone', 'existing_and_future',
				'digest', 'group', 'invite', '2099-01-01', '2026-04-01', '2026-04-01')`)
		.run(store.actorId);
	store.db
		.prepare(`INSERT INTO share_operation_projects(operation_id, canonical_project_identity,
				display_name, identity_source, existing_memory_count, ordinal)
			VALUES ('share', ?, 'shared', 'git_remote', 1, 0)`)
		.run(remote);
	const named = async () => {
		const status = await get("/api/sync/status?includeDiagnostics=1");
		const intent = await get("/api/sync/recipient-policy/v1/intent");
		const { projects } = await get("/api/sync/projects");
		const shared = projects as Array<{ workspace_identity: string; sharing: unknown[] }>;
		return [
			shared.find(({ sharing }) => sharing.length > 0)?.workspace_identity,
			(intent.projectRecipients as Array<{ canonicalProjectIdentity: string }>)[0]
				?.canonicalProjectIdentity,
			(status.legacy_shared_review as { groups: Array<{ workspace_identity: string }> }).groups[0]
				?.workspace_identity,
			listRecipientPolicyReconciliationStatus(store).items[0]?.canonicalProjectIdentity,
		];
	};
	expect(new Set(await named())).toEqual(new Set([remote]));
	deny();
	const folder = "/work/hidden-folder";
	expect(new Set(await named())).toEqual(new Set([folder]));
	const forget = (workspace_identity: string) =>
		post("/api/sync/projects/forget", { workspace_identity });
	expect(await forget(folder)).toMatchObject({ status: 409 });
	expect(await forget(remote)).toMatchObject({ status: 404 });
});

it("shares no Project that isn't shown", async () => {
	const { store, deny } = fixture;
	store.db.exec(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES ('someone', 'Someone', 0, 'active', 'now', 'now')`);
	store.db.exec(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES ('laptop', 'someone', 'Laptop', 'active', 'user', 'r1', 'user_managed', 'k1', 'now', 'now')`);
	const change = {
		canonicalProjectIdentity: await firstProjectId(),
		recipient: { recipientKind: "identity", identityId: "someone" },
		action: "add",
	};
	const path = "/api/sync/recipient-policy/v1/edges";
	const preview = () => post(`${path}/preview`, { version: 1, changes: [change] });
	const reviewed = await preview();
	expect(JSON.stringify(reviewed.body)).toMatch(/hidden-project/);
	deny();
	expect(await preview()).toEqual({ status: 404, body: { error: "project_not_found" } });
	const { reviewedPolicyDigest } = reviewed.body as { reviewedPolicyDigest: string };
	const commit = await post(`${path}/commit`, {
		version: 1,
		changes: [change],
		reviewedPolicyDigest,
	});
	expect(commit.status).toBe(404);
});

it("names no Project that isn't shown in an invitation", () => {
	const { store, deny } = fixture;
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", "https://coordinator.example.test");
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", "fixture-group");
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET", "admin-secret-for-tests");
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Someone', 1, 'active', 'now', 'now')`)
		.run(store.actorId);
	const preview = () =>
		previewRecipientInvitation(store, { kind: "add_device", target_identity_id: store.actorId });
	expect(JSON.stringify(preview())).toMatch(/hidden-project/);
	deny();
	expect(preview()).toMatchObject({ httpStatus: 200 });
	expect(JSON.stringify(preview())).not.toMatch(HIDDEN);
});

it("doesn't confirm the Project of a withheld session when memories are expanded", async () => {
	const { store, spaces, deny } = fixture;
	const tools = memoryToolRoutes(() => store);
	const expand = async (project: string) => {
		const request = { ids: [spaces.authorizedId], project };
		return (await post("/api/memories/expand", request, tools)).body as {
			anchors: unknown[];
			errors: Array<{ code: string }>;
		};
	};
	expect((await expand("hidden-project")).anchors).toHaveLength(1);
	deny();
	expect((await expand("hidden-project")).errors).toMatchObject([{ code: "PROJECT_MISMATCH" }]);
	store.db
		.prepare("UPDATE memory_items SET project = 'own-label' WHERE id = ?")
		.run(spaces.authorizedId);
	expect((await expand("own-label")).anchors).toHaveLength(1);
});

it.each([
	["the coordinator refused this device", 1, () => fixture.deny()],
	// Without the key, the pack's memory isn't readable either.
	["its key is gone", 0, () => rmSync(resolveKeyPaths(fixture.keysDir)[0])],
])(
	"tells no Project of a withheld session in the usage counts after %s",
	async (_, shownPacks, endAccess) => {
		const { store, spaces } = fixture;
		const used = { project: "hidden-project", pack_item_ids: [spaces.authorizedId] };
		store.db
			.prepare(`INSERT INTO usage_events(session_id, event, tokens_read, created_at, metadata_json)
			VALUES (?, 'pack', 5, '2026-04-01', ?)`)
			.run(spaces.sessionId, JSON.stringify(used));
		const routes = statsRoutes(() => store);
		const usage = async (query = "") => {
			const body = await (await routes.request(`/api/usage${query}`)).json();
			const packs = body.recent_packs.map((pack: { metadata_json: unknown }) => pack.metadata_json);
			return { packs, counted: body.events.length };
		};
		const ofProject = "?project=hidden-project";
		expect(await usage()).toEqual({ packs: [used], counted: 1 });
		expect(await usage(ofProject)).toEqual({ packs: [used], counted: 1 });
		endAccess();
		const { project, ...ids } = used;
		expect(await usage()).toEqual({ packs: [ids].slice(0, shownPacks), counted: 1 });
		expect(await usage(ofProject)).toEqual({ packs: [], counted: 0 });
	},
);
