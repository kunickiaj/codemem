/*
 * A Project leaves a Space and comes back while its author's device is off. That device then reads
 * both changes together, moves nothing and sends nothing again. A member that applied the removal
 * notice in between has to read the Space from its start.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toJson } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, newApplyPace } from "./exchange-apply.js";
import { readExchangeLog, startExchange } from "./exchange-log.js";
import { nextSpacePage, type SpaceReadFrom } from "./exchange-page.js";
import {
	ExchangePositionRefusedError,
	type ExchangeReading,
	type OpenedExchangeStream,
	openExchangeStream,
	spaceStream,
} from "./exchange-positions.js";
import { applyRowsPage } from "./exchange-start-apply.js";
import { nextSnapshotPage, startSpaceOver } from "./exchange-start-over.js";
import {
	nextStartOverStep,
	type StartOverStep,
	saveRemovalsRead,
	saveStart,
} from "./exchange-start-reading.js";
import { newId } from "./memory-author-test-fixtures.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { applyProjectSpaceRemovals } from "./project-space-send.js";
import {
	confirmTestProjectSpaces,
	type TestProjectSpaceChange,
} from "./project-space-test-fixtures.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import {
	applyReplicationOps,
	loadReplicationOpsSince,
	recordForgottenMemoryTombstone,
	recordReplicationOp,
	setReplicationCursor,
} from "./sync-replication.js";
import {
	initTestSchema,
	insertTestPeer,
	pairedSender,
	pairedSnapshotSender,
} from "./test-utils.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const AUTHOR = "dev-ada";
/** Reads that the Project left before it comes back. */
const EARLY = "dev-bix";
/** Reads both changes together, as the author does. */
const LATE = "dev-cal";
const RED = "space-red";
const BLUE = "space-blue";
const PROJECTS = ["garden", "orchard"];
const START = Date.parse("2026-12-19T00:00:00.000Z");
const at = (hours: number) => new Date(START + hours * 60 * 60 * 1000);

type Store = InstanceType<typeof Database>;
interface Device {
	id: string;
	db: Store;
}

let dir: string;
let author: Device;
let early: Device;
let late: Device;
let made: number;

/** What the coordinator has: each Project's Space, and every change so far. */
let records: Record<string, string>;
let changes: TestProjectSpaceChange[];

function move(space: string, projects = ["garden"]): void {
	for (const project of projects) {
		changes.push({
			revision: changes.length + 1,
			project_name: project,
			left_scope_id: records[project] ?? null,
			entered_scope_id: space,
		});
		records[project] = space;
	}
}

/** Reads what the coordinator has and applies the removal notices, as every pass does first. */
async function refresh({ db }: Device): Promise<void> {
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records,
		changes,
	});
	applyProjectSpaceRemovals(db);
}

async function device(id: string): Promise<Device> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, id);
	const devices = [AUTHOR, EARLY, LATE];
	for (const peer of devices) if (peer !== id) insertTestPeer(db, peer);
	for (const scope of [RED, BLUE]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', 'now', 'now')`).run(
			scope,
			scope,
			GROUP,
		);
		for (const member of devices)
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, 'now')`).run(
				scope,
				member,
			);
	}
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, id) });
	await refresh({ id, db });
	return { id, db };
}

/** The author's new memory in red. Returns the place of its change in the author's log. */
function write(title: string, project = "garden"): string {
	const { db } = author;
	const time = new Date(START + ++made).toISOString();
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', ?, 'user', 'test', ?)`)
		.run(time, project, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
				origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', ?, 'body', ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, ?, ?)`)
		.run(
			session,
			title,
			time,
			time,
			newId(AUTHOR).replace(/.$/, String(made)),
			RED,
			RED,
			AUTHOR,
			project,
			toJson({ clock_device_id: AUTHOR }),
		);
	const op = recordReplicationOp(db, {
		memoryId: Number(lastInsertRowid),
		opType: "upsert",
		deviceId: AUTHOR,
	});
	db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(time, op);
	return `${time}|${op}`;
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-returns-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	made = 0;
	records = Object.fromEntries(PROJECTS.map((project) => [project, RED]));
	changes = [];
	author = await device(AUTHOR);
	early = await device(EARLY);
	late = await device(LATE);
	startExchange(author.db);
	readExchangeLog(author.db);
	write("memory 1");
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const { db } of [author, early, late]) db.close();
	rmSync(dir, { recursive: true, force: true });
});

