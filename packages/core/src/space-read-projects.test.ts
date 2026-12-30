/* What Project lists and reviews show of sessions with a memory that isn't readable. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import {
	createProjectReaders,
	createSplitReviewReader,
	readSpacePlacement,
} from "./project-inventory-worker.js";
import { listProjectScopeCandidates, listProjectScopeInventory } from "./project-scope-settings.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { listProjectSplitReview } from "./project-split-review.js";
import { listRecipientPolicyIntent } from "./recipient-policy-intent.js";
import { listRecipientPolicyReview } from "./recipient-policy-review.js";
import {
	type DeniableStore,
	openDeniableStore,
	writeBefore,
} from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

// Each worker thread loads the source again, and some tests start three. That is slow in CI.
vi.setConfig({ testTimeout: 40_000 });

const config = {
	...readCoordinatorSyncConfig({}),
	syncCoordinatorUrl: "https://coordinator.example.test",
	syncCoordinatorGroups: ["fixture-group"],
};

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-space-projects-"));
	fixture = await openDeniableStore(dir);
	fixture.store.db
		.prepare(`UPDATE sessions SET cwd = '/work/hidden-folder', project = 'hidden-project',
				git_remote = 'https://example.test/hidden/remote.git', tool_version = 'test',
				metadata_json = '{"codemem_repository_identity":"https://example.test/hidden/remote"}'
			WHERE id = ?`)
		.run(fixture.spaces.sessionId);
	label(fixture.spaces.personalId, "own-label");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const HIDDEN = /hidden/i;

function label(memoryId: number, project: string): void {
	fixture.store.db
		.prepare("UPDATE memory_items SET project = ? WHERE id = ?")
		.run(project, memoryId);
}

/** Moves a memory into a session that another device sent, as sync does. */
function receive(memoryId: number, project: string): void {
	const { db } = fixture.store;
	const session = insertTestSession(db);
	db.prepare(`UPDATE sessions SET cwd = NULL, project = NULL, git_remote = NULL, user = 'sync',
			tool_version = 'sync_replication' WHERE id = ?`).run(session);
	db.prepare(`UPDATE memory_items SET session_id = ?, project = ?, origin_device_id = 'peer'
		WHERE id = ?`).run(session, project, memoryId);
}

const signal = () => new AbortController().signal;

/** The list of the Projects page, read by a worker thread from the file. */
async function projectList() {
	const read = await createProjectReaders().readInventory(
		fixture.store,
		{ filters: { limit: 50 } } as never,
		signal(),
	);
	if (!read) throw new Error("The Project list is unavailable");
	return read.listing.inventory.projects.map(({ display_project, memory_count, session_count }) => [
		display_project,
		memory_count,
		session_count,
	]);
}

it("lists no Project of a withheld session", async () => {
	expect(await projectList()).toEqual([[expect.stringMatching(HIDDEN), 3, 1]]);
	fixture.deny();
	expect(await projectList()).toEqual([]);
});

it("counts only the readable memories of a received Project", async () => {
	const { spaces, deny } = fixture;
	receive(spaces.unauthorizedId, "hidden-received");
	receive(spaces.authorizedId, "shown-received");
	const received = async () => (await projectList()).map(([name]) => name).sort();
	expect(await received()).toEqual(expect.arrayContaining(["hidden-received", "shown-received"]));
	deny();
	expect(await received()).toEqual(expect.arrayContaining(["shown-received"]));
	expect(await received()).not.toContain("hidden-received");
});

it("offers no Project of a withheld session, but still finds it for a decision", () => {
	const { store, deny } = fixture;
	const offered = () =>
		listProjectScopeCandidates(store.db, { readContext: store.ownershipFilterContext() });
	expect(JSON.stringify(offered())).toMatch(HIDDEN);
	deny();
	expect(offered()).toEqual([]);
	expect(listProjectScopeCandidates(store.db)).toHaveLength(1);
	expect(listProjectScopeInventory(store.db).projects).toHaveLength(1);
});

const splits = () => listProjectSplitReview(fixture.store, config);

it("reviews a Project's readable memories and says how many others there are", async () => {
	const { store, spaces, deny } = fixture;
	for (const id of [spaces.authorizedId, spaces.unauthorizedId]) label(id, "shared-label");
	const before = splits();
	expect(before.unreadable).toBe(0);
	expect(before.items.map(({ project_name }) => project_name)).toEqual(["shared-label"]);
	expect(before.items[0]?.spaces).toHaveLength(2);
	expect(before.items[0]?.remotes).toEqual([{ remote: "example.test/hidden/remote", memories: 2 }]);
	deny();
	const after = splits();
	expect(after).toMatchObject({
		unreadable: 1,
		items: [
			{
				project_name: "shared-label",
				spaces: [{ scope_id: spaces.authorizedScopeId, memories: 1 }],
				remotes: [{ remote: null, memories: 1 }],
				resolve_remotes: [],
			},
		],
	});
	expect(JSON.stringify(after)).not.toContain(spaces.unauthorizedScopeId);
	expect((await createSplitReviewReader()(store, config, signal()))?.value).toEqual(after);
});

