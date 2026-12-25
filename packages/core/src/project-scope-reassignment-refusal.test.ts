/* What the Project inventory does with a requested name, against docs/adr/0011: it answers for a
 * name every selected row already has, and refuses any other before a write. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectChangeUnavailableError } from "./project-change-unavailable.js";
import {
	type DeviceSpec,
	openDevice,
	PEERS,
	type Report,
	type Route,
	runSteps,
	type Step,
} from "./project-move-recipients-test-fixtures.js";
import { reassignProjectScopeInventoryProject } from "./project-scope-settings.js";
import { LOCAL_DEFAULT_SCOPE_ID } from "./scope-resolution.js";
import { readSpacePlacementPanel } from "./space-placement-projection.js";
import { SYNC_BOOTSTRAP_CWD_PREFIX } from "./sync-bootstrap-constants.js";
import { setPeerProjectFilter } from "./sync-discovery.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const NOW = "2026-12-22T00:00:00.000Z";
const DEVICE = "source-device";
const REPOSITORY = "https://git.example.invalid/site/alpha.git";
let db: InstanceType<typeof Database>;

interface SessionInput {
	project?: string | null;
	cwd?: string;
	metadata?: Record<string, unknown>;
}

function addSession({ project = "Alpha", cwd = "/work/alpha", metadata }: SessionInput = {}) {
	return Number(
		db
			.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote, metadata_json)
				VALUES (?, ?, ?, ?, ?)`)
			.run(NOW, cwd, project, REPOSITORY, metadata ? JSON.stringify(metadata) : null)
			.lastInsertRowid,
	);
}

interface MemoryInput {
	project?: string | null;
	origin?: string | null;
	scope?: string | null;
	visibility?: "shared" | "private";
	metadata?: Record<string, unknown>;
}

function addMemory(sessionId: number, input: MemoryInput = {}): void {
	const row = { project: "Alpha", origin: DEVICE, scope: "team", visibility: "shared", ...input };
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		visibility, origin_device_id, active, metadata_json, project, scope_id)
		VALUES (?, 'discovery', 'Title', 'Body', ?, ?, ?, ?, 1, ?, ?, ?)`).run(
		sessionId,
		NOW,
		NOW,
		row.visibility,
		row.origin,
		JSON.stringify(input.metadata ?? {}),
		row.project,
		row.scope,
	);
}

function addFilteredPeer(id: string, filter: { include: string[]; exclude: string[] }): void {
	insertTestPeer(db, id);
	setPeerProjectFilter(db, id, filter);
}

function reassign(project: string, workspaceIdentity = REPOSITORY) {
	return reassignProjectScopeInventoryProject(db, {
		canWriteScope: () => true,
		deviceId: DEVICE,
		project,
		workspaceIdentity,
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

function expectRefused(project: string): void {
	withoutWrites(() => expect(() => reassign(project)).toThrow(ProjectChangeUnavailableError));
}

const ALREADY_NAMED = {
	moved_memory_count: 0,
	moved_session_count: 0,
	previous_projects: ["Alpha"],
	project: "Alpha",
	workspace_identity: REPOSITORY,
};

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
});
afterEach(() => {
	db.close();
	vi.unstubAllEnvs();
});

/** Each arranges a selection for which "Beta" is a different name and nothing proves it safe. */
const NEW_NAME_CASES: Record<string, () => void> = {
	"on a device with no peers": () => addMemory(addSession()),
	"a peer includes only the old name": () => {
		addFilteredPeer("peer", { include: ["Alpha"], exclude: [] });
		addMemory(addSession());
	},
	"a peer includes only the new name": () => {
		addFilteredPeer("peer", { include: ["Beta"], exclude: [] });
		addMemory(addSession());
	},
	"a peer excludes the old name": () => {
		addFilteredPeer("peer", { include: [], exclude: ["Alpha"] });
		addMemory(addSession());
	},
	"a peer excludes the new name": () => {
		addFilteredPeer("peer", { include: [], exclude: ["Beta"] });
		addMemory(addSession());
	},
	"the new name's memories are in the same Space": () => {
		addMemory(addSession({ project: "Beta", cwd: "/work/other" }), { project: "Beta" });
		addMemory(addSession());
	},
	"the memories are private": () => addMemory(addSession(), { visibility: "private" }),
	"the memories have no Space yet": () => addMemory(addSession(), { scope: null }),
	"the memories name no origin": () => addMemory(addSession(), { origin: null }),
	"the memories were imported with this device's origin": () =>
		addMemory(addSession({ metadata: { source: "export" } }), { metadata: { source: "export" } }),
	"a peer's snapshot returned them with this device's origin": () =>
		addMemory(addSession({ cwd: `${SYNC_BOOTSTRAP_CWD_PREFIX}peer` })),
	"the session holds another author's memory": () => {
		const session = addSession();
		addMemory(session);
		addMemory(session, { origin: "other-device" });
	},
	"the session has no memories, only a name for later captures": () => addSession(),
	"the session has no name": () => addMemory(addSession({ project: null }), { project: null }),
	"the session's name is a path that ends in the new name": () =>
		addMemory(addSession({ project: "/work/Beta" }), { project: "/work/Beta" }),
	"the session's name has spaces around the new name": () =>
		addMemory(addSession({ project: " Beta " }), { project: "Beta" }),
	"the session has the new name and its memory the old one with spaces around it": () =>
		addMemory(addSession({ project: "Beta" }), { project: " Alpha " }),
	"the session has the new name and its memory the old one": () =>
		addMemory(addSession({ project: "Beta" })),
	"the memory has the new name and its session the old one": () =>
		addMemory(addSession(), { project: "Beta" }),
	"the memory has the new name and its session none": () =>
		addMemory(addSession({ project: null }), { project: "Beta" }),
	"another session of the Project has the new name": () => {
		addMemory(addSession());
		addMemory(addSession({ project: "Beta", cwd: "/work/alpha-2" }), { project: "Beta" });
	},
};