interface Opened {
	reading: ExchangeReading;
	saved: OpenedExchangeStream;
}

function open({ db }: Device, space = RED): Opened {
	const of = {
		peerDeviceId: AUTHOR,
		stream: spaceStream(space),
		pairingInstanceId: readPairingInstanceId(db, AUTHOR) ?? "",
	};
	const saved = openExchangeStream(db, of, {
		writerLogId: "log",
		acceptFilterHash: "a".repeat(64),
	});
	const { attempt, savedPages } = saved;
	return { reading: { ...of, attempt, savedPages, deviceAnswers: readDeviceAnswers(db) }, saved };
}

const request = (reader: Device) => ({
	scopeId: RED,
	writer: { deviceId: AUTHOR, pairingInstanceId: "writer-pairing" },
	reader: { deviceId: reader.id, pairingInstanceId: "reader-pairing" },
});

function pageFor(reader: Device, from: SpaceReadFrom, { removalsOnly = false } = {}) {
	const page = nextSpacePage(author.db, { ...request(reader), from, removalsOnly });
	if (page.answer !== "page") throw new Error(`no page: ${page.answer}`);
	return page;
}

const store = (
	{ id, db }: Device,
	reading: ExchangeReading,
	page: ReturnType<typeof pageFor>,
	{ startingOver = false } = {},
) =>
	applySpacePage(db, {
		reading,
		page,
		localDeviceId: id,
		options: pairedSender(db, AUTHOR),
		pace: newApplyPace(),
		startingOver,
	});

/** Does one step of a start over. */
async function take(reader: Device, reading: ExchangeReading, step: StartOverStep, now: Date) {
	const { id, db } = reader;
	if (step.step === "start") {
		const answer = startSpaceOver(author.db, request(reader), { now });
		if (answer.answer !== "start") throw new Error(`no start: ${answer.answer}`);
		saveStart(db, reading, answer, { others: step.others, now });
	}
	if (step.step === "removals") {
		const from = { kind: "look_ahead", value: step.lookAhead } as const;
		const page = pageFor(reader, from, { removalsOnly: true });
		const { reading: after, stopped } = await store(reader, reading, page, { startingOver: true });
		saveRemovalsRead(db, after, { more: page.more, stopped });
	}
	if (step.step === "rows") {
		const answer = nextSnapshotPage(author.db, { ...request(reader), ...step });
		if (answer.answer !== "snapshot_page") throw new Error(`no rows: ${answer.answer}`);
		const options = pairedSnapshotSender(db, id, AUTHOR);
		applyRowsPage(db, { reading, step, answer, options, direct: true });
	}
}

/** Reads red from the author, as a pass over a direct connection does. Returns the steps it took. */
async function pass(reader: Device, hours: number): Promise<string[]> {
	const steps: string[] = [];
	for (;;) {
		const { reading, saved } = open(reader);
		const step = nextStartOverStep(reader.db, reading, saved, { direct: true, now: at(hours) });
		if (step) {
			steps.push(step.step);
			if (step.step === "later") return steps;
			await take(reader, reading, step, at(hours));
			continue;
		}
		const { position, olderCursor } = saved;
		const from: SpaceReadFrom = position
			? { kind: "position", value: position }
			: { kind: "older", value: olderCursor ?? "" };
		await store(reader, reading, pageFor(reader, from));
		return [...steps, "log"];
	}
}

const titles = ({ db }: Device) =>
	db
		.prepare("SELECT title FROM memory_items WHERE active = 1 AND scope_id = ? ORDER BY title")
		.pluck()
		.all(RED);

const FROM_THE_START = ["start", "removals", "rows", "rows", "log"];