it("names a Project in the split review only by labels of readable memories", () => {
	const { spaces, deny } = fixture;
	expect(splits().items.map(({ project_name }) => project_name)).toContain("hidden-project");
	label(spaces.unauthorizedId, "hidden-label");
	expect(splits().items.map(({ project_name }) => project_name)).toContain("hidden-label");
	deny();
	expect(JSON.stringify(splits())).not.toMatch(HIDDEN);
});

it("reads access and memories of the split review in one snapshot", () => {
	const { dbPath, spaces, deny } = fixture;
	label(spaces.unauthorizedId, "earlier-label");
	const written = writeBefore("COUNT(*) AS memories", dbPath, (db) => {
		deny(undefined, db);
		db.exec("UPDATE memory_items SET project = 'later-label'");
	});
	expect(JSON.stringify(splits())).not.toContain("later-label");
	expect(written()).toBe(true);
});

it("reviews no Project of a withheld session, and accepts no decision on it", async () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, 'Someone', 1, 'active', 'now', 'now')`)
		.run(store.actorId);
	store.db
		.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?")
		.run(spaces.authorizedId);
	const review = async () =>
		(await createProjectReaders().readRecipientPolicyReview(store, signal()))?.value;
	expect(JSON.stringify(await review())).toMatch(HIDDEN);
	deny();
	expect(await review()).toMatchObject({ reviewItems: [], blockedItems: [] });
	const all = listRecipientPolicyReview(store.db, {
		localActorId: store.actorId,
		localDeviceId: store.deviceId,
	});
	expect(JSON.stringify(all)).toMatch(HIDDEN);
});

it("counts only the memories of shown sessions in the policy review", () => {
	const { store, spaces, deny } = fixture;
	store.db
		.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?")
		.run(spaces.authorizedId);
	// Another session of the same repository, with one memory that stays readable.
	const session = Number(
		store.db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, tool_version, metadata_json)
				SELECT started_at, cwd, project, git_remote, tool_version, metadata_json
				FROM sessions WHERE id = ?`)
			.run(spaces.sessionId).lastInsertRowid,
	);
	store.db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, visibility, scope_id)
			VALUES (?, 'discovery', 'Shown', 'body', 1, 'now', 'now', 'shared', 'local-default')`)
		.run(session);
	const counts = () =>
		listRecipientPolicyReview(store.db, {
			localActorId: store.actorId,
			localDeviceId: store.deviceId,
			coordinatorEnabled: true,
			readContext: () => store.ownershipFilterContext(),
		}).reviewItems.map(({ options }) => options[0]?.preview.affectedMemoryCount);
	expect(new Set(counts())).toEqual(new Set([4]));
	deny();
	expect(new Set(counts())).toEqual(new Set([1]));
});

it("suggests no Space from the folder of a withheld session", () => {
	const { store, spaces, deny } = fixture;
	label(spaces.authorizedId, "shared-label");
	store.db
		.prepare(`INSERT INTO project_scope_mappings(project_pattern, scope_id, priority, source,
				created_at, updated_at) VALUES ('/work/hidden-folder', ?, 100, 'user', 'now', 'now')`)
		.run(spaces.authorizedScopeId);
	const suggested = () =>
		splits().items.find(({ project_name }) => project_name === "shared-label")?.suggested_scope_id;
	expect(suggested()).toBe(spaces.authorizedScopeId);
	deny();
	expect(suggested()).toBeNull();
});

it("doesn't tell that a record change would also move memories that aren't counted", async () => {
	const { store, spaces, deny } = fixture;
	const { db, deviceId } = store;
	// Its Project name comes from the session alone.
	db.prepare(`UPDATE memory_items SET project = NULL, origin_device_id = ?,
			metadata_json = '{"project_name_source":"chosen"}' WHERE id = ?`).run(
		deviceId,
		spaces.personalId,
	);
	receive(spaces.authorizedId, "hidden-project");
	const other = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
					updated_at, visibility, project, origin_device_id, scope_id)
				SELECT session_id, 'discovery', 'Elsewhere', 'body', 1, 'now', 'now', 'shared',
					'hidden-project', 'peer', 'legacy-shared-review' FROM memory_items WHERE id = ?`)
			.run(spaces.authorizedId).lastInsertRowid,
	);
	expect(other).toBeGreaterThan(0);
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: config.syncCoordinatorUrl,
		groupId: "fixture-group",
		records: { "hidden-project": spaces.authorizedScopeId },
	});
	const matches = () =>
		splits().items.find(({ project_name }) => project_name === "hidden-project")?.record_matches;
	expect(matches()).toBe(false);
	deny();
	expect(matches()).toBe(true);
});