describe("a name some selected row doesn't have", () => {
	it.each(Object.keys(NEW_NAME_CASES))("is refused without a write when %s", (name) => {
		NEW_NAME_CASES[name]?.();
		expectRefused("Beta");
	});

	it("is refused with one message, whatever stands in the way", () => {
		const refusal = (arrange: (() => void) | undefined) => {
			db.exec("DELETE FROM memory_items; DELETE FROM sessions; DELETE FROM sync_peers");
			arrange?.();
			try {
				reassign("Beta");
			} catch (error) {
				return { ...(error as ProjectChangeUnavailableError), message: String(error) };
			}
			throw new Error("Not refused");
		};
		const refusals = new Set(
			Object.values(NEW_NAME_CASES).map((arrange) => JSON.stringify(refusal(arrange))),
		);
		expect(refusals.size).toBe(1);
		expect([...refusals][0]).not.toMatch(/Alpha|Beta|team|peer|source-device|other-device/u);
	});

	it("is refused when a session changed after the inventory was listed", () => {
		const session = addSession();
		addMemory(session);
		expect(reassign("Alpha")).toEqual(ALREADY_NAMED);
		db.prepare("UPDATE sessions SET project = 'Beta' WHERE id = ?").run(session);
		expectRefused("Alpha");
		db.prepare("DELETE FROM memory_items").run();
		db.prepare("DELETE FROM sessions").run();
		withoutWrites(() => expect(() => reassign("Alpha")).toThrow("project identity not found"));
	});
});

