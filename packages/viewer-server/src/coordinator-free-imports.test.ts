import { chmodSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	exportMemories,
	importMemories,
	MemoryStore,
	runReplicationBackfillSlice,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { memoryWrittenHere } from "../../core/src/memory-copy-provenance.js";
import {
	type LaneDevice,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";

/*
 * A device restored from a backup made before its captures, which then imports its own export
 * file. It has the same device ID and key, and no proof that it wrote the imported copies, so
 * docs/adr/0011 lets it publish none of them. What its paired peer ends up storing is measured
 * apart from that rule: UNAUTHORIZED_ARRIVALS is an observation of the current code
 * (codemem-0607q.12), and this test fails when a fix changes it.
 */
const UNAUTHORIZED_ARRIVALS = {
	bySnapshot: { quartz: "quartz body" },
	byOpsAfterBackfill: { willow: "willow body" },
};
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

it("sends a paired peer the imports a restored device can't prove it wrote", async () => {
	const paired = laneDevice("author");
	const peer = laneDevice("peer");
	lanePair(paired, peer);
	const backup = join(dirname(paired.dbPath), "backup.sqlite");
	await paired.store.db.backup(backup);
	chmodSync(backup, 0o444);
	paired.store.close();

	const author = openWithKey(paired, paired.dbPath);
	laneRemember(author, "quartz");
	laneRemember(author, "quartz private", { visibility: "private" });
	const firstFile = exported(author);
	laneRemember(author, "willow");
	const secondFile = exported(author);
	expect(provenHere(author)).toEqual(["quartz", "quartz private", "willow"]);
	author.store.close();

	const dbPath = join(dirname(author.dbPath), "restored.sqlite");
	copyFileSync(backup, dbPath);
	chmodSync(dbPath, 0o600);
	const restored = openWithKey(author, dbPath);
	try {
		expect(stored(restored)).toEqual({});
		const file = { dbPath, keysDir: restored.keysDir };
		importMemories(firstFile, file);
		laneRemember(restored, "fresh");
		laneRemember(restored, "fresh private", { visibility: "private" });
		expect(provenHere(restored)).toEqual(["fresh", "fresh private"]);

		// First contact: the peer reads a snapshot.
		const { bySnapshot, byOpsAfterBackfill } = UNAUTHORIZED_ARRIVALS;
		expect(await peerReads(restored, peer)).toContain("/v1/snapshot");
		const first = { fresh: "fresh body", ...bySnapshot };
		expectArrived({ peer, from: restored, texts: first });

		// Later the peer reads ops only. An import has none until the backfill records one.
		importMemories(secondFile, file);
		laneRemember(restored, "later");
		expect(provenHere(restored)).toEqual(["fresh", "fresh private", "later"]);
		expect(await peerReads(restored, peer)).toEqual(["/v1/ops", "/v1/status"]);
		const second = { ...first, later: "later body" };
		expectArrived({ peer, from: restored, texts: second });

		// The backfill every sync pass runs makes the import publishable without any new proof.
		const slice = runReplicationBackfillSlice(restored.store.db, { clock: () => 0 });
		expect(slice.complete).toBe(true);
		expect(provenHere(restored)).toEqual(["fresh", "fresh private", "later"]);
		expect(await peerReads(restored, peer)).toEqual(["/v1/ops", "/v1/status"]);
		expectArrived({ peer, from: restored, texts: { ...second, ...byOpsAfterBackfill } });
	} finally {
		restored.store.close();
	}
});
