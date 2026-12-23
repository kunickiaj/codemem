/* What a request to save or remove a folder's Space does, against docs/adr/0011: it answers for a
 * mapping that is stored as requested, and refuses any change before a write. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { ProjectMappingChangeUnavailableError } from "./project-change-unavailable.js";
import {
	deleteProjectScopeSettingsMapping,
	type UpsertProjectScopeMappingInput,
	upsertProjectScopeSettingsMappings,
} from "./project-scope-settings.js";
import { initTestSchema } from "./test-utils.js";

const NOW = "2026-12-23T00:00:00.000Z";
const DEVICE = "source-device";
const ALPHA = "https://git.example.invalid/site/alpha.git";
let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	for (const scope of ["team", "other-team"])
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 1, 'active', ?, ?)`).run(scope, scope, NOW, NOW);
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json)
			VALUES (?, '/work/alpha', 'Alpha', ?, '{}')`)
		.run(NOW, ALPHA).lastInsertRowid;
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		visibility, origin_device_id, active, metadata_json, project, scope_id)
		VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', ?, 1, '{}', 'Alpha', 'team')`).run(
		session,
		NOW,
		NOW,
		DEVICE,
	);
});
afterEach(() => db.close());

type StoredMapping = Partial<Parameters<typeof seedEarlierProjectMapping>[1]>;

/** Alpha's folder in Team, as an earlier version saved it with a priority and Team setup's source. */
function store(mapping: StoredMapping = {}): number {
	return seedEarlierProjectMapping(db, {
		workspaceIdentity: ALPHA,
		projectPattern: "Alpha",
		scopeId: "team",
		priority: 5,
		source: "reviewed_team_setup",
		now: NOW,
		...mapping,
	});
}

/** Runs the request and expects the stored bytes and the connection's write count not to change. */
function withoutWrites<T>(request: () => T): T {
	const totalChanges = () => db.prepare("SELECT total_changes()").pluck().get();
	const before = { bytes: db.serialize(), changes: totalChanges() };
	try {
		return request();
	} finally {
		expect(totalChanges()).toBe(before.changes);
		expect(db.serialize().equals(before.bytes)).toBe(true);
	}
}

type Request = Partial<UpsertProjectScopeMappingInput>;
const forAlpha = (request: Request = {}) => ({
	workspace_identity: ALPHA,
	project_pattern: "Alpha",
	scope_id: "team",
	...request,
});
const expectRefused = (request: () => unknown) =>
	withoutWrites(() => expect(request).toThrow(ProjectMappingChangeUnavailableError));

describe("a batch", () => {
	const local = (id: number) => ({ id, scope_id: "local-default" });

	it("returns every stored mapping in the order requested", () => {
		const [alpha, beta] = [store(), store({ workspaceIdentity: "/work/beta" })];
		const requests = [{ id: beta, scope_id: "team" }, forAlpha()];
		const saved = withoutWrites(() => upsertProjectScopeSettingsMappings(db, requests));
		expect(saved.map((mapping) => mapping.id)).toEqual([beta, alpha]);
	});

	it("is refused as a whole when one mapping would change", () => {
		const id = store({ scopeId: "local-default" });
		const other = store({ workspaceIdentity: "/work/beta" });
		for (const requests of [
			[local(id), local(other)],
			[local(other), local(id)],
			[local(id), { workspace_identity: "/work/new", scope_id: "local-default" }],
		])
			expectRefused(() => upsertProjectScopeSettingsMappings(db, requests));
	});
});

describe("removing a mapping", () => {
	it("is refused while the mapping is stored", () => {
		const id = store();
		expectRefused(() => deleteProjectScopeSettingsMapping(db, id));
		const local = store({ workspaceIdentity: "/work/beta", scopeId: "local-default" });
		expectRefused(() => deleteProjectScopeSettingsMapping(db, local));
	});

	it("answers that a missing mapping is already gone", () => {
		const id = store();
		expect(withoutWrites(() => deleteProjectScopeSettingsMapping(db, id + 1))).toBe(false);
	});
});

it("denies removing a mapping whose Space the device may not write to", () => {
	const id = store();
	const canWriteScope = (scopeId: string | null) => scopeId === "local-default";
	withoutWrites(() => {
		const remove = (target: number) =>
			deleteProjectScopeSettingsMapping(db, target, { canWriteScope });
		expect(() => remove(id)).toThrow("unauthorized_scope");
		expect(remove(id + 1)).toBe(false);
	});
});
