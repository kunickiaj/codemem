import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { readDeviceAnswers } from "./device-answers.js";
import { startExchange } from "./exchange-log.js";
import { exchangeFilterHash } from "./exchange-page.js";
import { writePassedProjectsAgain } from "./exchange-passed.js";
import { type ExchangeReading, openExchangeStream, spaceStream } from "./exchange-positions.js";
import { checkSpacePosition } from "./exchange-sealed-position.js";
import {
	createExchangeServer,
	type ExchangeAnswer,
	type ExchangeServerOptions,
} from "./exchange-serve.js";
import {
	countStart,
	forgetForStartOver,
	nextStartOverStep,
	saveRemovalsRead,
	saveRowsPage,
	saveStart,
} from "./exchange-start-reading.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import { refreshProjectSpaceCache } from "./project-space-cache.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import {
	confirmTestProjectSpaces,
	installTestPendingSpaceMove,
} from "./project-space-test-fixtures.js";
import { authorityId } from "./scope-membership-cache.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { recordReplicationOp, setSyncResetState } from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const LOCAL = "dev-local";
const PEER = "dev-peer";
const SPACE = "space-a";
/** A Space of this device that the peer is no member of. */
const CLOSED = "space-b";
const STAMP = "2026-12-19T00:00:00.000Z";
const THEIRS = "reader-pairing";
const peer = { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY };

let dir: string;
let db: InstanceType<typeof Database>;
let made = 0;
let entries = 0;

/** Later entries get later times, so that the log has them in the order they were made. */
const nextTime = () => new Date(Date.parse(STAMP) + ++entries).toISOString();

function inOrder(opId: string): string {
	db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
	return opId;
}

function useConfig(config: Record<string, unknown>) {
	const path = join(dir, `config-${made++}.json`);
	writeFileSync(path, JSON.stringify(config));
	vi.stubEnv("CODEMEM_CONFIG", path);
}

const confirmRecords = () =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: SPACE },
	});

const loseCoordinator = () =>
	refreshProjectSpaceCache(
		db,
		{ coordinatorId: authorityId(COORDINATOR), groupId: GROUP },
		async () => {
			throw new Error("coordinator unreachable");
		},
	);

function addSpace(scopeId: string, members: string[]) {
	db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		VALUES (?, ?, 'team', 'coordinator', 'coordinator-1', ?, 1, 'active', ?, ?)`).run(
		scopeId,
		scopeId,
		GROUP,
		STAMP,
		STAMP,
	);
	for (const device of members)
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`).run(
			scopeId,
			device,
			STAMP,
		);
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-exchange-serve-"));
	db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, LOCAL);
	insertTestPeer(db, PEER);
	addSpace(SPACE, [LOCAL, PEER]);
	addSpace(CLOSED, [LOCAL]);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
	useConfig({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP });
	await confirmRecords();
});

