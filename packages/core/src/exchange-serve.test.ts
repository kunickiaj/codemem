import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { toJson } from "./db.js";
import { exchangeFilterHash } from "./exchange-page.js";
import { checkSpacePosition } from "./exchange-sealed-position.js";
import {
	createExchangeServer,
	type ExchangeAnswer,
	type ExchangeServerOptions,
} from "./exchange-serve.js";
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
	it("refuses a device without a pairing or with another key", () => {
		const server = serve();
		const body = encode({ spaces: [SPACE] });
		for (const unknown of [
			{ deviceId: "dev-other", publicKey: CANONICAL_PUBLIC_KEY },
			{ deviceId: PEER, publicKey: "ssh-ed25519 another" },
		])
			expect(server(unknown, "authorize", body)).toEqual({
				status: 401,
				body: { error: "unauthorized" },
			});
	});

	it("answers `unsupported` for a kind of request that it doesn't know", () => {
		for (const kind of ["snapshot", "write", "constructor"])
			expect(serve()(peer, kind, encode({}))).toMatchObject({
				status: 200,
				body: { answer: "unsupported" },
			});
	});

	it("answers `no` with the same bytes, whatever the reason", () => {
		const answers: string[] = [];
		const ask = (extra: Record<string, unknown> = {}) =>
			answers.push(JSON.stringify(read({ space: "space-c", ...extra }).body));
		ask();
		ask({ position: "not a position" });
		addSpace("space-c", [LOCAL]);
		ask();
		db.prepare("UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?").run(
			"space-c",
		);
		ask();
		expect(new Set(answers)).toEqual(
			new Set([JSON.stringify({ answer: "no", space: "space-c", attempt: 3 })]),
		);
	});
});

describe("request size", () => {
	it("refuses a request over 1 MiB before reading it", () => {
		for (const kind of ["read", "authorize", "snapshot"])
			expect(serve()(peer, kind, new Uint8Array(1024 * 1024 + 1))).toMatchObject({
				status: 413,
				body: { error: "payload_too_large" },
			});
		expect(serve()(peer, "read", new Uint8Array(1024 * 1024)).status).toBe(400);
	});
});

describe("how much one peer can ask", () => {
	const ask = (server: ReturnType<typeof serve>) =>
		server(peer, "authorize", encode({ spaces: [SPACE] }));
	const later = { status: 200, body: { answer: "later" } };

	it("says `later` while four answers wait to be sent, until their connections end", () => {
		const server = serve();
		const unsent = [1, 2, 3, 4].map(() => ask(server));
		const before = changes();
		expect(ask(server)).toEqual(later);
		expect(changes()).toBe(before);
		for (const answer of unsent) answer.release?.();
		expect(ask(server).body).toHaveProperty("spaces");
	});

	it("frees a slot when its request times out", () => {
		let time = 0;
		const server = serve({ now: () => time });
		for (let i = 0; i < 4; i++) ask(server);
		time = 59_999;
		expect(ask(server)).toEqual(later);
		time = 60_000;
		expect(ask(server).body).toHaveProperty("spaces");
	});

	it("frees a slot when a request fails", () => {
		const server = serve();
		db.exec("ALTER TABLE exchange_positions RENAME TO gone");
		for (let i = 0; i < 5; i++) expect(() => ask(server)).toThrow("exchange_positions");
	});

	it("answers 120 requests a minute, of any kind and size", () => {
		const server = serve();
		const oversized = new Uint8Array(1024 * 1024 + 1);
		for (let i = 0; i < 40; i++) {
			ask(server).release?.();
			server(peer, "snapshot", encode({})).release?.();
			server(peer, "read", oversized).release?.();
		}
		expect(ask(server)).toEqual(later);
		expect(server(peer, "snapshot", encode({}))).toEqual(later);
		expect(server(peer, "read", oversized)).toEqual(later);
	});
});

