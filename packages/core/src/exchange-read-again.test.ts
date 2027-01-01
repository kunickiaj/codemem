/*
 * A change that was left out because of the copies stored here, and the pass that brings it back once
 * nothing blocks it any more. Both devices run real passes.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { setCopyAside } from "./copies-set-aside.js";
import { toJson } from "./db.js";
import { startExchange } from "./exchange-log.js";
import { newExchangeMemory, runExchangePass } from "./exchange-pass.js";
import { forgetExchangePositions, spaceStream } from "./exchange-positions.js";
import { createExchangeServer } from "./exchange-serve.js";
import { noteExchangeWaiting } from "./exchange-waiting.js";
import { newId } from "./memory-author-test-fixtures.js";
import { PROJECT_NAME_SOURCE_METADATA_KEY } from "./project-space-filing.js";
import { confirmTestProjectSpaces } from "./project-space-test-fixtures.js";
import { deleteCopiesWithoutAccess } from "./received-copy-cleanup.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { pruneReplicationOps, recordReplicationOp } from "./sync-replication.js";
import { initTestSchema, insertTestPeer } from "./test-utils.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "group-1";
const HERE = "here";
const PEER = "peer";
const OTHER_DEVICE = "other-device";
const SPACE = "managed";
const SECOND = "second";
/** Only this device is in this one. */
const MINE = "mine";
const NOW = "2026-07-20T14:00:00.000Z";
/** An ID that names no creator, as early releases made them. */
const OLD_ID = "an-old-id";

type Store = InstanceType<typeof Database>;

let dir: string;
let here: Store;
let peer: Store;
let made: number;
/** What this device asked for in the last pass, in order. */
let asked: string[];
/** Answers the next request for a start like this, or cuts the connection at one of these requests. */
let startLater: boolean;
let cutAt: string | null;
/** Something that happens here while the peer gives a start. */
let duringStart: (() => void) | null;
let direct: boolean;

const nextTime = () => new Date(Date.parse(NOW) + ++made).toISOString();

async function open(local: string, remote: string): Promise<Store> {
	const db = new Database(":memory:");
	initTestSchema(db);
	recordTestLocalIdentity(db, local);
	insertTestPeer(db, remote);
	for (const space of [SPACE, SECOND, MINE])
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
			VALUES (@space, @space, 'team', 'coordinator', 'coordinator-1', @group, 1, 'active', @now,
				@now)`).run({ space, group: GROUP, now: NOW });
	for (const space of [SPACE, SECOND]) for (const device of [HERE, PEER]) join_(db, space, device);
	join_(db, MINE, HERE);
	await refreshTestScopeRows(db, {}, { keysDir: join(dir, local) });
	await confirmTestProjectSpaces(db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: { garden: SPACE, shed: SECOND },
	});
	startExchange(db);
	return db;
}

const join_ = (db: Store, space: string, device: string) =>
	db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
		.run(space, device, NOW);

/** A copy of a memory of the peer, as old as the first version that the peer sends. */
function store(
	db: Store,
	key: string,
	title: string,
	{ space = SPACE, rev = 0, origin = PEER } = {},
): number {
	const session = db
		.prepare(`INSERT INTO sessions(started_at, cwd, project, user, tool_version, metadata_json)
			VALUES (?, '', 'garden', 'user', 'test', ?)`)
		.run(NOW, toJson({ [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" })).lastInsertRowid;
	const { lastInsertRowid } = db
		.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
				import_key, rev, active, visibility, workspace_id, workspace_kind, scope_id,
				origin_device_id, project, metadata_json)
			VALUES (?, 'discovery', ?, 'body', ?, ?, ?, ?, 1, 'shared', ?, 'shared', ?, ?, 'garden', ?)`)
		.run(
			session,
			title,
			NOW,
			NOW,
			key,
			rev,
			space,
			space,
			origin,
			toJson({ clock_device_id: PEER }),
		);
	return Number(lastInsertRowid);
}

function record(id: number, opType: "upsert" | "delete"): void {
	const opId = recordReplicationOp(peer, { memoryId: id, opType, deviceId: PEER });
	peer.prepare("UPDATE replication_ops SET created_at = ? WHERE op_id = ?").run(nextTime(), opId);
}

function write(key: string, title: string): number {
	const id = store(peer, key, title, { rev: 1 });
	record(id, "upsert");
	return id;
}