afterEach(() => {
	vi.unstubAllEnvs();
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

/** This device's own shared memory in the Space, with the change that sync would send. */
function memory(title: string, body = "body"): { id: number; op: string } {
	const sessionId = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', 'garden', 'user', 'test', ?)`)
		.run(STAMP, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	const id = Number(
		db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
					import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
					origin_device_id, project, metadata_json)
				VALUES (?, 'discovery', ?, ?, ?, ?, ?, 1, 1, 'shared', ?, 'shared', ?, ?, 'garden', ?)`)
			.run(
				sessionId,
				title,
				body,
				STAMP,
				STAMP,
				`key:${title}`,
				SPACE,
				SPACE,
				LOCAL,
				toJson({ clock_device_id: LOCAL }),
			).lastInsertRowid,
	);
	const op = inOrder(
		recordReplicationOp(db, { memoryId: id, opType: "upsert", deviceId: LOCAL, scopeId: SPACE }),
	);
	return { id, op };
}

const memories = (count: number, prefix = "m") =>
	Array.from({ length: count }, (_, i) => memory(`${prefix}-${String(i).padStart(3, "0")}`));

/** Forgets a memory of its own, so that the log gets a removal. */
function forgotten(title: string): string {
	const { id } = memory(title);
	db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, rev = 2 WHERE id = ?").run(
		STAMP,
		id,
	);
	return inOrder(
		recordReplicationOp(db, { memoryId: id, opType: "delete", deviceId: LOCAL, scopeId: SPACE }),
	);
}

const serve = (options: Partial<ExchangeServerOptions> = {}) =>
	createExchangeServer({
		db,
		localDeviceId: LOCAL,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: join(dir, "keys"),
		now: () => 0,
		...options,
	});

const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));

const readBody = (extra: Record<string, unknown> = {}) => ({
	space: SPACE,
	attempt: 3,
	pairing_instance_id: THEIRS,
	...extra,
});

const read = (extra: Record<string, unknown> = {}, server = serve()) =>
	server(peer, "read", encode(readBody(extra)));

/** The place before the first change, as an earlier page would have sealed it. */
function fromStart(): Record<string, unknown> {
	const first = memory("first");
	const row = db
		.prepare("SELECT created_at, op_id FROM replication_ops WHERE op_id = ?")
		.get(first.op) as { created_at: string; op_id: string };
	return { older_cursor: `${row.created_at}|${row.op_id}` };
}

interface Page {
	answer: string;
	ops: ReplicationOp[];
	positions: { after: number; kind: "position" | "look_ahead"; value: string }[];
	more: boolean;
	held_back: boolean;
}

const page = (answer: ExchangeAnswer) => answer.body as unknown as Page;
const titles = (answer: ExchangeAnswer) =>
	page(answer).ops.map((op) => op.entity_id.replace("key:", ""));
const kinds = (answer: ExchangeAnswer) =>
	page(answer).positions.map(({ after, kind }) => [after, kind]);
const last = (answer: ExchangeAnswer) => page(answer).positions.at(-1)?.value;

/** The log entry up to which a position of the given kind goes. */
function placeOf(value: string | undefined, purpose: "position" | "look_ahead" = "position") {
	const checked = checkSpacePosition(
		db,
		{
			scopeId: SPACE,
			filterHash: exchangeFilterHash(db, PEER),
			purpose,
			writer: { deviceId: LOCAL, pairingInstanceId: readPairingInstanceId(db, PEER) ?? "" },
			reader: { deviceId: PEER, pairingInstanceId: THEIRS },
		},
		value,
	);
	return checked.answer === "good" ? checked.place.split("|")[1] : checked.answer;
}

const changes = () => db.prepare("SELECT total_changes()").pluck().get();

describe("who is answered", () => {
	it("refuses a device without a pairing or with another key", async () => {
		const server = serve();
		const body = encode({ spaces: [SPACE] });
		for (const unknown of [
			{ deviceId: "dev-other", publicKey: CANONICAL_PUBLIC_KEY },
			{ deviceId: PEER, publicKey: "ssh-ed25519 another" },
		])
			expect(await server(unknown, "authorize", body)).toEqual({
				status: 401,
				body: { error: "unauthorized" },
			});
	});

	it("answers `unsupported` for a kind of request that it doesn't know", async () => {
		for (const kind of ["snapshot", "compare", "constructor"])
			expect(await serve()(peer, kind, encode({}))).toMatchObject({
				status: 200,
				body: { answer: "unsupported" },
			});
	});

	it("answers `no` with the same bytes, whatever the reason", async () => {
		const answers: string[] = [];
		const ask = async (extra: Record<string, unknown> = {}) =>
			answers.push(JSON.stringify((await read({ space: "space-c", ...extra })).body));
		await ask();
		await ask({ position: "not a position" });
		addSpace("space-c", [LOCAL]);
		await ask();
		db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?").run(
			"space-c",
		);
		await ask();
		expect(new Set(answers)).toEqual(
			new Set([JSON.stringify({ answer: "no", space: "space-c", attempt: 3 })]),
		);
	});
});

describe("a device that doesn't answer the exchange", () => {
	const body = encode({ spaces: [SPACE] });

	it.each(["off", "other_pair_kind"] as const)(
		"tells a pinned peer `%s` and no more",
		async (why) => {
			const asked: string[] = [];
			const server = serve({
				closedTo: (peerDeviceId) => {
					asked.push(peerDeviceId);
					return why;
				},
			});
			const before = changes();

			const answer = await server(peer, "authorize", body);

			expect(answer).toMatchObject({ status: 200 });
			expect(answer.body).toEqual({ answer: why });
			expect(changes()).toBe(before);
			expect(asked).toEqual([PEER]);
			answer.release?.();
		},
	);

	it("tells an unknown device nothing about it", async () => {
		const server = serve({ closedTo: () => "off" });

		const answer = await server({ deviceId: PEER, publicKey: "ssh-ed25519 x" }, "authorize", body);

		expect(answer).toEqual({ status: 401, body: { error: "unauthorized" } });
	});
});

describe("request size", () => {
	it("refuses a request over 1 MiB before reading it", async () => {
		for (const kind of ["read", "authorize", "snapshot"])
			expect(await serve()(peer, kind, new Uint8Array(1024 * 1024 + 1))).toMatchObject({
				status: 413,
				body: { error: "payload_too_large" },
			});
		expect((await serve()(peer, "read", new Uint8Array(1024 * 1024))).status).toBe(400);
	});
});

describe("how much one peer can ask", () => {
	const ask = (server: ReturnType<typeof serve>) =>
		server(peer, "authorize", encode({ spaces: [SPACE] }));
	const later = { status: 200, body: { answer: "later" } };

	it("says `later` while four answers wait to be sent, until their connections end", async () => {
		const server = serve();
		const unsent = await Promise.all([1, 2, 3, 4].map(() => ask(server)));
		const before = changes();
		expect(await ask(server)).toEqual(later);
		expect(changes()).toBe(before);
		for (const answer of unsent) answer.release?.();
		expect((await ask(server)).body).toHaveProperty("spaces");
	});

	it("frees a slot when its request times out", async () => {
		let time = 0;
		const server = serve({ now: () => time });
		for (let i = 0; i < 4; i++) await ask(server);
		time = 59_999;
		expect(await ask(server)).toEqual(later);
		time = 60_000;
		expect((await ask(server)).body).toHaveProperty("spaces");
	});

	it("frees a slot when a request fails", async () => {
		const server = serve();
		db.exec("ALTER TABLE exchange_positions RENAME TO gone");
		for (let i = 0; i < 5; i++) await expect(ask(server)).rejects.toThrow("exchange_positions");
	});

	it("answers 120 requests a minute, of any kind and size", async () => {
		const server = serve();
		const oversized = new Uint8Array(1024 * 1024 + 1);
		for (let i = 0; i < 40; i++) {
			(await ask(server)).release?.();
			(await server(peer, "snapshot", encode({}))).release?.();
			(await server(peer, "read", oversized)).release?.();
		}
		expect(await ask(server)).toEqual(later);
		expect(await server(peer, "snapshot", encode({}))).toEqual(later);
		expect(await server(peer, "read", oversized)).toEqual(later);
	});
});

describe("authorize", () => {
	const authorize = (spaces: unknown, server = serve()) =>
		server(peer, "authorize", encode({ spaces }));

	it("answers each Space with this device's place in the peer's log, and writes nothing", async () => {
		const server = serve();
		const before = changes();
		const answer = await authorize([SPACE, CLOSED, "space-unknown"], server);
		expect(answer.body).toEqual({
			log_id: expect.any(String),
			pairing_instance_id: readPairingInstanceId(db, PEER),
			supports: ["authorize", "read", "write", "notices"],
			spaces: [
				{ space: SPACE, answer: "ready", position: null, attempt: 1 },
				{ space: CLOSED, answer: "no" },
				{ space: "space-unknown", answer: "no" },
			],
		});
		expect(answer.recheck?.()).toBeNull();
		expect(changes()).toBe(before);
	});

	it("says `removals_only` while the content of the Space waits", async () => {
		const spaceAnswer = async () =>
			((await authorize([SPACE])).body.spaces as { answer: string }[])[0]?.answer;
		await loseCoordinator();
		expect(await spaceAnswer()).toBe("removals_only");
		await confirmRecords();
		expect(await spaceAnswer()).toBe("ready");
		useConfig({});
		expect(await spaceAnswer()).toBe("removals_only");
	});

	it("refuses a list that is too long, names a Space twice or isn't a list", async () => {
		const many = Array.from({ length: 501 }, (_, i) => `space-${i}`);
		for (const spaces of [many, [SPACE, SPACE], [""], [1], SPACE, undefined])
			expect(await authorize(spaces)).toMatchObject({
				status: 400,
				body: { error: "invalid_request" },
			});
		expect((await authorize(many.slice(1))).status).toBe(200);
		expect((await serve()(peer, "authorize", new TextEncoder().encode("{"))).status).toBe(400);
		expect(await serve()(peer, "authorize", new Uint8Array(128 * 1024 + 1))).toMatchObject({
			status: 413,
			body: { error: "payload_too_large" },
		});
	});

	it("answers anew when access changed before the answer went out", async () => {
		const answer = await authorize([SPACE]);
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(PEER);
		expect(answer.recheck?.()?.body.spaces).toEqual([{ space: SPACE, answer: "no" }]);
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});
});

describe("read", () => {
	it("seals a place after every ten changes and at the end, and goes on from each", async () => {
		const from = fromStart();
		memories(25);
		const first = await read(from);
		expect(first.body).toMatchObject({ answer: "page", space: SPACE, attempt: 3 });
		expect(page(first)).toMatchObject({ more: false, held_back: false });
		expect(page(first).ops).toHaveLength(25);
		expect(kinds(first)).toEqual([
			[10, "position"],
			[20, "position"],
			[25, "position"],
		]);

		const middle = await read({ position: page(first).positions[1]?.value });
		expect(titles(middle)).toEqual(["m-020", "m-021", "m-022", "m-023", "m-024"]);

		const before = changes();
		const end = await read({ position: last(first) });
		expect(page(end)).toMatchObject({ ops: [], more: false, positions: [{ after: 0 }] });
		expect(changes()).toBe(before);
	});

	it("ends a page at 500 changes or 768 KB, and sends a larger change alone", async () => {
		const from = fromStart();
		memory("big-1", "x".repeat(500 * 1024));
		memory("big-2", "x".repeat(500 * 1024));
		memory("larger", "x".repeat(1024 * 1024));
		const first = await read(from);
		expect(titles(first)).toEqual(["big-1"]);
		const second = await read({ position: last(first) });
		expect(titles(second)).toEqual(["big-2"]);
		const third = await read({ position: last(second) });
		expect(titles(third)).toEqual(["larger"]);
		expect(page(third).more).toBe(false);

		memories(501);
		const long = await read({ position: last(third) });
		expect(page(long).ops).toHaveLength(500);
		expect(page(long).more).toBe(true);
	});

	it("names a change that no reply can carry, and stays in front of it", async () => {
		const from = fromStart();
		memory("small");
		memory("too-large", "x".repeat(17 * 1024 * 1024));
		const first = await read(from);
		expect(titles(first)).toEqual(["small"]);
		expect(page(first).more).toBe(true);
		const second = await read({ position: last(first) });
		expect(second.status).toBe(409);
		expect(second.body).toMatchObject({ error: "sync_entry_too_large" });
	});

	it("gets past log entries on every page, however long that takes", async () => {
		const from = fromStart();
		memories(150);
		let time = 0;
		const server = serve({ now: () => (time += 60_000) });
		const first = await read(from, server);
		expect(page(first).ops).toHaveLength(100);
		expect(page(first).more).toBe(true);
		const second = await read({ position: last(first) }, server);
		expect(page(second).ops).toHaveLength(50);
		expect(page(second).more).toBe(false);
	});

	it("reads a log whose entries have long IDs to the end, also across a restart", async () => {
		// Made for imported memories, as a backfill names them after their import keys.
		const longId = (n: number) => `backfill:memory_item:${"k".repeat(5000)}:${n}`;
		const imported = db.transaction(() =>
			Array.from({ length: 601 }, (_, n) => {
				const { id } = memory(`imported-${n}`);
				db.prepare("DELETE FROM replication_ops WHERE entity_id = ?").run(`key:imported-${n}`);
				const op = { memoryId: id, opType: "upsert" as const, deviceId: LOCAL, scopeId: SPACE };
				recordReplicationOp(db, { ...op, opId: longId(n) });
				// Seven share each time, so the ID decides their order.
				const at = new Date(Date.parse(STAMP) + Math.floor(n / 7)).toISOString();
				db.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(at, longId(n));
				return { at, opId: longId(n) };
			}),
		)();
		imported.sort((a, b) => a.at.localeCompare(b.at) || (a.opId < b.opId ? -1 : 1));
		const [first, ...rest] = imported;
		let from: Record<string, unknown> = { older_cursor: `${first?.at}|${first?.opId}` };
		const got: string[] = [];
		let pages = 0;
		let more = true;
		while (more && pages < 50) {
			const answer = await read(from);
			const { ops, positions } = page(answer);
			// Every other time, the reader stops inside the page, as it may.
			const stop = pages % 2 === 0 ? positions.at(-1) : (positions[1] ?? positions.at(-1));
			got.push(...ops.slice(0, stop?.after).map((op) => op.op_id));
			from = { position: stop?.value };
			more = page(answer).more || (stop?.after ?? 0) < ops.length;
			if (++pages === 3) {
				const restarted = new Database(db.serialize());
				db.close();
				db = restarted;
			}
		}
		expect(got).toEqual(rest.map((entry) => entry.opId));
		expect(pages).toBeGreaterThan(3);
	});

	it("looks through 20,000 log entries at most", async () => {
		const from = fromStart();
		const insert = db.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type,
				payload_json, clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			VALUES (?, 'memory_item', ?, 'upsert', NULL, 1, @at, @device, @device, ?, @space)`);
		db.transaction(() => {
			for (let i = 0; i < 20_001; i++) {
				const at = nextTime();
				insert.run(`filler-${i}`, `missing-${i}`, at, { at, device: LOCAL, space: SPACE });
			}
		})();
		const first = await read(from);
		expect(page(first)).toMatchObject({ ops: [], more: true });
		expect(placeOf(last(first))).toBe("filler-19999");
		expect(page(await read({ position: last(first) })).more).toBe(false);
	});
});

