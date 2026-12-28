import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readCoordinatorSyncConfig } from "../../../core/src/coordinator-sync-config.js";
import { previewRecipientPolicyEdges } from "../../../core/src/recipient-policy-edges.js";
import { MemoryStore } from "../../../core/src/store.js";
import { answeringGroupState } from "../adopted-group-gate-test-helpers.js";
import { createApp } from "../index.js";

const REMOTE = "https://git.example.invalid/acme/api.git";
const FOLDER = "/work/notes";
/** A repository with no remote, which codemem records by its `.git` directory. */
const NO_REMOTE = "/work/local-repo/.git";
/** Remote-looking names that only mean something on one machine. */
const DRIVE_RELATIVE = "C:repo";
const DRIVE_PATH = "c:/repo";
const NAME_WITH_COLON = "notes:draft";
/** A real remote that reached this device only through `memory import`. */
const IMPORTED = "https://git.example.invalid/acme/imported.git";
/** An SSH host alias without a dot, as `~/.ssh/config` allows. */
const SSH_ALIAS = "github:org/repo";
const cleanups: Array<() => void> = [];
beforeEach(() => {
	vi.stubGlobal("fetch", answeringGroupState(fetch));
});

afterEach(() => {
	vi.unstubAllGlobals();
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
	const insertRemoteSession = store.db.prepare(
		"INSERT INTO sessions(started_at, project, git_remote, metadata_json) VALUES (?, 'remote', ?, ?)",
	);
	for (const remote of ["C:repo", "c:\\repo", NAME_WITH_COLON, SSH_ALIAS]) {
		insertRemoteSession.run(now, remote, "{}");
	}
	insertRemoteSession.run(now, IMPORTED, '{"source":"export"}');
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

it.each([
	[DRIVE_RELATIVE, "a drive-relative path"],
	[DRIVE_PATH, "a Windows path"],
	[NAME_WITH_COLON, "a name that contains a colon"],
	[IMPORTED, "a remote known only from an imported session"],
])("refuses %s (%s), in the review and the save", (project) =>
	expectRefusedAtBothEndpoints(["group-a"], project, "recipient_policy_project_identity_local"),
);

it("accepts an SSH host alias without a dot, in the review and the save", async () => {
	const { app, store } = adminOf(["group-a"]);

	const review = await post(app, "/api/sync/recipient-policy/v1/edges/preview", changes(SSH_ALIAS));
	const save = await post(app, "/api/sync/recipient-policy/v1/edges/commit", {
		...changes(SSH_ALIAS),
		reviewedPolicyDigest: review.body.reviewedPolicyDigest,
	});

	expect(review.status).toBe(200);
	expect(save).toMatchObject({ status: 200, body: { status: "applied", writeCount: 1 } });
	expect(store.db.prepare("SELECT COUNT(*) FROM project_recipients").pluck().get()).toBe(1);
});