describe("authorize", () => {
	const authorize = (spaces: unknown, server = serve()) =>
		server(peer, "authorize", encode({ spaces }));

	it("answers each Space with this device's place in the peer's log, and writes nothing", () => {
		const server = serve();
		const before = changes();
		const answer = authorize([SPACE, CLOSED, "space-unknown"], server);
		expect(answer.body).toEqual({
			log_id: expect.any(String),
			supports: ["authorize", "read", "notices"],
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
		const spaceAnswer = () => (authorize([SPACE]).body.spaces as { answer: string }[])[0]?.answer;
		await loseCoordinator();
		expect(spaceAnswer()).toBe("removals_only");
		await confirmRecords();
		expect(spaceAnswer()).toBe("ready");
		useConfig({});
		expect(spaceAnswer()).toBe("removals_only");
	});

	it("refuses a list that is too long, names a Space twice or isn't a list", () => {
		const many = Array.from({ length: 501 }, (_, i) => `space-${i}`);
		for (const spaces of [many, [SPACE, SPACE], [""], [1], SPACE, undefined])
			expect(authorize(spaces)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
		expect(authorize(many.slice(1)).status).toBe(200);
		expect(serve()(peer, "authorize", new TextEncoder().encode("{")).status).toBe(400);
		expect(serve()(peer, "authorize", new Uint8Array(128 * 1024 + 1))).toMatchObject({
			status: 413,
			body: { error: "payload_too_large" },
		});
	});

	it("answers anew when access changed before the answer went out", () => {
		const answer = authorize([SPACE]);
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(PEER);
		expect(answer.recheck?.()?.body.spaces).toEqual([{ space: SPACE, answer: "no" }]);
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});
});

describe("read", () => {
	it("seals a place after every ten changes and at the end, and goes on from each", () => {
		const from = fromStart();
		memories(25);
		const first = read(from);
		expect(first.body).toMatchObject({ answer: "page", space: SPACE, attempt: 3 });
		expect(page(first)).toMatchObject({ more: false, held_back: false });
		expect(page(first).ops).toHaveLength(25);
		expect(kinds(first)).toEqual([
			[10, "position"],
			[20, "position"],
			[25, "position"],
		]);

		const middle = read({ position: page(first).positions[1]?.value });
		expect(titles(middle)).toEqual(["m-020", "m-021", "m-022", "m-023", "m-024"]);

		const before = changes();
		const end = read({ position: last(first) });
		expect(page(end)).toMatchObject({ ops: [], more: false, positions: [{ after: 0 }] });
		expect(changes()).toBe(before);
	});

	it("ends a page at 500 changes or 768 KB, and sends a larger change alone", () => {
		const from = fromStart();
		memory("big-1", "x".repeat(500 * 1024));
		memory("big-2", "x".repeat(500 * 1024));
		memory("larger", "x".repeat(1024 * 1024));
		const first = read(from);
		expect(titles(first)).toEqual(["big-1"]);
		const second = read({ position: last(first) });
		expect(titles(second)).toEqual(["big-2"]);
		const third = read({ position: last(second) });
		expect(titles(third)).toEqual(["larger"]);
		expect(page(third).more).toBe(false);

		memories(501);
		const long = read({ position: last(third) });
		expect(page(long).ops).toHaveLength(500);
		expect(page(long).more).toBe(true);
	});

	it("names a change that no reply can carry, and stays in front of it", () => {
		const from = fromStart();
		memory("small");
		memory("too-large", "x".repeat(17 * 1024 * 1024));
		const first = read(from);
		expect(titles(first)).toEqual(["small"]);
		expect(page(first).more).toBe(true);
		const second = read({ position: last(first) });
		expect(second.status).toBe(409);
		expect(second.body).toMatchObject({ error: "sync_entry_too_large" });
	});

	it("gets past log entries on every page, however long that takes", () => {
		const from = fromStart();
		memories(150);
		let time = 0;
		const server = serve({ now: () => (time += 60_000) });
		const first = read(from, server);
		expect(page(first).ops).toHaveLength(100);
		expect(page(first).more).toBe(true);
		const second = read({ position: last(first) }, server);
		expect(page(second).ops).toHaveLength(50);
		expect(page(second).more).toBe(false);
	});

	it("reads a log whose entries have long IDs to the end, also across a restart", () => {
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
			const answer = read(from);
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

	it("looks through 20,000 log entries at most", () => {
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
		const first = read(from);
		expect(page(first)).toMatchObject({ ops: [], more: true });
		expect(placeOf(last(first))).toBe("filler-19999");
		expect(page(read({ position: last(first) })).more).toBe(false);
	});
});

describe("read: where the reader goes on", () => {
	it("sends removals only when asked to look ahead, and keeps those places apart", () => {
		const from = fromStart();
		memory("content");
		forgotten("gone");
		const ahead = read({ ...from, removals_only: true });
		expect(page(ahead).ops.map((op) => op.op_type)).toEqual(["delete"]);
		expect(kinds(ahead)).toEqual([[1, "look_ahead"]]);
		expect(read({ position: last(ahead) }).body).toMatchObject({ answer: "bad_position" });
		expect(page(read({ look_ahead: last(ahead) }))).toMatchObject({ ops: [], more: false });
	});

	it("keeps the position in front of content that waits, and still sends removals", async () => {
		const from = fromStart();
		forgotten("gone-1");
		const waiting = memory("waiting");
		forgotten("gone-2");
		await loseCoordinator();
		const answer = read(from);
		expect(page(answer)).toMatchObject({ held_back: true, more: false });
		expect(page(answer).ops.map((op) => op.op_type)).toEqual(["delete", "delete"]);
		expect(kinds(answer)).toEqual([
			[1, "position"],
			[2, "look_ahead"],
		]);
		const [kept, ahead] = page(answer).positions;
		await confirmRecords();
		const again = read({ position: kept?.value });
		expect(page(again).ops.map((op) => op.op_id)).toContain(waiting.op);
		expect(placeOf(ahead?.value)).toBe("bad_position");
	});

	it("keeps the position in front of a removal that is held", () => {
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
		const answer = read({ position: undefined, older_cursor: before });
		expect(page(answer)).toMatchObject({ ops: [], held_back: true });
		expect(kinds(answer)).toEqual([
			[0, "position"],
			[0, "look_ahead"],
		]);
		const [kept, ahead] = page(answer).positions;
		expect(placeOf(kept?.value)).toBe(before.split("|")[1]);
		expect(placeOf(ahead?.value, "look_ahead")).toBe(held);
	});

	it("starts over without a position, past the pruned end and after a changed filter", () => {
		const from = fromStart();
		memory("content");
		const startOver = (reason: string) => ({ answer: "start_over", reason });
		expect(read().body).toMatchObject(startOver("no_position"));
		expect(read({ older_cursor: `${STAMP}|unknown` }).body).toMatchObject(startOver("no_position"));
		const position = last(read(from));
		expect(read({ position: `${position?.slice(1)}A` }).body).toMatchObject({
			answer: "bad_position",
		});

		db.prepare("UPDATE sync_peers SET projects_exclude_json = '[\"orchard\"]'").run();
		expect(read({ position }).body).toMatchObject(startOver("filter_changed"));
		setSyncResetState(db, { retained_floor_cursor: "9999-01-01T00:00:00.000Z|op" }, SPACE);
		expect(read({ position }).body).toMatchObject(startOver("pruned"));
	});

	it("refuses a request that doesn't say where to go on in one way", () => {
		for (const extra of [
			{ position: "a", older_cursor: "b" },
			{ position: 1 },
			{ attempt: -1 },
			{ space: "" },
			{ pairing_instance_id: undefined },
			{ removals_only: "yes" },
		])
			expect(read(extra)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
	});
});

describe("right before a page goes out", () => {
	it("leaves out content that may no longer go, and every place at or after it", () => {
		const from = fromStart();
		const sent = memories(12);
		forgotten("gone");
		const answer = read(from);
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

	it("answers `no` once the peer may not read the Space", () => {
		const from = fromStart();
		memory("content");
		const answer = read(from);
		db.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE device_id = ?").run(PEER);
		expect(answer.recheck?.()?.body).toEqual({ answer: "no", space: SPACE, attempt: 3 });
	});

	it("answers nothing once the pairing is gone", () => {
		const answer = read(fromStart());
		db.prepare("DELETE FROM sync_peers").run();
		expect(answer.recheck?.()?.status).toBe(401);
	});
});
