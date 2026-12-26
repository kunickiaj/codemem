/* What the previews of sharing changes and invitations name of sessions with an unreadable memory. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { managedProjectScopeId } from "./managed-project-scope.js";
import {
	commitRecipientPolicyEdges,
	previewRecipientPolicyEdges,
} from "./recipient-policy-edges.js";
import { previewRecipientPolicyOnboarding } from "./recipient-policy-onboarding.js";
import { canonicalWorkspaceIdentity } from "./scope-resolution.js";
import { type DeniableStore, openDeniableStore } from "./space-denial-test-fixtures.js";
import { insertTestSession } from "./test-utils.js";

const REMOTE = "https://example.test/hidden/remote.git";
const PROJECT = canonicalWorkspaceIdentity({ gitRemote: REMOTE }).value;
const HIDDEN = /hidden/i;

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-space-recipients-"));
	fixture = await openDeniableStore(dir);
	const { db } = fixture.store;
	db.prepare(`UPDATE sessions SET cwd = '/work/hidden-folder', project = 'hidden-project',
			git_remote = ? WHERE id = ?`).run(REMOTE, fixture.spaces.sessionId);
	db.exec(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
		VALUES ('someone', 'Someone', 0, 'active', 'now', 'now')`);
	db.exec(`INSERT INTO identity_devices(device_id, identity_id, display_name, status, provenance,
			revision, migration_state, idempotency_key, created_at, updated_at)
		VALUES ('laptop', 'someone', 'Laptop', 'active', 'user', 'r1', 'user_managed', 'k1', 'now', 'now')`);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const reader = () => ({ readContext: () => fixture.store.ownershipFilterContext() });

const edges = (action: "add" | "remove", canonicalProjectIdentity = PROJECT) => ({
	version: 1 as const,
	changes: [
		{
			canonicalProjectIdentity,
			recipient: { recipientKind: "identity" as const, identityId: "someone" },
			action,
		},
	],
});

const recipients = () =>
	fixture.store.db.prepare("SELECT status FROM project_recipients").pluck().all();

it("shares no Project that isn't shown, also not after an earlier review", () => {
	const { store, deny } = fixture;
	saveShare();
	const reviewed = previewRecipientPolicyEdges(store.db, edges("add"), reader());
	expect(reviewed.projects).toMatchObject([
		{ displayName: "hidden-project", existingMemoryCount: 3 },
	]);
	deny();
	expect(() => previewRecipientPolicyEdges(store.db, edges("add"), reader())).toThrow(
		"project_not_found",
	);
	const { reviewedPolicyDigest } = reviewed;
	const result = commitRecipientPolicyEdges(
		store.db,
		{ ...edges("add"), reviewedPolicyDigest },
		reader(),
	);
	expect(result).toMatchObject({ status: "not_found", writeCount: 0 });
	expect(recipients()).toEqual([]);
});

it("still removes a recipient of a Project that isn't shown, without its name and count", () => {
	const { store, deny } = fixture;
	const apply = (action: "add" | "remove") => {
		const preview = previewRecipientPolicyEdges(store.db, edges(action), reader());
		const { reviewedPolicyDigest } = preview;
		const request = { ...edges(action), reviewedPolicyDigest };
		expect(commitRecipientPolicyEdges(store.db, request, reader()).status).toBe("applied");
		return preview;
	};
	apply("add");
	deny();
	expect(apply("remove").projects).toMatchObject([
		{ displayName: PROJECT, existingMemoryCount: 0 },
	]);
	expect(recipients()).toEqual(["revoked"]);
});

const invitation = () => ({
	version: 1 as const,
	journey: "add_device" as const,
	invitationId: "invitation",
	identityId: "someone",
	deviceId: "phone",
	devicePublicKey: "key",
	deviceDisplayName: "Phone",
});

const invited = () =>
	previewRecipientPolicyOnboarding(fixture.store.db, invitation(), {
		readContext: fixture.store.ownershipFilterContext(),
	});

/** A Project in an earlier share, with the name that it had then. */
function saveShare(project = PROJECT, name = "hidden-project"): void {
	const { db, actorId } = fixture.store;
	db.prepare(`INSERT INTO share_operations(operation_id, state, inviter_actor_id,
				inviter_device_ids_json, person_id, person_kind, teammate_name, history_policy,
				reviewed_project_set_digest, coordinator_group_id, invite_token_digest,
				invite_expires_at, created_at, updated_at)
			VALUES (?, 'active', ?, '[]', 'someone', 'existing', 'Someone', 'existing_and_future',
				'digest', 'group', ?, '2099-01-01', '2026-04-01', '2026-04-01')`).run(name, actorId, name);
	db.prepare(`INSERT INTO share_operation_projects(operation_id, canonical_project_identity,
				display_name, identity_source, existing_memory_count, ordinal)
			VALUES (?, ?, ?, 'git_remote', 1, 0)`).run(name, project, name);
}