function forget(id: number): void {
	peer
		.prepare(`UPDATE memory_items SET active = 0, deleted_at = ?, updated_at = ?, rev = rev + 1
			WHERE id = ?`)
		.run(NOW, nextTime(), id);
	record(id, "delete");
}

const removeCopy = (id: number) => here.prepare("DELETE FROM memory_items WHERE id = ?").run(id);

/** Each copy in use here, with its Space. */
const copies = () =>
	here
		.prepare(`SELECT title || ' in ' || scope_id FROM memory_items WHERE active = 1
			ORDER BY title, scope_id`)
		.pluck()
		.all();
const listed = () => here.prepare("SELECT reason FROM unapplied_changes ORDER BY id").pluck().all();

const pass = async () => {
	asked = [];
	const serve = createExchangeServer({
		db: peer,
		localDeviceId: PEER,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		keysDir: join(dir, PEER),
	});
	return runExchangePass({
		db: here,
		localDeviceId: HERE,
		localPublicKey: CANONICAL_PUBLIC_KEY,
		peer: { deviceId: PEER, publicKey: CANONICAL_PUBLIC_KEY, direct },
		memory: newExchangeMemory(),
		keysDir: join(dir, HERE),
		send: async (kind, body) => {
			const request = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
			const step =
				kind === "read" && request.space === SPACE
					? (["start_over", "removals_only", "snapshot"].find((field) => request[field]) ?? "log")
					: "";
			if (step) asked.push(step);
			if (step && step === cutAt) throw new Error("cut");
			if (step === "start_over" && startLater)
				return { status: 200, body: { answer: "start_later" } };
			const caller = { deviceId: HERE, publicKey: CANONICAL_PUBLIC_KEY, direct };
			const answer = await serve(caller, kind, body);
			const reply = answer.recheck?.() ?? { status: answer.status, body: answer.body };
			answer.release?.();
			if (step === "start_over") duringStart?.();
			return JSON.parse(JSON.stringify(reply));
		},
	});
};

/** As if the last start of this device were some days ago. */
const aDayLater = () => here.exec("DELETE FROM exchange_starts WHERE role = 'reader'");
const position = () =>
	here
		.prepare("SELECT position FROM exchange_positions WHERE stream = ?")
		.pluck()
		.get(spaceStream(SPACE));

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-read-again-"));
	const config = join(dir, "config.json");
	writeFileSync(
		config,
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP }),
	);
	vi.stubEnv("CODEMEM_CONFIG", config);
	made = 0;
	asked = [];
	startLater = false;
	cutAt = null;
	duringStart = null;
	direct = true;
	here = await open(HERE, PEER);
	peer = await open(PEER, HERE);
	// Both have read the Space once, and that start was long ago.
	write("seed", "seed");
	await pass();
	await pass();
	expect(copies()).toEqual(["seed in managed"]);
	aDayLater();
});

afterEach(() => {
	vi.unstubAllEnvs();
	here.close();
	peer.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Lets a change be left out, and returns the copy that blocks it. */
async function leaveOut(change: "text" | "deletion", key = OLD_ID): Promise<number> {
	const id = write(key, "from the peer");
	if (change === "deletion") {
		await pass();
		forget(id);
	}
	const blocking = store(here, key, "stale", { space: MINE });
	await pass();
	expect(listed()).toEqual(["copy_in_unshared_space"]);
	expect(asked).not.toContain("start_over");
	return blocking;
}

async function peerJoinsMine(): Promise<void> {
	join_(here, MINE, PEER);
	await refreshTestScopeRows(here, {}, { keysDir: join(dir, HERE) });
}

describe("a change that was left out for a copy in a Space that isn't shared", () => {
	const PATHS = {
		"the copy is removed": removeCopy,
		"the copy moves to a shared Space": (id: number) =>
			here.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SPACE, id),
		"the peer gets into that Space": peerJoinsMine,
	};
	const cases = Object.entries(PATHS).flatMap(([name, free]) =>
		[true, false].map((isDirect) => ({
			name,
			free,
			over: isDirect ? "a direct connection" : "relay",
			isDirect,
		})),
	);

	it.each(cases)("arrives once $name, over $over", async ({ free, isDirect }) => {
		direct = isDirect;
		const blocking = await leaveOut("text");
		await pass();
		expect(asked).not.toContain("start_over");

		await free(blocking);
		await pass();

		expect(asked.filter((step) => step === "start_over")).toHaveLength(1);
		expect(copies()).toContain("from the peer in managed");
		await pass();
		expect(asked).toEqual(["log"]);
	});

	it.each([
		["from the log", false],
		["as a row, once the log is pruned", true],
	])("is a deletion and arrives %s", async (_how, isPruned) => {
		const blocking = await leaveOut("deletion");
		expect(copies()).toContain("from the peer in managed");
		if (isPruned) {
			write("later", "later");
			await pass();
			expect(pruneReplicationOps(peer, { scopeId: SPACE }).deleted).toBeGreaterThan(0);
			// The reader was past what was pruned, so only the copy is a reason to start over.
			write("last", "last");
		}

		removeCopy(blocking);
		await pass();

		expect(copies()).not.toContain("from the peer in managed");
		expect(listed()).toEqual([]);
	});

	it("is read from the start once when it was listed before the state of the copies was", async () => {
		const blocking = await leaveOut("text");
		here.exec("UPDATE unapplied_changes SET copies_state = NULL");
		await pass();
		expect(asked).toEqual(["log"]);

		removeCopy(blocking);
		await pass();

		expect(copies()).toContain("from the peer in managed");
	});

	it("is decided again by the access that the peer has then", async () => {
		const blocking = await leaveOut("deletion");
		const before = copies();
		removeCopy(blocking);
		here
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SPACE, PEER);
		await pass();

		expect(asked).toEqual([]);
		expect(copies()).toEqual(before.filter((copy) => copy !== "stale in mine"));
	});
});

