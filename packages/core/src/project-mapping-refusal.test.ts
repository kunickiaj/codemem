/* What a request to save or remove a folder's Space does, against docs/adr/0011: it answers for a
 * mapping that is stored as requested, and refuses any change before a write. */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedEarlierProjectMapping } from "./earlier-project-mapping-test-fixtures.js";
import { ProjectMappingChangeUnavailableError } from "./project-change-unavailable.js";
import {
	analyzeProjectScopeMappingDeletionGuardrails,
	deleteProjectScopeSettingsMapping,
	projectScopeMappingSavesOnlyNarrow,
	type UpsertProjectScopeMappingInput,
	upsertProjectScopeSettingsMapping,
	upsertProjectScopeSettingsMappings,
} from "./project-scope-settings.js";
import { initTestSchema } from "./test-utils.js";

const NOW = "2026-12-23T00:00:00.000Z";
const DEVICE = "source-device";
const ALPHA = "https://git.example.invalid/site/alpha.git";
const PATTERN = "/work/clients/*";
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
const save = (request: Request) =>
	upsertProjectScopeSettingsMapping(db, { scope_id: "team", ...request });
const expectRefused = (request: () => unknown) =>
	withoutWrites(() => expect(request).toThrow(ProjectMappingChangeUnavailableError));

const STORED = {
	workspace_identity: ALPHA,
	project_pattern: "Alpha",
	scope_id: "team",
	priority: 5,
	source: "reviewed_team_setup",
	created_at: NOW,
	updated_at: NOW,
	guardrail_warnings: [],
};

describe("a mapping that is already stored as requested", () => {
	it.each<[string, (id: number) => Request]>([
		["its ID and Space", (id) => ({ id })],
		["its folder and Space", () => ({ workspace_identity: ALPHA })],
		["its folder with other separators", () => forAlpha({ workspace_identity: `${ALPHA}//` })],
		["every field", (id) => forAlpha({ id, priority: 5, source: "reviewed_team_setup" })],
		["every field but its source", (id) => forAlpha({ id, priority: 5 })],
		["the device that asks", (id) => forAlpha({ id, deviceId: DEVICE })],
	])("is returned as it is when the request gives %s", (_given, request) => {
		const id = store();
		expect(withoutWrites(() => save(request(id)))).toEqual({ id, ...STORED });
	});

	it("is returned for a folder an earlier version stored with its own separators", () => {
		const id = store({ workspaceIdentity: "C:\\work\\alpha\\", projectPattern: "Alpha" });
		const request = { workspace_identity: "C:/work/alpha", project_pattern: "Alpha" };
		expect(withoutWrites(() => save(request))).toEqual({
			id,
			...STORED,
			workspace_identity: "C:/work/alpha",
		});
	});

	it("is returned for a pattern without a folder", () => {
		const pattern = { workspaceIdentity: null, priority: 0 };
		const id = store({ ...pattern, projectPattern: PATTERN });
		store({ ...pattern, projectPattern: "/work/other/*" });
		expect(withoutWrites(() => save({ project_pattern: PATTERN }))).toMatchObject({ id });
	});

	it("is returned for the device's own Space before the store has that Space's row", () => {
		const id = store({ scopeId: "local-default" });
		expect(withoutWrites(() => save({ id, scope_id: "local-default" }))).toMatchObject({ id });
	});

	it("is returned by its ID when the folder has another mapping with a higher priority", () => {
		const id = store();
		const rival = store({ scopeId: "other-team", priority: 9 });
		expect(withoutWrites(() => save(forAlpha({ id })))).toEqual({ id, ...STORED });
		expect(withoutWrites(() => save({ id: rival, scope_id: "other-team" }))).toMatchObject({
			id: rival,
			priority: 9,
		});
	});
});