describe("a Project that comes back to a Space", () => {
	/** Garden leaves red and comes back. Only the early member syncs in between. */
	async function leaveAndReturn(projects = ["garden"]) {
		move(BLUE, projects);
		await refresh(early);
		expect(await pass(early, 1)).toEqual(["log"]);
		move(RED, projects);
		for (const each of [author, early, late]) await refresh(each);
	}

	beforeEach(async () => {
		for (const member of [early, late]) {
			startExchange(member.db);
			expect(await pass(member, 0)).toEqual(FROM_THE_START);
			expect(titles(member)).toEqual(["memory 1"]);
		}
	});

	it("gives a member back what it dropped, and starts nothing on the others", async () => {
		await leaveAndReturn();
		expect([titles(early), titles(late)]).toEqual([[], ["memory 1"]]);

		expect(await pass(early, 2)).toEqual(FROM_THE_START);
		expect(await pass(late, 2)).toEqual(["log"]);

		expect([titles(early), titles(late)]).toEqual([["memory 1"], ["memory 1"]]);
	});

	it("starts over once for each return", async () => {
		await leaveAndReturn();
		await pass(early, 2);
		await refresh(early);
		expect(await pass(early, 24)).toEqual(["log"]);

		await leaveAndReturn();
		expect(await pass(early, 24)).toEqual(FROM_THE_START);
		expect(titles(early)).toEqual(["memory 1"]);
	});

	it("starts over once for two Projects", async () => {
		write("memory 2", "orchard");
		await pass(early, 0);
		const { attempt } = open(early).saved;

		await leaveAndReturn(PROJECTS);

		expect(open(early).saved.attempt).toBe(attempt + 1);
		await pass(early, 2);
		expect(titles(early)).toEqual(["memory 1", "memory 2"]);
	});

	it("still starts over when the start has to wait and the records are read again", async () => {
		await leaveAndReturn();
		// The first contact was a start, and the next one may follow an hour later.
		expect(await pass(early, 0)).toEqual(["later"]);
		await refresh(early);
		expect(titles(early)).toEqual([]);

		expect(await pass(early, 1)).toEqual(FROM_THE_START);
		expect(titles(early)).toEqual(["memory 1"]);
	});

	it("doesn't let a page that was asked for before save its position", async () => {
		const { reading, saved } = open(early);
		const page = pageFor(early, { kind: "position", value: saved.position ?? "" });
		await leaveAndReturn();

		await expect(store(early, reading, page)).rejects.toThrow(ExchangePositionRefusedError);
		expect(open(early).saved.position).toBeNull();
	});

	it("doesn't bring back what was forgotten on the member's device", async () => {
		write("memory 2");
		await pass(early, 0);
		const { db } = early;
		const id = db
			.prepare("SELECT id FROM memory_items WHERE title = 'memory 2'")
			.pluck()
			.get() as number;
		db.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1,
			metadata_json = ? WHERE id = ?`).run(
			at(1).toISOString(),
			at(1).toISOString(),
			toJson({ clock_device_id: EARLY }),
			id,
		);
		recordForgottenMemoryTombstone(db, id, EARLY);

		await leaveAndReturn();

		expect(await pass(early, 2)).toEqual(FROM_THE_START);
		expect(titles(early)).toEqual(["memory 1"]);
	});
});

describe("the first contact of the exchange", () => {
	/** Both members read the memory with an earlier release, which kept its own position. */
	beforeEach(() => {
		const place = write("memory 2");
		const [ops] = loadReplicationOpsSince(author.db, null, 100, AUTHOR, RED);
		for (const { id, db } of [early, late]) {
			applyReplicationOps(db, ops, id, undefined, pairedSender(db, AUTHOR));
			for (const space of [RED, BLUE])
				setReplicationCursor(db, AUTHOR, { lastApplied: place }, space);
		}
	});

	it("goes on from the earlier position when no Project came back", async () => {
		move(BLUE, ["orchard"]);
		await refresh(early);
		startExchange(early.db);
		expect(open(early, BLUE).saved.olderCursor).not.toBeNull();
		expect(await pass(early, 0)).toEqual(["log"]);
		expect(titles(early)).toEqual(["memory 1", "memory 2"]);
	});

	it("finds what a member already misses", async () => {
		move(BLUE);
		await refresh(early);
		move(RED);
		for (const each of [author, early]) await refresh(each);
		expect(titles(early)).toEqual([]);

		startExchange(early.db);
		// The Space that the Project only passed through goes on.
		expect(open(early, BLUE).saved.olderCursor).not.toBeNull();
		expect(await pass(early, 0)).toEqual(FROM_THE_START);
		expect(titles(early)).toEqual(["memory 1", "memory 2"]);
	});

	it("starts over once without need on a device that read both changes together", async () => {
		move(BLUE);
		move(RED);
		for (const each of [author, late]) await refresh(each);
		expect(titles(late)).toEqual(["memory 1", "memory 2"]);

		startExchange(late.db);
		expect(await pass(late, 0)).toEqual(FROM_THE_START);
		expect(await pass(late, 24)).toEqual(["log"]);
		expect(titles(late)).toEqual(["memory 1", "memory 2"]);
	});
});