/** Another session in the same folder. It has no remote of its own, and its memory stays readable. */
function addShownSession(): number {
	const { db } = fixture.store;
	const session = insertTestSession(db);
	db.prepare(`UPDATE sessions SET cwd = '/work/hidden-folder', project = 'shown-project',
			git_remote = NULL, tool_version = 'test' WHERE id = ?`).run(session);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, visibility, scope_id)
			VALUES (?, 'discovery', 'Shown', 'body', 1, 'now', 'now', 'shared', 'local-default')`).run(
		session,
	);
	return session;
}

function mapFolder(): void {
	fixture.store.db
		.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
				priority, source, created_at, updated_at)
			VALUES ('/work/hidden-folder', '/work/hidden-folder', ?, 100, 'user', 'now', 'now')`)
		.run(fixture.spaces.authorizedScopeId);
}

const REMOTE = "https://example.test/hidden/remote";

async function inventory() {
	const read = await createProjectReaders().readInventory(
		fixture.store,
		{ filters: { limit: 50 } } as never,
		signal(),
	);
	return read?.listing.inventory.projects.map(({ workspace_identity }) => workspace_identity);
}

it("doesn't take the remote for a mapped folder from a withheld session", async () => {
	mapFolder();
	const { store, deny } = fixture;
	const candidates = () =>
		listProjectScopeCandidates(store.db, { readContext: store.ownershipFilterContext() });
	expect(await inventory()).toEqual([REMOTE]);
	deny();
	expect(await inventory()).toEqual(["/work/hidden-folder"]);
	expect(candidates()).toEqual([]);
});

it("lists a shown session by its folder once only withheld ones tell the remote", async () => {
	addShownSession();
	const { store, deny } = fixture;
	const reader = () => store.ownershipFilterContext();
	const lists = async () => [
		await inventory(),
		listProjectScopeCandidates(store.db, { readContext: reader() }).map(
			({ workspace_identity }) => workspace_identity,
		),
	];
	expect(await lists()).toEqual([[REMOTE], [REMOTE]]);
	deny();
	expect(await lists()).toEqual([["/work/hidden-folder"], ["/work/hidden-folder"]]);
	expect(listProjectScopeCandidates(store.db)).toMatchObject([{ workspace_identity: REMOTE }]);
});

it("shows what is saved for a repository at the folder that stands for it", async () => {
	const session = addShownSession();
	const { store, deny } = fixture;
	store.db.exec(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
			recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
			created_at, updated_at)
		VALUES ('${REMOTE}', 'identity', 'someone', 'active', 'user', 'r1', 'user_managed', 'k1',
			'now', 'now')`);
	const saved = () =>
		listRecipientPolicyIntent(store.db, store.ownershipFilterContext()).projectRecipients.map(
			({ canonicalProjectIdentity }) => canonicalProjectIdentity,
		);
	expect(saved()).toEqual([REMOTE]);
	deny();
	expect(saved()).toEqual(["/work/hidden-folder"]);
	// Without memories, only the recipient keeps the Project in the list.
	store.db.prepare("DELETE FROM memory_items WHERE session_id = ?").run(session);
	const kept = listProjectScopeInventory(store.db, {
		includeEmpty: false,
		readContext: store.ownershipFilterContext(),
	});
	expect(kept.projects).toMatchObject([{ workspace_identity: "/work/hidden-folder" }]);
	store.db.prepare("DELETE FROM sessions WHERE id = ?").run(session);
	expect(saved()).toEqual([REMOTE]);
});

it("reviews a shown session without the remote that only withheld ones tell", async () => {
	addShownSession();
	const { store, spaces, deny } = fixture;
	store.db
		.prepare("UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?")
		.run(spaces.authorizedId);
	const review = async () =>
		(await createProjectReaders().readRecipientPolicyReview(store, signal()))?.value.reviewItems;
	expect(JSON.stringify(await review())).toContain(REMOTE);
	deny();
	const after = await review();
	expect(after).not.toEqual([]);
	expect(JSON.stringify(after)).not.toContain("example.test");
	expect(after?.[0]?.options[0]?.preview.affectedMemoryCount).toBe(1);
});

it("drops a list whose access changed after the worker read it", async () => {
	const { store, spaces, deny } = fixture;
	const readers = createProjectReaders();
	const read = await readers.readInventory(store, { filters: { limit: 50 } } as never, signal());
	const review = await readers.readRecipientPolicyReview(store, signal());
	const split = await createSplitReviewReader()(store, config, signal());
	const current = () => [read, review, split].map((answer) => answer?.isCurrent());
	expect(current()).toEqual([true, true, true]);
	deny();
	expect(current()).toEqual([false, false, false]);
	expect(store.visibleScopeIds()).not.toContain(spaces.unauthorizedScopeId);
});

it.each([
	["split review", () => createSplitReviewReader()(fixture.store, config, signal())],
	["Spaces list", () => readSpacePlacement(fixture.store, signal())],
])("answers no %s that was read before access ended", async (_name, read) => {
	expect(await read()).not.toBeNull();
	const { store, deny } = fixture;
	const current = store.visibleScopeIds.bind(store);
	vi.spyOn(store, "visibleScopeIds").mockImplementation(() => {
		deny();
		return current();
	});
	expect(await read()).toBeNull();
});

function saveRecipient(project: string, status: "active" | "revoked"): void {
	fixture.store.db
		.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
				recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
				created_at, updated_at)
			VALUES (?, 'identity', 'someone', ?, 'user', 'r1', 'user_managed', ?, 'now', 'now')`)
		.run(project, status, `${project}:${status}`);
}