/** Each asks for something other than what is stored. */
const CHANGES: Record<string, () => Request> = {
	"a folder's first Space": () => forAlpha(),
	"a folder's first Space, kept on this device": () => forAlpha({ scope_id: "local-default" }),
	"a pattern's first Space": () => ({ project_pattern: PATTERN }),
	"another Space": () => ({ id: store(), scope_id: "other-team" }),
	"another Space, by folder": () => {
		store();
		return forAlpha({ scope_id: "other-team" });
	},
	"the device's own Space": () => ({ id: store(), scope_id: "local-default" }),
	"another folder": () => ({ id: store(), workspace_identity: "/work/beta" }),
	"another pattern": () => ({ id: store(), project_pattern: "Beta" }),
	"another priority": () => ({ id: store(), priority: 6 }),
	"another source": () => ({ id: store(), source: "user" }),
	"an ID that is gone, though the folder has the mapping": () => forAlpha({ id: store() + 1 }),
	"another folder's ID": () => {
		store();
		return forAlpha({ id: store({ workspaceIdentity: "/work/beta" }) });
	},
	"a folder with two mappings, without saying which": () => {
		store();
		store({ priority: 9 });
		return forAlpha();
	},
	"a folder with two equal mappings, without saying which": () => {
		store();
		store();
		return forAlpha();
	},
	"a folder with two spellings, without saying which": () => {
		store();
		store({ workspaceIdentity: `${ALPHA}/`, scopeId: "other-team" });
		return forAlpha();
	},
	"a pattern with two mappings, without saying which": () => {
		store({ workspaceIdentity: null, projectPattern: PATTERN, priority: 0 });
		store({ workspaceIdentity: null, projectPattern: PATTERN, priority: 0 });
		return { project_pattern: PATTERN };
	},
	"the Space of a mapping stored with spaces around it": () => ({
		id: store({ scopeId: " team " }),
	}),
	"the pattern of a mapping stored with spaces around it": () => ({
		id: store({ projectPattern: " Alpha " }),
		project_pattern: "Alpha",
	}),
};