describe("a name every selected row already has", () => {
	it.each<[string, () => void]>([
		["the session and its memory share it", () => addMemory(addSession())],
		["the session has no memories", () => addSession()],
		["an older memory has no name of its own", () => addMemory(addSession(), { project: null })],
		[
			"the memory's own name has spaces around it",
			() => addMemory(addSession(), { project: " Alpha " }),
		],
		["the memory has no Space yet", () => addMemory(addSession(), { scope: null })],
		["the memory is private", () => addMemory(addSession(), { visibility: "private" })],
		[
			"another author's memory in the session has a different one",
			() => {
				const session = addSession();
				addMemory(session);
				addMemory(session, { origin: "other-device", project: "Hidden" });
			},
		],
		[
			"an unrelated repository has a different one",
			() => {
				addMemory(addSession());
				db.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote)
					VALUES (?, '/work/beta', 'Beta', 'https://git.example.invalid/site/beta.git')`).run(NOW);
			},
		],
	])("is answered without a write when %s", (_name, arrange) => {
		arrange();
		expect(withoutWrites(() => reassign(" Alpha "))).toEqual(ALREADY_NAMED);
	});
});

describe("a memory with no text in its own label", () => {
	const relabel = (label: string | null) => {
		addMemory(addSession(), { project: label, scope: LOCAL_DEFAULT_SCOPE_ID });
		return readSpacePlacementPanel(db, { deviceId: DEVICE }).localProjects.map(({ id }) => id);
	};

	it("takes the session's name when the label is missing", () => {
		expect(relabel(null)).toEqual(["Alpha"]);
		expect(withoutWrites(() => reassign("Alpha"))).toEqual(ALREADY_NAMED);
	});

	it.each(["", "   "])("isn't in the session's Project when the label is %j", (label) => {
		// The Spaces page counts it under another heading, so calling it unchanged would be wrong.
		expect(relabel(label)).toEqual(["No Project"]);
		expectRefused("Alpha");
	});
});

describe("checks that come before the name", () => {
	it("asks for Space access inside the same read snapshot as the name comparison", () => {
		addMemory(addSession());
		const askedInTransaction: boolean[] = [];
		const denied = () =>
			reassignProjectScopeInventoryProject(db, {
				canWriteScope: () => {
					askedInTransaction.push(db.inTransaction);
					return false;
				},
				deviceId: DEVICE,
				project: "Beta",
				workspaceIdentity: REPOSITORY,
			});
		// A denied Space answers first, so the refusal says nothing about the stored name.
		withoutWrites(() => expect(denied).toThrow("unauthorized_scope"));
		expect(askedInTransaction).not.toHaveLength(0);
		expect(askedInTransaction).not.toContain(false);
	});

	it("report a denied Space, a missing Project and another device's Project as before", () => {
		addMemory(addSession());
		addMemory(
			Number(
				db
					.prepare(`INSERT INTO sessions(started_at, cwd, project, git_remote)
						VALUES (?, '/work/peer', 'Peer', 'https://git.example.invalid/site/peer.git')`)
					.run(NOW).lastInsertRowid,
			),
			{ origin: "other-device", project: "Peer" },
		);
		const denied = () =>
			reassignProjectScopeInventoryProject(db, {
				canWriteScope: (scopeId) => scopeId !== "team",
				deviceId: DEVICE,
				project: "Alpha",
				workspaceIdentity: REPOSITORY,
			});
		withoutWrites(() => {
			expect(denied).toThrow("unauthorized_scope");
			expect(() => reassign("Beta", "/work/absent")).toThrow("project identity not found");
			expect(() => reassign("Beta", "https://git.example.invalid/site/peer.git")).toThrow(
				"project identity has no source-owned memories on this device",
			);
		});
	});
});

/* Writes treat a Space stored as "  " as unset, and reads match it exactly. */
describe("a memory this device could change but can't read", () => {
	const WORKSPACE = "https://example.test/site/Alpha.git";
	const NAMED = "already named, unavailable";
	let dir: string;
	let device: Awaited<ReturnType<typeof openDevice>>;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "codemem-inventory-hidden-"));
		vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
		device = await openDevice({ id: "author", dir, link: "space" });
		await runSteps(device, [
			{ do: "capture", title: "quartz", project: "Alpha" },
			{ do: "capture", title: "ember", project: "Alpha" },
		]);
		set("quartz", "scope_id", LOCAL_DEFAULT_SCOPE_ID);
		// Without its capture record, an older import doesn't count as this device's own history.
		set("ember", "import_key", "historical-uuid");
	});
	afterEach(() => {
		device.store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const set = (title: string, column: string, value: unknown) =>
		device.store.db
			.prepare(`UPDATE memory_items SET ${column} = ? WHERE title = ?`)
			.run(value, title);
	const emberAccess = () => {
		const id = device.store.db
			.prepare("SELECT id FROM memory_items WHERE title = 'ember'")
			.pluck()
			.get() as number;
		return { readable: device.store.get(id) !== null, writable: device.store.canMutateMemory(id) };
	};
	const spaceAuthority = () => ({
		canWriteScope: (scopeId: string | null) => device.store.isScopeWritable(scopeId),
	});

	/** The answers for the session's name and for another one, neither of which writes. */
	function answers(caller: Partial<ReturnType<typeof spaceAuthority>>): string {
		const { db: source, deviceId } = device.store;
		const written = () => source.prepare("SELECT total_changes()").pluck().get();
		const before = { bytes: source.serialize(), written: written() };
		const given = ["Alpha", "Beta"].map((project) => {
			try {
				const input = { ...caller, deviceId, project, workspaceIdentity: WORKSPACE };
				reassignProjectScopeInventoryProject(source, input);
				return "already named";
			} catch (error) {
				if (error instanceof ProjectChangeUnavailableError) return "unavailable";
				return (error as Error).message;
			}
		});
		expect(written()).toBe(before.written);
		expect(source.serialize().equals(before.bytes)).toBe(true);
		return given.join(", ");
	}

	/** The distinct answers across the labels that "ember" could have. */
	function answersForEveryLabel(states: number[]): string[] {
		const distinct = new Set<string>();
		for (const active of states)
			for (const label of ["Alpha", "Beta", "secret-label", "", null]) {
				set("ember", "active", active);
				set("ember", "project", label);
				distinct.add(answers(spaceAuthority()));
			}
		return [...distinct];
	}

	const origins = ["author", null, "", "other-device"];
	it.each(origins.flatMap((origin) => [true, false].map((alone) => ({ origin, alone }))))(
		"denies every name alike, forgotten or not, with origin $origin and alone $alone",
		({ origin, alone }) => {
			set("ember", "scope_id", "  ");
			set("ember", "origin_device_id", origin);
			if (alone) device.store.db.exec("DELETE FROM memory_items WHERE title = 'quartz'");
			expect(emberAccess()).toEqual({ readable: false, writable: true });
			expect(answersForEveryLabel([1, 0])).toEqual(["unauthorized_scope, unauthorized_scope"]);
		},
	);

	it.each([null, "", " ", "\t", "team", " team ", "local-default", " local-default ", "gone"])(
		"has no effect on the answer through its label when its Space is stored as %j",
		(scope) => {
			set("ember", "scope_id", scope);
			for (const membership of ["active", "revoked"]) {
				device.store.db.prepare("UPDATE scope_memberships SET status = ?").run(membership);
				for (const state of [1, 0]) {
					const given = answersForEveryLabel([state]);
					const { readable, writable } = emberAccess();
					if (!readable) expect(given, `${membership} ${state}`).toHaveLength(1);
					// A memory the device can read and change is still compared, unless it's forgotten.
					else if (writable && state) expect(given).toEqual([NAMED, "unavailable, unavailable"]);
				}
			}
		},
	);

	it.each([
		{ why: "forgotten", column: "active", value: 0 },
		{ why: "another device's", column: "origin_device_id", value: "other-device" },
	])("differs from one in a Space it left, which is no part of the request when $why", (row) => {
		set("ember", row.column, row.value);
		device.store.db.exec("UPDATE scope_memberships SET status = 'revoked'");
		expect(emberAccess()).toEqual({ readable: false, writable: false });
		expect(answers(spaceAuthority())).toBe(NAMED);
	});

	it("is still compared for a caller that asks for no access check", () => {
		set("ember", "scope_id", "  ");
		expect(answers({})).toBe(NAMED);
		set("ember", "project", "secret-label");
		expect(answers({})).toBe("unavailable, unavailable");
	});
});

/** Who the device would serve each memory to, such as `{ quartz: "ACD" }`. */
function servedTo(report: Report | undefined, route: Route): Record<string, string> {
	const served: Record<string, string> = {};
	for (const peer of PEERS)
		for (const item of report?.offers[peer]?.[route] ?? []) {
			const { title } = JSON.parse(item.payload_json ?? "{}") as { title: string };
			served[title] = `${served[title] ?? ""}${peer}`;
		}
	return served;
}

/* The fixture's peers: A includes Alpha, B includes Beta, D excludes Beta, E excludes Alpha and C
 * has no filter. So Alpha reaches A, C and D, and Beta reaches B, C and E. */
describe.each<DeviceSpec["link"]>(["space", "paired"])("on a device with %s peers", (link) => {
	const REPORT: Step = { do: "report" };
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "codemem-inventory-name-"));
		vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("a refused name keeps every recipient, the next capture and a later withdrawal", async () => {
		const device = await openDevice({ id: "author", dir, link });
		try {
			const [before] = await runSteps(device, [
				{ do: "capture", title: "quartz", project: "Alpha" },
				{ do: "capture", title: "harbor", project: "Beta" },
				REPORT,
			]);
			const attempt = () =>
				reassignProjectScopeInventoryProject(device.store.db, {
					canWriteScope: (scopeId) => device.store.isScopeWritable(scopeId),
					deviceId: device.store.deviceId,
					project: "Beta",
					workspaceIdentity: "https://example.test/site/Alpha.git",
				});
			expect(attempt).toThrow(ProjectChangeUnavailableError);
			const [after, later] = await runSteps(device, [
				REPORT,
				{ do: "capture", title: "ember", beside: "quartz" },
				REPORT,
			]);
			for (const route of ["ops", "snapshot"] as const) {
				expect(servedTo(before, route), route).toEqual({ quartz: "ACD", harbor: "BCE" });
				expect(servedTo(after, route), route).toEqual(servedTo(before, route));
				expect(servedTo(later, route)).toEqual({ quartz: "ACD", harbor: "BCE", ember: "ACD" });
			}
			expect(after).toEqual(before);
			if (link !== "space") return;
			const [withdrawn] = await runSteps(device, [
				{ do: "roster", epoch: 2, without: ["D"] },
				REPORT,
			]);
			for (const route of ["ops", "snapshot"] as const)
				expect(servedTo(withdrawn, route)).toEqual({ quartz: "AC", harbor: "BCE", ember: "AC" });
		} finally {
			device.store.close();
		}
	});
});