it("keeps nothing from the peer while it has no access, and goes on once it has", async () => {
	const setStatus = (status: string) =>
		here
			.prepare("UPDATE scope_memberships SET status = ? WHERE scope_id = ? AND device_id = ?")
			.run(status, SPACE, PEER);
	removeCopy(await leaveOut("text"));
	cutAt = "snapshot";
	await pass();
	cutAt = null;
	setStatus("revoked");
	await pass();
	expect(copies()).not.toContain("from the peer in managed");

	setStatus("active");
	await pass();
	expect(copies()).toContain("from the peer in managed");
});

describe("a text by the author beside a copy in a Space that this device lost", () => {
	const KEY = newId(PEER);
	const waiting = () => here.prepare("SELECT reason FROM exchange_waiting").pluck().all();
	const starts = () => asked.filter((step) => step === "start_over").length;
	/** From another device, so a pass with this peer doesn't clean it up. */
	const storeLost = () => store(here, KEY, "lost", { space: SECOND, origin: OTHER_DEVICE });
	const loseAccess = () =>
		here
			.prepare(
				"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
			)
			.run(SECOND, HERE);

	/** The text is listed, and nothing asks for it before the cleanup removes the lost copy. */
	async function arrivesOnceCleanedUp(): Promise<void> {
		expect(listed()).toEqual(["copies_not_settled"]);
		expect(waiting()).toEqual([]);
		aDayLater();
		await pass();
		expect(asked).toEqual(["log"]);
		expect(copies()).toContain("lost in second");
		expect(copies()).not.toContain("from the peer in managed");

		// As the pass with the other device does.
		const cleanup = { localDeviceId: HERE, peerDeviceId: OTHER_DEVICE, keysDir: join(dir, HERE) };
		expect(deleteCopiesWithoutAccess(here, cleanup)).toHaveLength(1);
		await pass();
		expect(starts()).toBe(1);
		expect(copies()).not.toContain("lost in second");
		expect(copies()).toContain("from the peer in managed");
		expect(listed()).toEqual([]);
		aDayLater();
		await pass();
		expect(asked).toEqual(["log"]);
	}

	it("waits for the choice, is listed after it, and arrives once that copy is gone", async () => {
		await peerJoinsMine();
		store(here, KEY, "one");
		const other = store(here, KEY, "two", { space: MINE });
		storeLost();
		loseAccess();
		write(KEY, "from the peer");
		for (const _pass of ["the first", "the next"]) {
			await pass();
			expect(waiting()).toEqual(["two_copies"]);
			expect(starts()).toBe(0);
		}

		setCopyAside(here, other, NOW);
		for (const _pass of ["the first", "the next"]) {
			await pass();
			expect(starts()).toBe(0);
		}
		await arrivesOnceCleanedUp();
	});

	it("waits while the access isn't known, is listed once it ended, and arrives once that copy is gone", async () => {
		store(here, KEY, "one");
		storeLost();
		here
			.prepare(
				"DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ? AND device_id = ?",
			)
			.run(SECOND, HERE);
		write(KEY, "from the peer");
		for (const _pass of ["the first", "the next"]) {
			await pass();
			expect(waiting()).toEqual(["two_copies"]);
			expect(starts()).toBe(0);
		}

		loseAccess();
		// As if the next return to what waits were due.
		here.exec("UPDATE exchange_waiting SET tried_at = '2026-01-01T00:00:00.000Z'");
		for (const _pass of ["the first", "the next"]) {
			await pass();
			expect(starts()).toBe(0);
		}
		await arrivesOnceCleanedUp();
	});
});