const savedRecipients = () =>
	listRecipientPolicyIntent(
		fixture.store.db,
		fixture.store.ownershipFilterContext(),
	).projectRecipients.map(({ canonicalProjectIdentity, status }) => [
		canonicalProjectIdentity,
		status,
	]);

it("keeps the recipients of a folder and of its repository apart", () => {
	const { store, deny } = fixture;
	const shown = "https://example.test/shown/remote";
	store.db.prepare("UPDATE sessions SET git_remote = ? WHERE id = ?").run(shown, addShownSession());
	saveRecipient("/work/hidden-folder", "active");
	saveRecipient(shown, "revoked");
	// Two repositories are recorded for the folder, so its own recipients stand for neither.
	const apart = [
		["/work/hidden-folder", "active"],
		[shown, "revoked"],
	];
	expect(savedRecipients()).toEqual(apart);
	deny();
	expect(savedRecipients()).toEqual(apart);
});

it("shows what is saved for a repository at every folder that stands for it", () => {
	const { store, spaces, deny } = fixture;
	const session = addShownSession();
	const other = addShownSession();
	store.db
		.prepare("UPDATE sessions SET cwd = '/work/a-second-folder' WHERE id IN (?, ?)")
		.run(spaces.sessionId, other);
	// Both folders belong to the repository, by another session whose memory isn't readable.
	const hidden = Number(
		store.db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, tool_version, metadata_json)
				SELECT started_at, '/work/hidden-folder', project, git_remote, tool_version, metadata_json
				FROM sessions WHERE id = ?`)
			.run(spaces.sessionId).lastInsertRowid,
	);
	store.db
		.prepare("UPDATE memory_items SET session_id = ? WHERE id = ?")
		.run(hidden, spaces.authorizedId);
	saveRecipient(REMOTE, "active");
	expect(savedRecipients()).toEqual([[REMOTE, "active"]]);
	deny();
	deny(spaces.authorizedScopeId);
	expect(savedRecipients()).toEqual([
		["/work/a-second-folder", "active"],
		["/work/hidden-folder", "active"],
	]);
	expect(session).not.toBe(other);
});

it("names a repository itself when a shown session tells it, also beside another one", () => {
	const { store, deny } = fixture;
	// This folder can't tell its repository, because two are recorded for it.
	for (const remote of [REMOTE, "https://example.test/shown/remote"])
		store.db
			.prepare("UPDATE sessions SET cwd = '/work/two-remotes', git_remote = ? WHERE id = ?")
			.run(remote, addShownSession());
	// Only a withheld session tells the same repository for this one.
	addShownSession();
	saveRecipient(REMOTE, "active");
	expect(savedRecipients()).toEqual([[REMOTE, "active"]]);
	deny();
	expect(savedRecipients()).toEqual([[REMOTE, "active"]]);
});

it("names a saved folder as saved when only withheld sessions tell its repository", () => {
	saveRecipient("/work/hidden-folder", "active");
	expect(savedRecipients()).toEqual([[REMOTE, "active"]]);
	fixture.deny();
	expect(savedRecipients()).toEqual([["/work/hidden-folder", "active"]]);
});