describe("read: where the reader goes on", () => {
	it("sends removals only when asked to look ahead, and keeps those places apart", async () => {
		const from = fromStart();
		memory("content");
		forgotten("gone");
		const ahead = await read({ ...from, removals_only: true });
		expect(page(ahead).ops.map((op) => op.op_type)).toEqual(["delete"]);
		expect(kinds(ahead)).toEqual([[1, "look_ahead"]]);
		expect((await read({ position: last(ahead) })).body).toMatchObject({ answer: "bad_position" });
		expect(page(await read({ look_ahead: last(ahead) }))).toMatchObject({ ops: [], more: false });
	});

	it("keeps the position in front of content that waits, and still sends removals", async () => {
		const from = fromStart();
		forgotten("gone-1");
		const waiting = memory("waiting");
		forgotten("gone-2");
		await loseCoordinator();
		const answer = await read(from);
		expect(page(answer)).toMatchObject({ held_back: true, more: false });
		expect(page(answer).ops.map((op) => op.op_type)).toEqual(["delete", "delete"]);
		expect(kinds(answer)).toEqual([
			[1, "position"],
			[2, "look_ahead"],
		]);
		const [kept, ahead] = page(answer).positions;
		await confirmRecords();
		const again = await read({ position: kept?.value });
		expect(page(again).ops.map((op) => op.op_id)).toContain(waiting.op);
		expect(placeOf(ahead?.value)).toBe("bad_position");
	});

	it("keeps the position in front of a removal that is held", async () => {
		const from = fromStart();
		const before = from.older_cursor as string;
		const held = forgotten("gone");
		installTestPendingSpaceMove(db, {
			coordinatorId: "coordinator-1",
			groupId: GROUP,
			sourceScopeId: SPACE,
			projectName: "garden",
			deviceId: LOCAL,
		});
		const answer = await read({ position: undefined, older_cursor: before });
		expect(page(answer)).toMatchObject({ ops: [], held_back: true });
		expect(kinds(answer)).toEqual([
			[0, "position"],
			[0, "look_ahead"],
		]);
		const [kept, ahead] = page(answer).positions;
		expect(placeOf(kept?.value)).toBe(before.split("|")[1]);
		expect(placeOf(ahead?.value, "look_ahead")).toBe(held);
	});

	it("starts over without a position, past the pruned end and after a changed filter", async () => {
		const from = fromStart();
		memory("content");
		const startOver = (reason: string) => ({ answer: "start_over", reason });
		expect((await read()).body).toMatchObject(startOver("no_position"));
		expect((await read({ older_cursor: `${STAMP}|unknown` })).body).toMatchObject(
			startOver("no_position"),
		);
		const position = last(await read(from));
		expect((await read({ position: `${position?.slice(1)}A` })).body).toMatchObject({
			answer: "bad_position",
		});

		db.prepare("UPDATE sync_peers SET projects_exclude_json = '[\"orchard\"]'").run();
		expect((await read({ position })).body).toMatchObject(startOver("filter_changed"));
		setSyncResetState(db, { retained_floor_cursor: "9999-01-01T00:00:00.000Z|op" }, SPACE);
		expect((await read({ position })).body).toMatchObject(startOver("pruned"));
	});

	it("refuses a request that doesn't say where to go on in one way", async () => {
		for (const extra of [
			{ position: "a", older_cursor: "b" },
			{ position: 1 },
			{ attempt: -1 },
			{ space: "" },
			{ pairing_instance_id: undefined },
			{ removals_only: "yes" },
		])
			expect(await read(extra)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
	});
});

describe("right before a page goes out", () => {
	it("leaves out content that may no longer go, and every place at or after it", async () => {
		const from = fromStart();
		const sent = memories(12);
		forgotten("gone");
		const answer = await read(from);
		expect(answer.recheck?.()).toBeNull();

		db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(sent[10]?.id);
		const revised = answer.recheck?.();
		const body = revised?.body as unknown as Page;
		expect(body.ops.map((op) => op.entity_id)).toEqual([
			...page(answer)
				.ops.map((op) => op.entity_id)
				.filter((key) => key !== "key:m-010"),
		]);
		expect(body.positions.map((position) => position.after)).toEqual([10]);
		expect(body.more).toBe(true);
	});

	it("answers `no` once the peer may not read the Space", async () => {
		const from = fromStart();
		memory("content");
		const answer = await read(from);
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(PEER);
		expect(answer.recheck?.()?.body).toEqual({ answer: "no", space: SPACE, attempt: 3 });
	});

	it("answers nothing once the pairing is gone", async () => {
		const answer = await read(fromStart());
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});
});

describe("a change through another connection while a page waits to go out", () => {
	let elsewhere: InstanceType<typeof Database>;
	// A second connection needs a file, and only changes from one show up as another's.
	beforeEach(async () => {
		const path = join(dir, "store.sqlite");
		await db.backup(path);
		db.close();
		db = new Database(path);
		elsewhere = new Database(path);
	});
	afterEach(() => elsewhere.close());

	const run = (sql: string) => elsewhere.prepare(sql).run();
	const CHANGES = {
		"the two unpair": () => run("DELETE FROM sync_peers"),
		"a memory turns Only me": () =>
			run("UPDATE memory_items SET visibility = 'private' WHERE title = 'second'"),
		"the Project is filtered out": () =>
			run("UPDATE sync_peers SET projects_exclude_json = '[\"garden\"]'"),
		"the settings file filters the Project out": () =>
			useConfig({
				sync_coordinator_url: COORDINATOR,
				sync_coordinator_group: GROUP,
				sync_projects_exclude: ["garden"],
			}),
		"something else is written": () => run("UPDATE sessions SET tool_version = 'other'"),
	};
	const sentTitles = (body: Record<string, unknown> | undefined) =>
		["first", "second"].filter((title) => JSON.stringify(body).includes(`key:${title}`));

	const PAGES = {
		"a page of changes": async () => {
			const from = fromStart();
			memory("second");
			return read(from);
		},
		"a page of a first read": async () => {
			memory("first");
			memory("second");
			return rows(started(await startOver()));
		},
	};

	describe.each(Object.keys(PAGES) as (keyof typeof PAGES)[])("%s", (kind) => {
		/** What goes out for a prepared page once `change` has happened. */
		async function goingOut(change: keyof typeof CHANGES) {
			const answer = await PAGES[kind]();
			expect(answer.body).toMatchObject({ answer: expect.stringMatching(/page/) });
			expect(JSON.stringify(answer.body)).toContain("key:second");
			CHANGES[change]();
			return answer.recheck?.() ?? answer;
		}

		it("isn't sent once the two unpair", async () => {
			const out = await goingOut("the two unpair");
			expect(out.status).toBe(401);
			expect(sentTitles(out.body)).toEqual([]);
		});

		it("goes without a memory that turned Only me", async () => {
			const out = await goingOut("a memory turns Only me");
			expect(sentTitles(out.body)).not.toContain("second");
		});

		it.each(["the Project is filtered out", "the settings file filters the Project out"] as const)(
			"goes without content once %s",
			async (change) => {
				expect(sentTitles((await goingOut(change)).body)).toEqual([]);
			},
		);

		it("goes as it was when something else is written", async () => {
			expect(sentTitles((await goingOut("something else is written")).body)).toContain("second");
		});
	});
});

/** A memory of a third device in the Space. */
function othersMemory(title: string): void {
	const { id } = memory(title);
	db.prepare("UPDATE memory_items SET origin_device_id = 'dev-third' WHERE id = ?").run(id);
}

const direct = { ...peer, direct: true };
const startBody = (space = SPACE) => encode(readBody({ space, start_over: true }));

interface Start {
	answer: string;
	mark: string;
	removals_from: string;
	page: string;
	others_page: string;
}

const startOver = (space = SPACE, server = serve(), from = peer) =>
	server(from, "read", startBody(space));
const started = (answer: ExchangeAnswer) => answer.body as unknown as Start;

interface Rows {
	answer: string;
	items: { entity_id: string }[];
	next: string | null;
}

interface RowsAsked {
	mark: string;
	page: string | null;
	others?: boolean;
}

const rows = (snapshot: RowsAsked, extra: Record<string, unknown> = {}, from = peer) =>
	serve()(from, "read", encode(readBody({ snapshot, ...extra })));
const rowsBody = (answer: ExchangeAnswer) => answer.body as unknown as Rows;
const keys = (answer: ExchangeAnswer) =>
	rowsBody(answer).items.map((item) => item.entity_id.replace("key:", ""));

/** Every page from the first one on. */
async function allRows(asked: RowsAsked, from = peer): Promise<string[]> {
	const seen: string[] = [];
	for (let page = asked.page; page; ) {
		const answer = await rows({ ...asked, page }, {}, from);
		seen.push(...keys(answer));
		page = rowsBody(answer).next;
	}
	return seen;
}

describe("starting over: what is read", () => {
	it("gives every row in pages, then what changed since the start", async () => {
		const made = memories(250);
		const start = started(await startOver());
		expect(start).toMatchObject({ answer: "start" });

		const first = await rows(start);
		expect(rowsBody(first).next).not.toBeNull();
		const later = memory("later");
		// A row that may have been read already is forgotten while the pages are read.
		db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?, rev = 2 WHERE id = ?").run(
			STAMP,
			made[0]?.id,
		);
		const removal = inOrder(
			recordReplicationOp(db, {
				memoryId: made[0]?.id ?? 0,
				opType: "delete",
				deviceId: LOCAL,
				scopeId: SPACE,
			}),
		);

		const seen = await allRows(start);
		expect(new Set(seen).size).toBe(seen.length);
		expect(seen).toEqual(
			expect.arrayContaining(made.slice(1).map((_, i) => `m-${String(i + 1).padStart(3, "0")}`)),
		);
		const after = page(await read({ position: start.mark })).ops;
		expect(after.map((op) => op.op_id)).toEqual([later.op, removal]);
	});

	it("reads the removals that are still in the log ahead of the rows", async () => {
		memory("kept");
		const removal = forgotten("gone");
		const start = started(await startOver());
		const ahead = await read({ look_ahead: start.removals_from, removals_only: true });
		expect(page(ahead).ops.map((op) => op.op_id)).toEqual([removal]);
	});

	it("gives rows of other devices only over a direct connection", async () => {
		memory("own");
		othersMemory("passed-on");
		const relay = started(await startOver());
		expect(await allRows(relay)).toEqual(["own"]);
		expect((await rows({ ...relay, others: true })).body).toMatchObject({ answer: "no" });

		const start = started(await startOver(SPACE, serve(), direct));
		expect(await allRows(start, direct)).toEqual(["own"]);
		const passedOn = { mark: start.mark, page: start.others_page, others: true };
		expect(await allRows(passedOn, direct)).toEqual(["passed-on"]);
	});
});

