import { chmodSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	commitMemoryOwnershipRecovery,
	exportMemories,
	importMemories,
	MemoryStore,
	previewMemoryOwnershipRecovery,
	runReplicationBackfillSlice,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { memoryWrittenHere } from "../../core/src/memory-copy-provenance.js";
import {
	type LaneDevice,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";

/*
 * What a paired peer ends up storing when a device holds copies it imported or recovered. The
 * first test is a device restored from a backup made before its captures, which then imports its
 * own export file: it has the same device ID and key, and no proof that it wrote those copies.
 */
/** One imported and one captured after the restore. Neither may ever reach the peer. */
const PRIVATE = { "quartz private": "quartz private body", "fresh private": "fresh private body" };

beforeEach(() => laneSetup());
afterEach(() => laneTeardown());

interface Copy {
	key: string;
	rev: number;
	body: string;
	active: number;
}

/** Every memory the device stores, by title. Fails if two share a title or a source key. */
function stored(d: LaneDevice): Record<string, Copy> {
	const rows = d.store.db
		.prepare("SELECT title, import_key AS key, rev, body_text AS body, active FROM memory_items")
		.all() as Array<Copy & { title: string }>;
	for (const field of ["title", "key"] as const) {
		const distinct = new Set(rows.map((row) => row[field]).filter(Boolean));
		expect(distinct.size, `one memory for each ${field}`).toBe(rows.length);
	}
	return Object.fromEntries(rows.map(({ title, ...copy }) => [title, copy]));
}

interface Arrivals {
	peer: LaneDevice;
	from: LaneDevice;
	texts: Record<string, string>;
}

/** Expects the peer to store these texts and nothing else, each as the sender's current copy. */
function expectArrived({ peer, from, texts }: Arrivals): void {
	const [received, sent] = [stored(peer), stored(from)];
	expect(Object.keys(received).sort()).toEqual(Object.keys(texts).sort());
	for (const [title, body] of Object.entries({ ...texts, ...PRIVATE }))
		expect(sent[title], `the sender's ${title}`).toMatchObject({ body, active: 1 });
	for (const [title, copy] of Object.entries(received))
		expect(copy, `the peer's ${title}`).toEqual(sent[title]);
}

/** The memories the device can prove it wrote. Only these may it publish. */
function provenHere(d: LaneDevice): string[] {
	const rows = d.store.db.prepare("SELECT id, title FROM memory_items ORDER BY title").all();
	return (rows as Array<{ id: number; title: string }>)
		.filter(({ id }) => memoryWrittenHere(d.store.db, id, d.deviceId))
		.map(({ title }) => title);
}

/** Opens the device's store at `dbPath` with its own key, which a creation record needs. */
function openWithKey(d: LaneDevice, dbPath: string): LaneDevice {
	return { ...d, dbPath, store: new MemoryStore(dbPath, { keysDir: d.keysDir }) };
}

const exported = ({ dbPath, keysDir }: LaneDevice) =>
	exportMemories({ dbPath, keysDir, allProjects: true });

/** The peer starts one exchange. Returns the routes it read over the encrypted channel. */
async function peerReads(server: LaneDevice, peer: LaneDevice): Promise<string[]> {
	const routes = new Set<string>();
	const intercept = ({ method, target }: { method: string; target: string }) => {
		if (method === "GET") routes.add(target.split("?")[0] ?? "");
		return null;
	};
	expect(await laneExchange(server, peer, { intercept })).toMatchObject({ ok: true });
	return [...routes].sort();
}

/** A device whose backup predates the memories `write` adds, restored from that backup. */
async function restoredAfter<T>(paired: LaneDevice, write: (author: LaneDevice) => T) {
	const backup = join(dirname(paired.dbPath), "backup.sqlite");
	await paired.store.db.backup(backup);
	chmodSync(backup, 0o444);
	paired.store.close();

	const author = openWithKey(paired, paired.dbPath);
	const written = write(author);
	author.store.close();

	const dbPath = join(dirname(paired.dbPath), "restored.sqlite");
	copyFileSync(backup, dbPath);
	chmodSync(dbPath, 0o600);
	return { restored: openWithKey(paired, dbPath), written };
}

it("keeps a restored device's imports off its paired peer", async () => {
	const paired = laneDevice("author");
	const peer = laneDevice("peer");
	lanePair(paired, peer);
	const { restored, written } = await restoredAfter(paired, (author) => {
		laneRemember(author, "quartz");
		laneRemember(author, "quartz private", { visibility: "private" });
		const firstFile = exported(author);
		laneRemember(author, "willow");
		const secondFile = exported(author);
		expect(provenHere(author)).toEqual(["quartz", "quartz private", "willow"]);
		return { firstFile, secondFile };
	});
	const { firstFile, secondFile } = written;
	try {
		expect(stored(restored)).toEqual({});
		const file = { dbPath: restored.dbPath, keysDir: restored.keysDir };
		importMemories(firstFile, file);
		laneRemember(restored, "fresh");
		laneRemember(restored, "fresh private", { visibility: "private" });
		expect(provenHere(restored)).toEqual(["fresh", "fresh private"]);

		// First contact: the peer reads a snapshot.
		expect(await peerReads(restored, peer)).toContain("/v1/snapshot");
		const first = { fresh: "fresh body" };
		expectArrived({ peer, from: restored, texts: first });

		// Later the peer reads ops only. An import has none until the backfill records one.
		importMemories(secondFile, file);
		laneRemember(restored, "later");
		expect(provenHere(restored)).toEqual(["fresh", "fresh private", "later"]);
		expect(await peerReads(restored, peer)).toEqual(["/v1/ops", "/v1/status"]);
		const second = { ...first, later: "later body" };
		expectArrived({ peer, from: restored, texts: second });

		// The backfill every sync pass runs records ops for the imports. They still don't go.
		const slice = runReplicationBackfillSlice(restored.store.db, { clock: () => 0 });
		expect(slice.complete).toBe(true);
		expect(provenHere(restored)).toEqual(["fresh", "fresh private", "later"]);
		expect(await peerReads(restored, peer)).toEqual(["/v1/ops", "/v1/status"]);
		expectArrived({ peer, from: restored, texts: second });
	} finally {
		restored.store.close();
	}
});

it("sends the deletion of an imported copy to a peer that holds the memory", async () => {
	const paired = laneDevice("author");
	const peer = laneDevice("peer");
	lanePair(paired, peer);
	const { restored, written: file } = await restoredAfter(paired, (author) => {
		laneRemember(author, "quartz");
		expect(author.store.db.prepare("SELECT 1 FROM memory_items").all()).toHaveLength(1);
		return { payload: exported(author), author };
	});
	try {
		importMemories(file.payload, { dbPath: restored.dbPath, keysDir: restored.keysDir });
		// The peer got the memory before the device was restored.
		importMemories(file.payload, { dbPath: peer.dbPath, keysDir: peer.keysDir });
		expect(laneActiveTitles(peer)).toEqual(["quartz"]);

		const id = restored.store.db.prepare("SELECT id FROM memory_items").pluck().get();
		restored.store.forget(Number(id));
		expect(await laneExchange(restored, peer)).toMatchObject({ ok: true });

		expect(laneActiveTitles(peer)).toEqual([]);
	} finally {
		restored.store.close();
	}
});

/** Imports a copy of the device's own memory under another title and key. */
function importCopyOf(d: LaneDevice, title: string): void {
	const payload = exported(d);
	for (const memory of payload.memory_items) Object.assign(memory, { title, import_key: title });
	importMemories(payload, { dbPath: d.dbPath, keysDir: d.keysDir });
}

function recoverCopyOf(d: LaneDevice, memoryId: number): void {
	const { store } = openWithKey(d, d.dbPath);
	try {
		const preview = previewMemoryOwnershipRecovery(store, { version: 1, memoryIds: [memoryId] });
		commitMemoryOwnershipRecovery(store, {
			...preview.request,
			reviewedDigest: preview.reviewedDigest,
			operationId: "fixture_recovery_operation",
			acknowledgeOriginalsRetained: true,
		});
	} finally {
		store.close();
	}
}

it.each(["the peer", "the device that holds the copies"])(
	"sends no imported or recovered copy when %s starts the exchange",
	async (starter) => {
		const author = laneDevice("author");
		const peer = laneDevice("peer");
		lanePair(author, peer);
		const native = laneRemember(author, "native");
		importCopyOf(author, "imported");
		recoverCopyOf(author, native);
		expect(laneActiveTitles(author)).toEqual(["imported", "native", "native"]);
		runReplicationBackfillSlice(author.store.db, { clock: () => 0 });

		const [server, client] = starter === "the peer" ? [author, peer] : [peer, author];
		expect(await laneExchange(server, client)).toMatchObject({ ok: true });

		expect(laneActiveTitles(peer)).toEqual(["native"]);
	},
);