function saveRecipient(project: string): void {
	fixture.store.db
		.prepare(`INSERT INTO project_recipients(canonical_project_identity, recipient_kind,
				recipient_id, status, provenance, policy_revision, migration_state, idempotency_key,
				created_at, updated_at)
			VALUES (?, 'identity', 'someone', 'active', 'user', 'r1', 'user_managed', ?, 'now', 'now')`)
		.run(project, `key-${project}`);
}

/** The Space that sharing the Project made, which is labeled with its name. */
function saveManagedSpace(label: string): void {
	const { db } = fixture.store;
	const scopeId = managedProjectScopeId("fixture-group", PROJECT);
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'managed_project', 'coordinator', 'fixture-coordinator', 'fixture-group', 0,
			'active', 'now', 'now')`).run(scopeId, label);
	db.prepare(`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id,
			priority, source, created_at, updated_at)
		VALUES (?, ?, ?, 0, 'user', 'now', 'now')`).run(PROJECT, PROJECT, scopeId);
}

it("names no Project that isn't shown in an invitation", () => {
	const { store, deny } = fixture;
	saveShare();
	expect(invited().excludedProjects).toMatchObject([
		{ displayName: "hidden-project", existingMemoryCount: 3 },
	]);
	deny();
	expect(JSON.stringify(invited())).not.toMatch(HIDDEN);
	// A recipient that was saved for it is shown as saved, without what sessions tell about it.
	saveRecipient(PROJECT);
	saveManagedSpace("hidden-label");
	expect(invited().projects).toMatchObject([
		{ canonicalProjectIdentity: PROJECT, displayName: PROJECT, existingMemoryCount: 0 },
	]);
	// No session tells this one, so its saved name can't come from one.
	saveShare("/work/other", "other-name");
	expect(invited().excludedProjects).toMatchObject([{ displayName: "other-name" }]);
	expect(store.db.prepare("SELECT COUNT(*) FROM sessions").pluck().get()).toBe(1);
});

/** Another session in the folder of the one that `deny` withholds. It has a readable memory. */
function addShownCheckout(gitRemote: string | null = null): string {
	const { db } = fixture.store;
	const folder = "/work/hidden-folder";
	const session = insertTestSession(db);
	db.prepare(`UPDATE sessions SET cwd = ?, project = 'shown-project', git_remote = ?,
			tool_version = 'test' WHERE id = ?`).run(folder, gitRemote, session);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, created_at,
				updated_at, visibility, scope_id)
			VALUES (?, 'discovery', 'Shown', 'body', 1, 'now', 'now', 'shared', 'local-default')`).run(
		session,
	);
	return folder;
}

it("names the Project whose recipient it removes where shown sessions tell another repository", () => {
	const { store, deny } = fixture;
	const { db } = store;
	const shown = "https://example.test/shown/other.git";
	const folder = addShownCheckout(shown);
	const other = canonicalWorkspaceIdentity({ gitRemote: shown }).value;
	saveRecipient(folder);
	saveRecipient(other);
	deny();
	const preview = previewRecipientPolicyEdges(db, edges("remove", folder), reader());
	const { reviewedPolicyDigest } = preview;
	const request = { ...edges("remove", folder), reviewedPolicyDigest };
	const result = commitRecipientPolicyEdges(db, request, reader());
	expect(preview.projects).toMatchObject([{ canonicalProjectIdentity: folder }]);
	expect(result.outcomes).toMatchObject([{ change: { canonicalProjectIdentity: folder } }]);
	const removed = db
		.prepare("SELECT canonical_project_identity FROM project_recipients WHERE status = 'revoked'")
		.pluck();
	expect(removed.all()).toEqual([folder]);
	expect(() => previewRecipientPolicyEdges(db, edges("add", folder), reader())).toThrow(
		"project_not_found",
	);
});