describe("a listed deletion whose blocking copy moves beside the other one", () => {
	it.each([
		["the log still has it", false],
		["the log is pruned", true],
	])("leaves both copies when %s", async (_how, isPruned) => {
		const blocking = await leaveOut("deletion");
		if (isPruned) {
			write("later", "later");
			await pass();
			expect(pruneReplicationOps(peer, { scopeId: SPACE }).deleted).toBeGreaterThan(0);
			write("last", "last");
		}
		here.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SPACE, blocking);
		await pass();

		expect(asked).toContain("start_over");
		expect(copies()).toEqual(
			expect.arrayContaining(["from the peer in managed", "stale in managed"]),
		);
		expect(listed()).toHaveLength(1);
		aDayLater();
		await pass();
		expect(asked).toEqual(["log"]);
	});
});

describe("how often a Space is read again", () => {
	it("isn't read twice for the same copies, and once more when another one goes", async () => {
		const first = store(here, OLD_ID, "stale too", { space: MINE });
		const second = await leaveOut("text");
		removeCopy(first);
		await pass();
		expect(asked).toEqual(["log"]);

		removeCopy(second);
		await pass();
		expect(asked).toContain("start_over");
		aDayLater();
		await pass();
		expect(asked).toEqual(["log"]);
	});

	it("isn't read twice when the change is left out again", async () => {
		// Nothing that this check sees blocks a change that the apply still leaves out.
		const blocking = await leaveOut("text");
		removeCopy(blocking);
		here.exec(`CREATE TRIGGER keeps_out BEFORE INSERT ON memory_items WHEN NEW.import_key = '${OLD_ID}'
			BEGIN SELECT RAISE(ABORT, 'not this one'); END`);
		for (let passes = 0; passes < 6; passes++) await pass();
		aDayLater();
		await pass();

		expect(asked).not.toContain("start_over");
	});

	it("isn't read twice for a change that the peer no longer has", async () => {
		removeCopy(await leaveOut("text"));
		peer.prepare("DELETE FROM replication_ops WHERE entity_id = ?").run(OLD_ID);
		peer.prepare("DELETE FROM memory_items WHERE import_key = ?").run(OLD_ID);
		await pass();
		expect(asked).toContain("start_over");
		expect(listed()).toEqual(["copy_in_unshared_space"]);
		await pass();
		aDayLater();
		await pass();

		expect(asked).toEqual(["log"]);
	});

	it("sees a copy that the list had no room to name", async () => {
		const blocking = await leaveOut("text");
		const more = Array.from({ length: 21 }, (_, index) =>
			store(here, OLD_ID, `stale ${index}`, { space: MINE }),
		);
		removeCopy(blocking);
		for (const id of more.slice(1)) removeCopy(id);
		// The entry names only the first copy and one in this Space.
		const named = store(here, OLD_ID, "named", { space: SPACE });
		here.prepare("UPDATE unapplied_changes SET copy_ids = ?").run(JSON.stringify([named]));
		await pass();
		expect(asked).toEqual(["log"]);

		removeCopy(more[0] as number);
		await pass();
		expect(asked).toContain("start_over");
	});
});