describe("a request for a change", () => {
	it.each(Object.keys(CHANGES))("is refused without a write for %s", (name) => {
		const request = CHANGES[name]?.() ?? {};
		for (const deviceId of [undefined, DEVICE]) expectRefused(() => save({ ...request, deviceId }));
	});

	it("is refused with one message that names no folder, Space or device", () => {
		const refusals = Object.values(CHANGES).map((change) => {
			db.exec("DELETE FROM project_scope_mappings");
			const request = change();
			try {
				save(request);
			} catch (error) {
				return JSON.stringify({ ...(error as Error), message: String(error) });
			}
			throw new Error("Not refused");
		});
		expect(new Set(refusals).size).toBe(1);
		expect(refusals[0]).toMatch(/No memories changed\."/);
		expect(refusals[0]).not.toMatch(/alpha|team|clients|source-device/iu);
	});

	it("is refused when the mapping changed after it was listed", () => {
		const id = store();
		expect(save({ id })).toMatchObject({ id });
		db.prepare("UPDATE project_scope_mappings SET scope_id = 'other-team'").run();
		expectRefused(() => save({ id }));
	});
});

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

	it.each<[string, Request, string]>([
		[
			"a folder without a stable identity",
			{ workspace_identity: "unmapped:1" },
			"unmapped projects",
		],
		["an unknown Space", forAlpha({ scope_id: "gone" }), "not an active Sharing domain"],
		["a priority that no mapping has", forAlpha({ priority: 1.5 }), "priority must be an integer"],
		[
			"a new folder named like a Project from another device",
			forAlpha({ workspace_identity: "peer-received:device-a:project:alpha" }),
			"peer-received projects",
		],
		[
			"a Space its own check denies",
			forAlpha({ canWriteScope: () => false }),
			"unauthorized_scope",
		],
		[
			"a Space the batch's check denies",
			forAlpha({ scope_id: "other-team" }),
			"unauthorized_scope",
		],
	])("reports %s before or after a mapping that would change", (_name, request, error) => {
		const canWriteScope = (scopeId: string | null) => scopeId !== "other-team";
		const invalid = { scope_id: "team", ...request };
		const id = store();
		for (const change of [
			{ workspace_identity: "/work/new", scope_id: "team" },
			{ id, scope_id: "local-default" },
		])
			for (const requests of [
				[change, invalid],
				[invalid, change],
			])
				expect(() =>
					withoutWrites(() => upsertProjectScopeSettingsMappings(db, requests, { canWriteScope })),
				).toThrow(error);
	});

	it("asks both permission checks once for each mapping before it refuses a change", () => {
		const [item, batch] = [vi.fn(() => true), vi.fn(() => true)];
		const requests = [forAlpha(), local(store()), { id: store(), scope_id: "team" }].map(
			(request) => ({ ...request, canWriteScope: item }),
		);
		expectRefused(() => upsertProjectScopeSettingsMappings(db, requests, { canWriteScope: batch }));
		for (const check of [item, batch])
			expect(check.mock.calls).toEqual([["team"], ["local-default"], ["team"]]);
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

describe("a call written before changes were refused", () => {
	const saveAll = (requests: UpsertProjectScopeMappingInput[]) =>
		upsertProjectScopeSettingsMappings(db, requests, { deviceId: DEVICE });

	it("returns a mapping that is already stored as requested", () => {
		const id = store();
		expect(withoutWrites(() => saveAll([forAlpha()]))).toEqual([{ id, ...STORED }]);
	});

	it.each(Object.keys(CHANGES))("is refused without a write for %s", (name) => {
		const request = { scope_id: "team", ...CHANGES[name]?.() };
		expectRefused(() => saveAll([request]));
	});

	it("can't remove a mapping with the confirmations that used to allow it", () => {
		const id = store();
		const confirmedGuardrailTokens = analyzeProjectScopeMappingDeletionGuardrails(
			db,
			id,
			DEVICE,
		).flatMap((warning) => warning.confirmation_token ?? []);
		expect(confirmedGuardrailTokens).not.toHaveLength(0);
		const remove = (target: number, deviceId: string | null) =>
			deleteProjectScopeSettingsMapping(db, target, { deviceId, confirmedGuardrailTokens });
		for (const deviceId of [DEVICE, null]) {
			expectRefused(() => remove(id, deviceId));
			expect(withoutWrites(() => remove(id + 1, deviceId))).toBe(false);
		}
	});
});

describe("a Space the device may not write to", () => {
	it("is denied in a batch by the item's own check or by the batch's", () => {
		const [id, local] = [
			store(),
			store({ workspaceIdentity: "/work/beta", scopeId: "local-default" }),
		];
		const allow = () => true;
		const deny = (scopeId: string | null) => scopeId !== "team";
		type Check = UpsertProjectScopeMappingInput["canWriteScope"];
		const saveBoth = (item: Check, batch: Check) => {
			const team = { id, scope_id: "team", canWriteScope: item };
			const requests = [{ id: local, scope_id: "local-default" }, team];
			return upsertProjectScopeSettingsMappings(db, requests, { canWriteScope: batch });
		};
		withoutWrites(() => {
			for (const [item, batch] of [
				[deny, allow],
				[deny, undefined],
				[allow, deny],
				[undefined, deny],
			])
				expect(() => saveBoth(item, batch)).toThrow("unauthorized_scope");
			expect(saveBoth(allow, allow).map((mapping) => mapping.id)).toEqual([local, id]);
		});
	});

	it("is denied whether or not the mapping is stored that way", () => {
		const id = store();
		const canWriteScope = (scopeId: string | null) => scopeId === "local-default";
		withoutWrites(() => {
			for (const request of [{ id }, { id, priority: 9 }, { workspace_identity: "/work/beta" }]) {
				const input = { scope_id: "team", ...request };
				expect(() => save({ ...input, canWriteScope })).toThrow("unauthorized_scope");
				expect(() => upsertProjectScopeSettingsMappings(db, [input], { canWriteScope })).toThrow(
					"unauthorized_scope",
				);
			}
		});
		expectRefused(() => save({ id, scope_id: "local-default", canWriteScope }));
		withoutWrites(() => {
			const remove = (target: number) =>
				deleteProjectScopeSettingsMapping(db, target, { canWriteScope });
			expect(() => remove(id)).toThrow("unauthorized_scope");
			expect(remove(id + 1)).toBe(false);
		});
	});
});

describe("a folder named like a Project from another device", () => {
	const RESERVED = "peer-received:device-a:project:alpha";
	const forReserved = (request: Request = {}) =>
		forAlpha({ workspace_identity: RESERVED, ...request });
	const canRead = (scopeId: string | null) => ["team", "local-default"].includes(scopeId ?? "");

	/** A memory recorded on this device for the folder, whose session has no path or remote. */
	function addMemory(scopeId: string | null, active = 1): void {
		const session = db
			.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'Alpha', '{}')")
			.run(NOW).lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			visibility, active, metadata_json, project, scope_id, workspace_id)
			VALUES (?, 'discovery', 'Title', 'Body', ?, ?, 'shared', ?, '{}', 'Alpha', ?, ?)`).run(
			session,
			NOW,
			NOW,
			active,
			scopeId,
			RESERVED,
		);
	}

	/** What each way to ask answers, with and without permission checks. */
	function answers(request: Request): unknown[] {
		const input = { scope_id: "team", ...request };
		const checked = { ...input, canWriteScope: canRead };
		const batch = (options?: { canWriteScope: typeof canRead }) => (item: typeof input) =>
			upsertProjectScopeSettingsMappings(db, [item], options);
		const asks = [
			() => save(input),
			() => save(checked),
			() => batch()(input),
			() => batch()(checked),
			() => batch({ canWriteScope: canRead })(input),
			() => batch({ canWriteScope: canRead })(checked),
		];
		return asks.map((ask) =>
			withoutWrites(() => {
				try {
					return ask();
				} catch (error) {
					return String(error);
				}
			}),
		);
	}

	const REQUESTS: Record<string, (id: number) => Request> = {
		"its stored mapping": () => forReserved(),
		"its stored mapping, by ID": (id) => ({ id }),
		"another Space": (id) => ({ id, scope_id: "local-default" }),
		"a Space the device can't write to": () => forReserved({ scope_id: "other-team" }),
	};

	it.each(Object.keys(REQUESTS))("gets the same answer for %s whatever memories it has", (name) => {
		const request = REQUESTS[name]?.(store({ workspaceIdentity: RESERVED })) ?? {};
		const withoutMemories = answers(request);
		for (const [scopeId, active] of [
			["other-team", 1],
			["gone", 1],
			[" ", 1],
			["other-team", 0],
			["team", 1],
		] as const) {
			addMemory(scopeId, active);
			expect(answers(request)).toEqual(withoutMemories);
		}
	});

	it("gets the same answer for a first Space whatever memories it has", () => {
		const withoutMemories = answers(forReserved());
		expect(new Set(withoutMemories)).toEqual(
			new Set(["Error: peer-received projects cannot be assigned on this device"]),
		);
		for (const scopeId of ["other-team", "gone", "team"]) {
			addMemory(scopeId);
			expect(answers(forReserved())).toEqual(withoutMemories);
		}
	});

	it("is denied by either permission check before its stored mapping is compared", () => {
		store({ workspaceIdentity: RESERVED, scopeId: "other-team" });
		addMemory("other-team");
		const [single, checked, batch, ...denied] = answers(forReserved({ scope_id: "other-team" }));
		expect(single).toMatchObject({ workspace_identity: RESERVED, scope_id: "other-team" });
		expect(batch).toEqual([single]);
		expect([checked, ...denied]).toEqual(Array(4).fill("Error: unauthorized_scope"));
	});

	it("is answered from its stored mapping, and refused any other", () => {
		const id = store({ workspaceIdentity: RESERVED });
		addMemory("team");
		const saved = { id, ...STORED, workspace_identity: RESERVED };
		for (const request of [forReserved(), { id }]) {
			const [single, checked, ...batches] = answers(request);
			expect([single, checked]).toEqual([saved, saved]);
			expect(batches).toEqual(batches.map(() => [saved]));
		}
		expectRefused(() => save(forReserved({ priority: 6 })));
		expectRefused(() => save(forReserved({ scope_id: "local-default" })));
	});
});

it("decides whether a save only narrows access without creating the system Spaces", () => {
	store({ scopeId: "local-default" });
	const input = { workspace_identity: ALPHA, scope_id: "local-default" };
	expect(withoutWrites(() => projectScopeMappingSavesOnlyNarrow(db, [input]))).toBe(true);
	const repointed = [{ ...input, project_pattern: "Beta" }];
	expect(withoutWrites(() => projectScopeMappingSavesOnlyNarrow(db, repointed))).toBe(false);
});
