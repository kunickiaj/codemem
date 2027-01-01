import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import {
	PASSED_STEP_MS,
	writeAllPassedProjectsAgain,
	writePassedProjectsAgain,
} from "./exchange-passed.js";
import { createExchangeServer } from "./exchange-serve.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { authorityId } from "./scope-membership-cache.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import {
	filterReplicationOpsForSyncWithStatus,
	pruneReplicationOps,
	recordReplicationOp,
} from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "dev-local";
const PEER = "dev-peer";
const SPACE = "space-a";
const OTHER = "space-b";
const STAMP = "2026-12-19T00:00:00.000Z";
const peer = { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY };

let dir: string;
let db: InstanceType<typeof Database>;
let entries = 0;

const records = (garden: string) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden },
	});

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-passed-"));
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	insertTestPeer(db, PEER);
	for (const scopeId of [SPACE, OTHER]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
			scopeId,
			scopeId,
			GROUP,
			STAMP,
			STAMP,
		);
		for (const device of [LOCAL, PEER])
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
					membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
				scopeId,
				device,
				STAMP,
			);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	await records(SPACE);
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** A memory in the Space, with the change that sync would send. */
function memory(title: string, extra: { writer?: string; project?: string } = {}): number {
	const { writer = LOCAL, project = "garden" } = extra;
	const sessionId = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', ?, 'user', 'test', ?)`)
		.run(STAMP, project, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
					origin_device_id, project, metadata_json)
				VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, ?, ?)`)
			.run(
				sessionId,
				title,
				STAMP,
				STAMP,
				`key:${title}`,
				SPACE,
				SPACE,
				writer,
				project,
				toJson({ clock_device_id: writer }),
			).lastInsertRowid,
	);
	const opId = recordReplicationOp(db, {
		memoryId: id,
		opType: "upsert",
		deviceId: LOCAL,
		scopeId: SPACE,
	});
	// Later entries get later times, so that the log has them in the order they were made.
	db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(
		new Date(Date.parse(STAMP) + ++entries).toISOString(),
		opId,
	);
	return id;
}

interface Page {
	ops: ReplicationOp[];
	positions: { value: string }[];
}

/** One `read` from a place, as the peer asks for it. */
async function read(from: Record<string, unknown>) {
	const server = createExchangeServer({
		db,
		localDeviceId: LOCAL,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: join(dir, "keys"),
		now: () => 0,
	});
	const body = { space: SPACE, attempt: 1, pairing_instance_id: "reader-pairing", ...from };
	const answer = await server(peer, "read", new TextEncoder().encode(JSON.stringify(body)));
	const page = answer.body as unknown as Page;
	return {
		titles: page.ops.map((op) => op.entity_id.replace("key:", "")),
		ops: page.ops,
		next: { position: page.positions.at(-1)?.value },
	};
}

/** The place before the first change, as an earlier page would have sealed it. */
function fromStart(): Record<string, unknown> {
	memory("first");
	const row = db
		.prepare("SELECT created_at, op_id FROM replication_ops ORDER BY created_at LIMIT 1")
		.get() as { created_at: string; op_id: string };
	return { older_cursor: `${row.created_at}|${row.op_id}` };
}

const listed = () =>
	db.prepare("SELECT scope_id, project, written_through FROM passed_projects").all();
const logged = () => db.prepare("SELECT COUNT(*) FROM replication_ops").pluck().get();
const still = () => writePassedProjectsAgain(db, { now: () => 0 });
/** A clock that is past the time limit at every look after the first. */
const slowly = () => {
	let looks = 0;
	return writePassedProjectsAgain(db, { now: () => looks++ * PASSED_STEP_MS });
};

describe("a Project that the records put elsewhere", () => {
	it("is listed once when its changes are passed over, and delivered when it returns", async () => {
		const from = fromStart();
		const id = memory("kept");
		memory("also kept");
		const before = db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id);
		await records(OTHER);

		const passed = await read(from);
		await read(from);

		expect(passed.titles).toEqual([]);
		expect(listed()).toEqual([{ scope_id: SPACE, project: "garden", written_through: 0 }]);
		// Nothing is written while the record is elsewhere.
		expect(still()).toEqual({ written: 0, more: false });

		await records(SPACE);
		expect((await read(passed.next)).titles).toEqual([]);
		expect(still()).toEqual({ written: 3, more: false });

		const delivered = await read(passed.next);
		expect(delivered.titles).toEqual(["first", "kept", "also kept"]);
		expect(delivered.ops[1]).toMatchObject({ clock_rev: 1, clock_device_id: LOCAL });
		expect(db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id)).toEqual(before);
		expect(listed()).toEqual([]);
		expect(still()).toEqual({ written: 0, more: false });
	});

	it("gets only live memories that this device wrote written again", async () => {
		const from = fromStart();
		memory("from another device", { writer: "dev-other" });
		memory("of another Project", { project: "meadow" });
		const forgotten = memory("forgotten");
		await records(OTHER);
		await read(from);
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?").run(
			STAMP,
			forgotten,
		);
		await records(SPACE);
		const count = logged() as number;

		expect(still()).toEqual({ written: 1, more: false });

		expect(logged()).toBe(count + 1);
		expect(
			db.prepare("SELECT COUNT(*) FROM replication_ops WHERE op_type = 'delete'").pluck().get(),
		).toBe(0);
	});

	it("is written again in steps that each keep how far they got", async () => {
		const from = fromStart();
		for (const title of ["one", "two"]) memory(title);
		await records(OTHER);
		const passed = await read(from);
		await records(SPACE);

		expect(slowly()).toEqual({ written: 1, more: true });
		expect(listed()).toMatchObject([{ written_through: 1 }]);
		expect(slowly()).toEqual({ written: 1, more: true });
		expect(slowly()).toEqual({ written: 1, more: true });
		expect(slowly()).toEqual({ written: 0, more: false });

		expect((await read(passed.next)).titles).toEqual(["first", "one", "two"]);
		expect(listed()).toEqual([]);
	});

	it("starts over when it is passed again while it is being written", async () => {
		const from = fromStart();
		memory("one");
		await records(OTHER);
		await read(from);
		await records(SPACE);
		slowly();
		await records(OTHER);

		await read(from);

		expect(listed()).toMatchObject([{ written_through: 0 }]);
	});

	it("waits for confirmed records", async () => {
		const from = fromStart();
		memory("one");
		await records(OTHER);
		await read(from);
		await records(SPACE);
		await refreshProjectSpaceCache(
			db,
			{ coordinatorId: authorityId(COORDINATOR), groupId: GROUP },
			async () => {
				throw new Error("coordinator unreachable");
			},
		);

		expect(still()).toEqual({ written: 0, more: false });
		expect(listed()).toHaveLength(1);
	});

	it("doesn't stop pruning, and is still delivered after it", async () => {
		const from = fromStart();
		memory("one");
		await records(OTHER);
		await read(from);
		pruneReplicationOps(db, 0, 1);
		await records(SPACE);

		expect(still()).toEqual({ written: 2, more: false });
		expect(listed()).toEqual([]);
	});

	it("doesn't name the Project in what the peer can be shown", async () => {
		memory("one");
		await records(OTHER);
		const ops = db.prepare("SELECT * FROM replication_ops").all() as ReplicationOp[];
		const names: string[] = [];

		const [allowed, , skipped] = filterReplicationOpsForSyncWithStatus(db, ops, PEER, {
			localDeviceId: LOCAL,
			onProjectPassed: (_op, project) => names.push(project),
		});

		expect(allowed).toEqual([]);
		expect(names).toEqual(["garden"]);
		expect(JSON.stringify(skipped)).not.toContain("garden");
	});

	it("gives out no position when it can't be listed", async () => {
		const from = fromStart();
		memory("one");
		await records(OTHER);
		db.exec(`CREATE TRIGGER no_list BEFORE INSERT ON passed_projects
			BEGIN SELECT RAISE(ABORT, 'list refused'); END`);

		await expect(read(from)).rejects.toThrow("list refused");
	});
});

describe("writing all listed Projects again", () => {
	it("is written for every listed Project, one step after another", async () => {
		const from = fromStart();
		memory("one");
		memory("two", { project: "meadow" });
		const both = (scopeId: string) =>
			confirmTestProjectSpaces(db, {
				coordinatorUrl: COORDINATOR,
				groupId: GROUP,
				records: { garden: scopeId, meadow: scopeId },
			});
		await both(OTHER);
		await read(from);
		await both(SPACE);
		const stopped = AbortSignal.abort();

		expect(await writeAllPassedProjectsAgain(db, { signal: stopped })).toBe(0);
		expect(await writeAllPassedProjectsAgain(db)).toBe(3);

		expect(listed()).toEqual([]);
	});
});

describe("what is not listed", () => {
	it("a change that waits for its Project's first record", async () => {
		const from = fromStart();
		memory("new project", { project: "meadow" });

		expect((await read(from)).titles).toEqual([]);
		expect(listed()).toEqual([]);
	});

	it("a change that waits because the records aren't confirmed", async () => {
		const from = fromStart();
		memory("one");
		await refreshProjectSpaceCache(
			db,
			{ coordinatorId: authorityId(COORDINATOR), groupId: GROUP },
			async () => {
				throw new Error("coordinator unreachable");
			},
		);
		await read(from);

		expect(listed()).toEqual([]);
	});
});