describe("starting over: a page token", () => {
	const startedWithPages = async () => {
		memories(150);
		const start = started(await startOver());
		return { mark: start.mark, page: rowsBody(await rows(start)).next };
	};

	it("opens only for the Space, reader, mark and rows that it was made for", async () => {
		const asked = await startedWithPages();
		addSpace("space-c", [LOCAL, PEER]);
		const other = started(await startOver());
		const bad = { answer: "bad_position" };
		expect((await rows(asked, { pairing_instance_id: "another" })).body).toMatchObject(bad);
		expect((await rows({ ...asked, mark: other.mark })).body).toMatchObject(bad);
		expect((await rows({ ...asked, others: true }, {}, direct)).body).toMatchObject(bad);
		expect((await rows(asked, { space: "space-c" })).body).not.toMatchObject({
			answer: "snapshot_page",
		});
		expect(rowsBody(await rows(asked)).answer).toBe("snapshot_page");
	});

	it("fits into a request whatever the length of the key that it goes on after", async () => {
		const made = memories(2);
		const long = `key:x${"x".repeat(800_000)}`;
		db.prepare("UPDATE memory_items SET import_key = ? WHERE id = ?").run(long, made[1]?.id);
		memory("y");
		const start = started(await startOver());
		const first = await rows(start);
		const second = await rows({ mark: start.mark, page: rowsBody(first).next });
		const next = rowsBody(second).next;
		expect(next?.length).toBeLessThan(3_000);
		expect(keys(await rows({ mark: start.mark, page: next }))).toEqual(["y"]);

		db.prepare("UPDATE memory_items SET import_key = 'key:renamed' WHERE id = ?").run(made[1]?.id);
		expect((await rows({ mark: start.mark, page: next })).body).toMatchObject({
			answer: "start_over",
			reason: "restored",
		});
	});

	it("ends with the filter and with a log that was pruned past the start", async () => {
		const asked = await startedWithPages();
		db.prepare("UPDATE sync_peers SET projects_exclude_json = ?").run(toJson(["other"]));
		expect((await rows(asked)).body).toMatchObject({
			answer: "start_over",
			reason: "filter_changed",
		});
		db.prepare("UPDATE sync_peers SET projects_exclude_json = NULL").run();
		setSyncResetState(db, { retained_floor_cursor: "9999-01-01T00:00:00.000Z|op" }, SPACE);
		expect((await rows(asked)).body).toMatchObject({ answer: "start_over", reason: "pruned" });
	});

	it("gives nothing once the peer may not read the Space, and waits while the content waits", async () => {
		const asked = await startedWithPages();
		const answer = await rows(asked);
		await loseCoordinator();
		expect((await rows(asked)).body).toMatchObject({ answer: "wait" });
		expect(answer.recheck?.()?.body).toMatchObject({ answer: "wait" });
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(PEER);
		expect((await rows(asked)).body).toMatchObject({ answer: "no" });
		expect(answer.recheck?.()?.body).toMatchObject({ answer: "no" });
	});

	it("is checked again right before the page goes out", async () => {
		const sent = memories(3);
		const answer = await rows(started(await startOver()));
		expect(answer.recheck?.()).toBeNull();
		db.prepare("UPDATE memory_items SET visibility = 'private' WHERE id = ?").run(sent[1]?.id);
		const revised = answer.recheck?.();
		expect(revised && keys(revised)).toEqual(["m-000", "m-002"]);
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});

	it("waits for a source that the server holds back", async () => {
		memory("held");
		const start = started(await startOver());
		const held = serve({ legacySourceScopes: new Set([SPACE]) });
		const answer = await held(peer, "read", encode(readBody({ snapshot: start })));
		expect(answer.body).toMatchObject({ answer: "wait" });
		expect(rowsBody(await rows(start)).answer).toBe("snapshot_page");
	});

	it("looks at no more than a set number of rows for one page, and still reaches the end", async () => {
		const { id } = memory("template");
		db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
			INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, scope_id, origin_device_id, metadata_json)
			SELECT session_id, kind, title, body_text, created_at, updated_at,
				printf('a:%05d', n.i), 1, 1, 'private', scope_id, origin_device_id, metadata_json
			FROM memory_items, n WHERE id = ?`).run(id);
		const start = started(await startOver());
		const first = await rows(start);
		expect(keys(first)).toEqual([]);
		expect(rowsBody(first).next).not.toBeNull();
		expect(await allRows(start)).toEqual(["template"]);
	});

	it("refuses a request that asks for a start and for something else", async () => {
		for (const body of [
			{ start_over: "yes" },
			{ start_over: true, position: "a" },
			{ start_over: true, snapshot: { mark: "a", page: "b" } },
			{ snapshot: { mark: "a" } },
			{ snapshot: { mark: "a", page: "b", others: 1 } },
		])
			expect((await read(body)).status).toBe(400);
	});
});

describe("starting over: how often", () => {
	const answers = async (times: number, today: string) => {
		const given: string[] = [];
		for (let asked = 0; asked < times; asked++) {
			const server = serve({ today: () => new Date(today) });
			given.push(started(await startOver(SPACE, server)).answer);
		}
		return given;
	};

	it("allows four starts a day in each Space, also all at once, and keeps count past unpairing", async () => {
		const spaces = ["space-c", "space-d", "space-e", "space-f", "space-g"];
		for (const space of spaces) addSpace(space, [LOCAL, PEER]);
		await refreshTestScopeRows(db, {}, { keysDir: join(dir, "keys") });
		for (const space of [SPACE, ...spaces])
			expect(started(await startOver(space)).answer).toBe("start");
		expect(await answers(4, new Date().toISOString())).toEqual([
			"start",
			"start",
			"start",
			"start_later",
		]);
		db.prepare("DELETE FROM sync_peers").run();
		insertTestPeer(db, PEER);
		expect(started(await startOver()).answer).toBe("start_later");
		expect(started(await startOver("space-c")).answer).toBe("start");
	});

	it("never keeps a device out for longer than a day, whatever the clock did", async () => {
		expect((await answers(5, "2027-01-01T00:00:00.000Z")).at(-1)).toBe("start_later");
		expect(await answers(1, "2027-01-01T23:59:00.000Z")).toEqual(["start_later"]);
		expect(await answers(1, "2027-01-02T00:00:00.000Z")).toEqual(["start"]);
		// Far back, then far ahead.
		expect(await answers(1, "2020-01-01T00:00:00.000Z")).toEqual(["start"]);
		expect(await answers(1, "2040-01-01T00:00:00.000Z")).toEqual(["start"]);
	});

	it("counts the starts after a small correction of the clock, and writes nothing to refuse", async () => {
		expect((await answers(4, "2027-01-01T00:00:00.000Z")).at(-1)).toBe("start");
		const written = changes();
		expect(await answers(3, "2026-12-31T23:59:00.000Z")).toEqual([
			"start_later",
			"start_later",
			"start_later",
		]);
		expect(await answers(1, "2027-01-01T00:00:00.000Z")).toEqual(["start_later"]);
		expect(changes()).toBe(written);
	});
});

/** A memory of its own whose Project is `orchard`, which no record names yet. */
function orchardMemory(title: string): number {
	const { id } = memory(title);
	db.prepare("UPDATE memory_items SET project = 'orchard' WHERE id = ?").run(id);
	db.prepare(`UPDATE sessions SET project = 'orchard'
		WHERE id = (SELECT session_id FROM memory_items WHERE id = ?)`).run(id);
	return id;
}

const recordOrchard = (space: string) =>
	confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: SPACE, orchard: space },
	});

const listed = () => db.prepare("SELECT project FROM passed_projects").pluck().all();
const since = async (mark: string) => titles(await read({ position: mark }));

describe("starting over: a Project that the records don't put in the Space", () => {
	it("leaves its rows out, lists it, and brings them once a record names the Space", async () => {
		memory("garden");
		orchardMemory("orchard");
		const start = started(await startOver());
		expect(await allRows(start)).toEqual(["garden"]);
		expect(listed()).toEqual(["orchard"]);

		await recordOrchard(SPACE);
		expect(writePassedProjectsAgain(db)).toMatchObject({ written: 1 });
		expect(await since(start.mark)).toEqual(["orchard"]);
		expect(listed()).toEqual([]);
	});

	it("brings also the row that was passed before a record came between two pages", async () => {
		orchardMemory("m-000");
		memories(100, "n");
		orchardMemory("z");
		const start = started(await startOver());
		const first = await rows(start);
		expect(keys(first)).not.toContain("m-000");

		await recordOrchard(SPACE);
		expect(await allRows({ mark: start.mark, page: rowsBody(first).next })).toContain("z");
		writePassedProjectsAgain(db);
		expect(await since(start.mark)).toEqual(expect.arrayContaining(["m-000"]));
	});

	it("lists a Project whose record names another Space", async () => {
		orchardMemory("elsewhere");
		await recordOrchard(CLOSED);
		expect(await allRows(started(await startOver()))).toEqual([]);
		expect(listed()).toEqual(["orchard"]);
	});

	it("waits, and lists nothing, while the records can't be confirmed", async () => {
		orchardMemory("orchard");
		const start = started(await startOver());
		await loseCoordinator();
		expect((await rows(start)).body).toMatchObject({ answer: "wait" });
		expect(listed()).toEqual([]);
	});

	it("gives no page and no token when the name can't be stored", async () => {
		orchardMemory("orchard");
		const start = started(await startOver());
		db.exec(`CREATE TRIGGER no_list BEFORE INSERT ON passed_projects
			BEGIN SELECT RAISE(ABORT, 'no list'); END`);
		await expect(rows(start)).rejects.toThrow("no list");
	});
});

describe("a position whose row number changed", () => {
	/** A newest entry with a long ID, and a way to give its row another number. */
	function longEntry() {
		const { op } = memory("long");
		const longId = `${op}-${"x".repeat(5000)}`;
		db.prepare("UPDATE replication_ops SET op_id = ? WHERE op_id = ?").run(longId, op);
		let row = 1000;
		return () => {
			row += 1;
			db.prepare("UPDATE replication_ops SET rowid = ? WHERE op_id = ?").run(row, longId);
		};
	}
	const renewed = (answer: ExchangeAnswer) =>
		answer.body as unknown as { answer: string; mark?: string; page?: string };

	/** The row number that a position holds no longer leads to its entry. */
	const missed = (value: string | undefined) => {
		const checked = checkSpacePosition(
			db,
			{
				scopeId: SPACE,
				filterHash: exchangeFilterHash(db, PEER),
				purpose: "position",
				writer: { deviceId: LOCAL, pairingInstanceId: readPairingInstanceId(db, PEER) ?? "" },
				reader: { deviceId: PEER, pairingInstanceId: THEIRS },
			},
			value,
		);
		return checked.answer === "good" ? checked.fresh !== undefined : checked.answer;
	};

	it("is sealed again on a page that has nothing else", async () => {
		const renumber = longEntry();
		const position = started(await startOver()).mark;
		renumber();
		expect(missed(position)).toBe(true);
		const answer = await read({ position });
		expect(page(answer)).toMatchObject({ ops: [], more: false });
		expect(kinds(answer)).toEqual([[0, "position"]]);
		expect(missed(last(answer))).toBe(false);
	});

	it("gives a snapshot a new mark, also while it waits", async () => {
		memories(150);
		const renumber = longEntry();
		const start = started(await startOver());
		const asked = { mark: start.mark, page: rowsBody(await rows(start)).next };
		expect(renewed(await rows(asked)).mark).toBeUndefined();
		renumber();

		const answer = await rows(asked);
		const { mark = "", page: under = "" } = renewed(answer);
		expect(keys(await rows({ mark, page: under }))).toEqual(keys(answer));
		expect(renewed(await rows({ mark, page: under })).mark).toBeUndefined();

		const held = serve({ legacySourceScopes: new Set([SPACE]) });
		const waiting = renewed(await held(peer, "read", encode(readBody({ snapshot: asked }))));
		expect(waiting).toMatchObject({
			answer: "wait",
			mark: expect.any(String),
			page: expect.any(String),
		});
	});

	it("keeps the new mark when the page is taken back", async () => {
		memories(150);
		const renumber = longEntry();
		const start = started(await startOver());
		const asked = { mark: start.mark, page: rowsBody(await rows(start)).next };
		renumber();
		const answer = await rows(asked);
		const { mark, page: under } = renewed(answer);
		await loseCoordinator();
		expect(renewed(answer.recheck?.() as ExchangeAnswer)).toMatchObject({
			answer: "wait",
			mark,
			page: under,
		});
	});

	it("is saved by the reader with the next page", async () => {
		memories(150);
		const renumber = longEntry();
		const store = readingStore();
		await takeStep(store);
		await takeStep(store);
		const { reading, saved } = store.open();
		const step = nextStartOverStep(store.reader, reading, saved, {
			direct: false,
			now: new Date(),
		});
		if (step?.step !== "rows") throw new Error("expected a page of rows");
		renumber();
		const answer = await rows(step);
		const { mark } = renewed(answer);
		const { next } = rowsBody(answer);
		saveRowsPage(store.reader, reading, { step, next, mark }, () => {});
		expect(store.open().saved.snapshotPage).toBe(JSON.stringify([mark, next]));
		expect(await takeStep(store)).toMatchObject({ step: "own" });
		expect(store.open().saved.position).toBe(mark);
	});
});

/** A store that reads the Space, and everything it keeps between two requests. */
function readingStore(path = ":memory:") {
	const reader = new Database(path);
	initTestSchema(reader);
	recordTestLocalIdentity(reader, PEER);
	insertTestPeer(reader, LOCAL);
	startExchange(reader);
	const pairingInstanceId = readPairingInstanceId(reader, LOCAL) ?? "";
	const stream = spaceStream(SPACE);
	/** What a new pass, or a new process, finds. */
	const open = () => {
		const saved = openExchangeStream(
			reader,
			{ peerDeviceId: LOCAL, stream, pairingInstanceId },
			{ writerLogId: "log", acceptFilterHash: "a".repeat(64) },
		);
		const reading: ExchangeReading = {
			peerDeviceId: LOCAL,
			stream,
			pairingInstanceId,
			deviceAnswers: readDeviceAnswers(reader),
			attempt: saved.attempt,
			savedPages: saved.savedPages,
		};
		return { reading, saved };
	};
	return { reader, open };
}

/** The rows step of `takeStep`. */
async function takeRows(
	reader: ReturnType<typeof readingStore>["reader"],
	reading: ExchangeReading,
	next: { others: boolean; mark: string; page: string; step: "rows" },
	from: typeof peer,
): Promise<{ step: string; keys: string[] }> {
	const answer = await rows(next, {}, from);
	if (rowsBody(answer).answer === "start_over") {
		forgetForStartOver(reader, reading, next);
		return { step: "start_over", keys: [] };
	}
	const arrived = keys(answer);
	const { mark } = answer.body as { mark?: string };
	saveRowsPage(reader, reading, { step: next, next: rowsBody(answer).next, mark }, () => {});
	return { step: next.others ? "others" : "own", keys: arrived };
}

/** Does one step as a pass would, against the writer of this file. Returns what rows arrived. */
async function takeStep(
	{ reader, open }: ReturnType<typeof readingStore>,
	{ direct: overDirect = false, now = new Date() } = {},
): Promise<{ step: string; keys: string[] }> {
	const { reading, saved } = open();
	const next = nextStartOverStep(reader, reading, saved, { direct: overDirect, now });
	const from = overDirect ? direct : peer;
	if (next?.step === "start") {
		saveStart(reader, reading, (await startOver(SPACE, serve(), from)).body as never, {
			...next,
			now,
		});
		return { step: next.others ? "start_others" : "start", keys: [] };
	}
	if (next?.step === "removals") {
		const answer = await serve()(
			from,
			"read",
			encode(readBody({ look_ahead: next.lookAhead, removals_only: true })),
		);
		saveRemovalsRead(reader, reading, { more: page(answer).more, stopped: null });
		return { step: "removals", keys: titles(answer) };
	}
	if (next?.step === "rows") return takeRows(reader, reading, next, from);
	return { step: next?.step ?? "log", keys: [] };
}

/** Steps until the log is read, or a start has to wait. */
async function takeSteps(store: ReturnType<typeof readingStore>, options = {}) {
	const taken: Awaited<ReturnType<typeof takeStep>>[] = [];
	do taken.push(await takeStep(store, options));
	while (!["log", "later"].includes(taken.at(-1)?.step ?? "") && taken.length < 20);
	return taken;
}

const stepsOf = (taken: Awaited<ReturnType<typeof takeStep>>[]) => taken.map(({ step }) => step);
const keysOf = (taken: Awaited<ReturnType<typeof takeStep>>[]) =>
	taken.flatMap((step) => step.keys);

describe("starting over: the reader's steps", () => {
	it("reads removals, its peer's rows page by page, then the log from the mark", async () => {
		memories(150);
		forgotten("gone");
		const store = readingStore();
		const taken = await takeSteps(store);
		expect(stepsOf(taken)).toEqual(["start", "removals", "own", "own", "log"]);
		expect(taken[1]?.keys).toEqual(["gone"]);
		const later = memory("later");
		expect(
			page(await read({ position: store.open().saved.position })).ops.map((op) => op.op_id),
		).toEqual([later.op]);
	});

	it("keeps the rows of other devices for a direct connection, also from a relayed start", async () => {
		memory("own");
		othersMemory("passed-on");
		const store = readingStore();
		expect(keysOf(await takeSteps(store))).toEqual(["own"]);
		const overDirect = await takeSteps(store, { direct: true });
		expect(stepsOf(overDirect)).toEqual(["others", "log"]);
		expect(keysOf(overDirect)).toEqual(["passed-on"]);
	});

	it("asks for the same page again after a restart, a lost answer or rows that didn't store", async () => {
		memories(150);
		const store = readingStore();
		await takeStep(store);
		await takeStep(store);
		const first = await takeStep(store);
		const { reading, saved } = store.open();
		const next = nextStartOverStep(store.reader, reading, saved, {
			direct: false,
			now: new Date(),
		});
		if (next?.step !== "rows") throw new Error("expected a page of rows");
		expect(() =>
			saveRowsPage(store.reader, reading, { step: next, next: null }, () => {
				throw new Error("disk full");
			}),
		).toThrow("disk full");
		const again = await takeStep(store);
		expect(again.step).toBe("own");
		expect(new Set([...first.keys, ...again.keys]).size).toBe(150);
		// The same store a week later goes on where it stopped.
		expect((await takeStep(store, { now: new Date(Date.now() + 7 * 24 * 3_600_000) })).step).toBe(
			"log",
		);
	});

	it("doesn't count the removals as read before their last page is applied", async () => {
		memory("kept");
		const store = readingStore();
		await takeStep(store);
		const { reading, saved } = store.open();
		for (const unfinished of [
			{ more: true, stopped: null },
			{ more: false, stopped: "device_failed" },
		])
			saveRemovalsRead(store.reader, reading, unfinished);
		expect(store.open().saved.lookAhead).toBe(saved.lookAhead);
		const [mark] = JSON.parse(saved.snapshotPage ?? "[]") as string[];
		const step = { others: false, mark: mark ?? "" };
		expect(() => saveRowsPage(store.reader, reading, { step, next: null }, () => {})).toThrow(
			"exchange_position_refused",
		);
		expect(store.open().saved.position).toBeNull();
	});

	it("starts again when the peer's log was pruned past the mark", async () => {
		memories(150);
		const store = readingStore();
		await takeStep(store);
		await takeStep(store);
		await takeStep(store);
		setSyncResetState(db, { retained_floor_cursor: "9999-01-01T00:00:00.000Z|op" }, SPACE);
		expect((await takeStep(store)).step).toBe("start_over");
		const { saved } = store.open();
		expect([saved.position, saved.snapshotPage, saved.snapshotOthersPage]).toEqual([
			null,
			null,
			null,
		]);
	});

	it("doesn't let an answer that was overtaken forget or save anything", async () => {
		memories(150);
		const store = readingStore();
		await takeStep(store);
		const late = store.open().reading;
		await takeStep(store);
		const before = store.open().saved;
		expect(() => forgetForStartOver(store.reader, late)).toThrow("exchange_position_refused");
		const done = { more: false, stopped: null };
		expect(() => saveRemovalsRead(store.reader, late, done)).toThrow("exchange_position_refused");
		expect(store.open().saved).toEqual(before);
	});
});

describe("starting over: the rows from other devices", () => {
	const pruneAll = () =>
		setSyncResetState(db, { retained_floor_cursor: "9999-01-01T00:00:00.000Z|op" }, SPACE);

	it("reads the rows from others although the peer's log was pruned past the mark", async () => {
		othersMemory("passed-on");
		const store = readingStore();
		await takeSteps(store);
		pruneAll();
		const overDirect = await takeStep(store, { direct: true });
		expect(overDirect).toEqual({ step: "others", keys: ["passed-on"] });
	});

	it("starts only the rows from others again, and keeps the position", async () => {
		othersMemory("passed-on");
		const store = readingStore();
		await takeSteps(store);
		const { position } = store.open().saved;
		db.prepare("UPDATE sync_peers SET projects_exclude_json = ?").run(toJson(["other"]));
		const hour = { direct: true, now: new Date(Date.now() + 3_600_000) };
		expect((await takeStep(store, hour)).step).toBe("start_over");
		// While the new start has to wait, the log is read as before.
		expect((await takeStep(store, { direct: true })).step).toBe("log");
		expect((await takeStep(store, { direct: false, now: hour.now })).step).toBe("log");
		db.prepare("UPDATE sync_peers SET projects_exclude_json = NULL").run();

		expect((await takeStep(store, hour)).step).toBe("start_others");

		const { saved } = store.open();
		expect([saved.position, saved.snapshotPage, saved.lookAhead]).toEqual([position, null, null]);
		expect(await takeStep(store, hour)).toEqual({ step: "others", keys: ["passed-on"] });
	});
});

describe("starting over: what a reader's steps keep to", () => {
	it("saves the start of only one of two passes that both decided to start", async () => {
		const store = readingStore();
		const { reading, saved } = store.open();
		const options = { direct: false, now: new Date() };
		for (const _pass of [1, 2])
			expect(nextStartOverStep(store.reader, reading, saved, options)?.step).toBe("start");
		const started = (await startOver(SPACE, serve())).body as never;
		saveStart(store.reader, reading, started);
		expect(() => saveStart(store.reader, reading, started)).toThrow("exchange_position_refused");
		const counted = store.reader.prepare(
			"SELECT json_array_length(started_at) FROM exchange_starts",
		);
		expect(counted.pluck().all()).toEqual([1]);
	});

	it("starts at once, then after 1, 2, 4 and at most 24 hours, unless a person asks", () => {
		const store = readingStore();
		const at = (hours: number) => new Date(Date.parse(STAMP) + hours * 3_600_000);
		const ask = (hours: number, ignoreLimit = false) => {
			const { reading, saved } = store.open();
			const options = { direct: false, now: at(hours), ignoreLimit };
			const step = nextStartOverStep(store.reader, reading, saved, options)?.step;
			if (step === "start") countStart(store.reader, reading, options.now);
			return step;
		};
		expect([ask(0), ask(0.5), ask(1), ask(2.5), ask(3), ask(6), ask(7)]).toEqual([
			"start",
			"later",
			"start",
			"later",
			"start",
			"later",
			"start",
		]);
		expect(ask(7.5, true)).toBe("start");
		// Five starts so far: 16 hours, then never more than 24.
		expect([ask(23), ask(23.5), ask(47), ask(47.5)]).toEqual(["later", "start", "later", "start"]);
		// After two quiet days, and after the clock was set back, a start doesn't wait.
		expect([ask(100), ask(1)]).toEqual(["start", "start"]);
	});
});