describe("when a Space can't be read again now", () => {
	it("goes on with the log when the peer says later, and asks again after a day", async () => {
		removeCopy(await leaveOut("text"));
		const before = position();
		write("next", "next");
		startLater = true;
		await pass();

		expect(asked).toEqual(["start_over", "log"]);
		expect(copies()).toEqual(["next in managed", "seed in managed"]);
		expect(position()).not.toBe(before);
		startLater = false;
		await pass();
		expect(asked).toEqual(["log"]);

		aDayLater();
		await pass();
		expect(copies()).toContain("from the peer in managed");
	});

	it("keeps its position when the connection is cut at the start", async () => {
		removeCopy(await leaveOut("text"));
		const before = position();
		cutAt = "start_over";
		await pass();

		expect(position()).toBe(before);
		cutAt = null;
		aDayLater();
		await pass();
		expect(copies()).toContain("from the peer in managed");
	});

	it.each(["removals_only", "snapshot"])("goes on when it is cut at %s", async (step) => {
		removeCopy(await leaveOut("text"));
		cutAt = step;
		await pass();
		expect(copies()).not.toContain("from the peer in managed");
		expect(position()).toBeNull();

		cutAt = null;
		await pass();

		expect(asked).not.toContain("start_over");
		expect(copies()).toContain("from the peer in managed");
	});

	it("waits while another change in the Space waits for a choice", async () => {
		const blocking = await leaveOut("deletion");
		const chosen = newId(PEER);
		const id = write(chosen, "one");
		await pass();
		const second = store(here, chosen, "two");
		forget(id);
		await pass();
		expect(here.prepare("SELECT reason FROM exchange_waiting").pluck().all()).toHaveLength(1);
		removeCopy(blocking);
		await pass();
		expect(asked).not.toContain("start_over");
		expect(copies()).toContain("from the peer in managed");

		setCopyAside(here, second, NOW);
		await pass();
		await pass();
		expect(copies()).not.toContain("from the peer in managed");
	});

	it("doesn't start when another change begins to wait while the peer is asked", async () => {
		removeCopy(await leaveOut("text"));
		const before = position();
		duringStart = () =>
			noteExchangeWaiting(here, {
				peerDeviceId: PEER,
				stream: spaceStream(SPACE),
				opId: "waits",
				opType: "upsert",
				memoryKey: "another",
				reason: "two_copies",
			});
		await pass();

		expect(asked).toContain("start_over");
		expect(asked).not.toContain("snapshot");
		expect(position()).toBe(before);
		expect(here.prepare("SELECT op_id FROM exchange_waiting").pluck().all()).toEqual(["waits"]);
	});

	it("waits while content of the Space isn't taken", async () => {
		removeCopy(await leaveOut("text"));
		here.exec("DELETE FROM project_space_cache_state");
		await pass();

		expect(asked).toEqual(["removals_only"]);
	});
});

describe("a listed deletion while the Space is read again for another change", () => {
	const TWICE = "another-old-id";

	/** One deletion is listed for two copies here, and another change is free. */
	async function readAgain(): Promise<void> {
		const id = write(TWICE, "twice");
		await pass();
		store(here, TWICE, "twice, older");
		forget(id);
		await pass();
		expect(listed()).toEqual(["copies_not_settled"]);
		const blocking = store(here, OLD_ID, "stale", { space: MINE });
		write(OLD_ID, "from the peer");
		await pass();
		write("later", "later");
		await pass();
		pruneReplicationOps(peer, { scopeId: SPACE });
		write("last", "last");
		await pass();
		expect(asked).not.toContain("start_over");
		removeCopy(blocking);
	}
	const BOTH = ["twice in managed", "twice, older in managed"];
	const kept = () => copies().filter((copy) => BOTH.includes(copy as string));

	it("leaves its copies, and stays listed", async () => {
		await readAgain();
		await pass();

		expect(asked).toContain("start_over");
		expect(copies()).toContain("from the peer in managed");
		expect(kept()).toEqual(BOTH);
		expect(listed()).toContain("copies_not_settled");
	});

	it.each(["removals_only", "snapshot"])("also when it is cut at %s", async (step) => {
		await readAgain();
		cutAt = step;
		await pass();
		cutAt = null;
		await pass();

		expect(copies()).toContain("from the peer in managed");
		expect(kept()).toEqual(BOTH);
	});

	it.each(["removals_only", "snapshot"])(
		"removes them when another reason comes in between, at %s",
		async (step) => {
			await readAgain();
			cutAt = step;
			await pass();
			cutAt = null;
			expect(kept()).toEqual(BOTH);
			// Something else asks for everything, such as an answer about a device.
			forgetExchangePositions(here, { peerDeviceId: PEER });
			aDayLater();
			await pass();

			expect(kept()).toEqual([]);
		},
	);

	it("doesn't change a start over that began for another reason", async () => {
		await readAgain();
		forgetExchangePositions(here, { peerDeviceId: PEER });
		cutAt = "snapshot";
		await pass();
		cutAt = null;
		aDayLater();
		await pass();

		expect(asked).not.toContain("start_over");
		expect(kept()).toEqual([]);
	});
});
