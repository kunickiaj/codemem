import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readCoordinatorSyncConfig } from "../../../core/src/coordinator-sync-config.js";
import { previewRecipientPolicyEdges } from "../../../core/src/recipient-policy-edges.js";
import { MemoryStore } from "../../../core/src/store.js";
import { createApp } from "../index.js";

const REMOTE = "https://git.example.invalid/acme/api.git";
const FOLDER = "/work/notes";
/** A repository with no remote, which codemem records by its `.git` directory. */
const NO_REMOTE = "/work/local-repo/.git";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** The Viewer of an admin device that manages these coordinator groups. */
function adminOf(groups: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "codemem-addition-refusals-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = new MemoryStore(join(dir, "viewer.sqlite"));
	cleanups.push(() => store.close());
	const now = new Date().toISOString();
	store.db
		.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			 VALUES ('identity-mate', 'Teammate', 0, 'active', ?, ?)`,
		)
		.run(now, now);
	const insertSession = store.db.prepare(
		"INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json) VALUES (?, ?, ?, ?, '{}')",
	);
	insertSession.run(now, "/work/api", "api", REMOTE);
	insertSession.run(now, FOLDER, "notes", null);
	store.db
		.prepare(
			"INSERT INTO sessions(started_at, cwd, project, metadata_json) VALUES (?, '/work/local-repo', 'local-repo', ?)",
		)
		.run(now, JSON.stringify({ codemem_repository_identity: NO_REMOTE }));
	const config = {
		...readCoordinatorSyncConfig({}),
		syncCoordinatorUrl: "https://coordinator.example.test",
		syncCoordinatorAdminSecret: "admin-secret",
		syncCoordinatorGroups: groups,
	};
	const app = createApp({ storeFactory: () => store, readCoordinatorConfig: () => config });
	return { app, store };
}

function changes(canonicalProjectIdentity: string) {
	return {
		version: 1,
		changes: [
			{
				canonicalProjectIdentity,
				recipient: { recipientKind: "identity", identityId: "identity-mate" },
				action: "add",
			},
		],
	};
}

async function post(app: ReturnType<typeof createApp>, path: string, body: unknown) {
	const response = await app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function expectRefusedAtBothEndpoints(groups: string[], project: string, code: string) {
	const { app, store } = adminOf(groups);
	const reviewed = previewRecipientPolicyEdges(store.db, changes(project));

	const review = await post(app, "/api/sync/recipient-policy/v1/edges/preview", changes(project));
	const save = await post(app, "/api/sync/recipient-policy/v1/edges/commit", {
		...changes(project),
		reviewedPolicyDigest: reviewed.reviewedPolicyDigest,
	});

	expect(review).toEqual({ status: 400, body: { error: code } });
	expect(save).toEqual({ status: 409, body: { error: code } });
	expect(store.db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(0);
}

it.each([
	[FOLDER, "recipient_policy_project_identity_local"],
	[REMOTE, "recipient_policy_group_selection_required"],
])("refuses %s on a device that manages two groups, in the review and the save", (project, code) =>
	expectRefusedAtBothEndpoints(["group-a", "group-b"], project, code),
);

it("refuses a repository with no remote, in the review and the save", () =>
	expectRefusedAtBothEndpoints(["group-a"], NO_REMOTE, "recipient_policy_project_identity_local"));