// Changes are sorted by Project, so the repository comes after the folder and then before it.
it.each([REMOTE, "/srv/hidden/remote.git"])(
	"doesn't confirm that a folder belongs to %s, which is asked for with it",
	(remote) => {
		const { db } = fixture.store;
		const folder = addShownCheckout();
		db.prepare("UPDATE sessions SET git_remote = ? WHERE git_remote IS NOT NULL").run(remote);
		fixture.deny();
		const add = edges("add", folder);
		const readable = previewRecipientPolicyEdges(db, add, reader());
		expect(readable.projects).toMatchObject([{ canonicalProjectIdentity: folder }]);
		const recipient = { recipientKind: "identity" as const, identityId: "another" };
		const [repository] = edges("add", remote).changes;
		for (const asked of [repository, { ...repository, recipient }]) {
			const both = { version: 1, changes: [...add.changes, asked] };
			expect(() => previewRecipientPolicyEdges(db, both, reader())).toThrow("project_not_found");
		}
	},
);

it("asks for another review of an invitation once its folder belongs to another repository", () => {
	const { store, deny } = fixture;
	addShownCheckout();
	saveRecipient(PROJECT);
	deny();
	const reviewed = invited();
	const moved = "https://example.test/hidden/moved.git";
	store.db.prepare("UPDATE sessions SET git_remote = ? WHERE git_remote = ?").run(moved, REMOTE);
	store.db
		.prepare("UPDATE project_recipients SET canonical_project_identity = ?")
		.run(canonicalWorkspaceIdentity({ gitRemote: moved }).value);
	const now = invited();
	expect(now.projects).toEqual(reviewed.projects);
	expect(now.reviewedOnboardingDigest).not.toBe(reviewed.reviewedOnboardingDigest);
});

it("calls a Project by its folder where only withheld sessions tell the repository", () => {
	const { store, deny } = fixture;
	const { db } = store;
	const folder = addShownCheckout();
	const named = { canonicalProjectIdentity: folder, displayName: "shown-project" };
	const add = () => previewRecipientPolicyEdges(db, edges("add", folder), reader());
	expect(add().projects).toMatchObject([
		{ canonicalProjectIdentity: PROJECT, existingMemoryCount: 4 },
	]);
	deny();
	const preview = add();
	expect(preview.projects).toMatchObject([{ ...named, existingMemoryCount: 1 }]);
	expect(preview.effectiveDevices).toMatchObject([{ canonicalProjectIdentity: folder }]);
	expect(invited().excludedProjects).toMatchObject([named]);
	const { reviewedPolicyDigest } = preview;
	const request = { ...edges("add", folder), reviewedPolicyDigest };
	const result = commitRecipientPolicyEdges(db, request, reader());
	expect(result).toMatchObject({ status: "applied", writeCount: 1 });
	// The policy still belongs to the repository, as when its sessions were shown.
	expect(
		db.prepare("SELECT canonical_project_identity FROM project_recipients").pluck().all(),
	).toEqual([PROJECT]);
	const again = add();
	expect(again).toMatchObject({ addCount: 0, unchangedProjects: [named] });
	expect(invited().projects).toMatchObject([named]);
	expect(invited().excludedProjects).toEqual([]);
	expect(JSON.stringify([preview, result, again, invited()])).not.toContain(PROJECT);
	// Only what is shown can be asked for, so the answer doesn't confirm the repository.
	expect(() => previewRecipientPolicyEdges(db, edges("add"), reader())).toThrow(
		"project_not_found",
	);
});

it("invites to a shown folder whose repository only withheld sessions tell", () => {
	const { store, deny } = fixture;
	const folder = addShownCheckout();
	const invite = (...canonicalProjectIdentities: string[]) =>
		previewRecipientPolicyOnboarding(
			store.db,
			{ ...invitation(), journey: "direct_project", canonicalProjectIdentities },
			{ readContext: store.ownershipFilterContext() },
		);
	expect(invite(folder).projects).toMatchObject([
		{ canonicalProjectIdentity: PROJECT, existingMemoryCount: 4 },
	]);
	expect(invite(folder, PROJECT)).toEqual(invite(PROJECT));
	deny();
	const preview = invite(folder);
	expect(preview.projects).toMatchObject([
		{ canonicalProjectIdentity: folder, displayName: "shown-project", existingMemoryCount: 1 },
	]);
	expect(preview.excludedProjects).toEqual([]);
	expect(JSON.stringify(preview)).not.toContain(PROJECT);
	// Only what is shown can be asked for, so the answer doesn't confirm the repository.
	for (const asked of [[PROJECT], [folder, PROJECT]])
		expect(() => invite(...asked)).toThrow("project_not_found");
});
