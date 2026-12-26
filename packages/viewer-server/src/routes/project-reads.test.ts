/* What the Viewer shows of a Project once a memory of its session isn't readable any more. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_SHARED_REVIEW_SCOPE_ID, readCoordinatorSyncConfig } from "@codemem/core";
import type { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { PROJECT_RECORDS_PATH, projectRecordRoutes } from "./project-records.js";
import { syncRoutes } from "./sync.js";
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
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

async function get(path: string): Promise<Record<string, unknown>> {
	return (await (await app.request(path)).json()) as Record<string, unknown>;
}

async function post(path: string, body: unknown) {
	const response = await app.request(path, {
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
		.prepare("UPDATE memory_items SET scope_id = ?, project = 'own-label' WHERE id = ?")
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
