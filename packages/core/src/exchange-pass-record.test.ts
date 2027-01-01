import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RecordedExchangePass, recordExchangePass } from "./exchange-pass-record.js";
import {
	mismatchedPeers,
	noteOlderPeerVersion,
	outdatedPeers,
	peerUpdateAdvice,
} from "./sync-outdated-peers.js";
import { readPeerSyncActivity, recordSyncTransferObservation } from "./sync-transfer-activity.js";
import { initTestSchema } from "./test-utils.js";

/** What another process does while a pass is being recorded, before the first write. */
const meanwhile = vi.hoisted(() => ({ write: null as (() => void) | null }));
vi.mock("./sync-discovery.js", async (original) => {
	const real = await original<typeof import("./sync-discovery.js")>();
	return {
		...real,
		recordSyncAttempt: (...args: Parameters<typeof real.recordSyncAttempt>) => {
			meanwhile.write?.();
			return real.recordSyncAttempt(...args);
		},
	};
});

let db: Database.Database;

beforeEach(() => {
	open(":memory:");
});

function open(path: string): void {
	db = new Database(path);
	initTestSchema(db);
	db.prepare(`INSERT INTO sync_peers(peer_device_id, name, pairing_instance_id,
		pinned_fingerprint, created_at) VALUES ('peer', 'Laptop', 'first', 'key-a', ?)`).run(
		new Date().toISOString(),
	);
}

afterEach(() => {
	meanwhile.write = null;
	db.close();
});

type Space = RecordedExchangePass["spaces"][number];

const space = (over: Partial<Space> = {}): Space => ({
	space: "space-a",
	in: "done",
	out: "done",
	...over,
});

const pass = (over: Partial<RecordedExchangePass> = {}): RecordedExchangePass => ({
	ended: null,
	notices: "done",
	spaces: [space()],
	...over,
});

function record(result: RecordedExchangePass | null, failure?: unknown): void {
	recordExchangePass(db, "peer", {
		pass: result,
		failure,
		transport: "direct",
		pairingInstanceId: "first",
		pinnedFingerprint: "key-a",
	});
}

const attempts = () =>
	db.prepare("SELECT ok, error, failure_category FROM sync_attempts ORDER BY id").all();

function directions() {
	const activity = readPeerSyncActivity(db, ["peer"]).get("peer");
	return { send: activity?.send.errorCode, receive: activity?.receive.errorCode };
}

const WORKED = { ok: 1, error: null, failure_category: null };

it.each([
	["everything was taken", pass()],
	["more is left for the next pass", pass({ spaces: [space({ in: "more", out: "too_large" })] })],
	["a change waits for a choice", pass({ spaces: [space({ in: "waiting" })] })],
	["it ran out of time after a Space", pass({ ended: "deadline" })],
])("records a pass as working when %s", (_when, result) => {
	record(result);

	expect(attempts()).toEqual([WORKED]);
	expect(directions()).toEqual({ send: null, receive: null });
});

it.each([
	["the peer asks for a later pass", pass({ ended: "later", spaces: [] })],
	["the pairing changed", pass({ ended: "unpaired", spaces: [] })],
	["it ran out of time before any Space", pass({ ended: "deadline", spaces: [] })],
])("records nothing when %s", (_when, result) => {
	record(result);

	expect(attempts()).toEqual([]);
});

it.each(["in", "out"] as const)("records no good attempt while %s has to start over", (stream) => {
	record(pass({ spaces: [space({ [stream]: "start_over" })] }));

	expect(attempts()).toEqual([
		{ ok: 0, error: "exchange_space_start_over", failure_category: "other" },
	]);
});

it.each([
	[
		"this device couldn't take a Space",
		space({ in: "failed", error: "apply failed" }),
		{ error: "apply failed", failure_category: "other" },
		{ send: null, receive: "exchange_failed" },
	],
	[
		"the peer refused to take a Space",
		space({ out: "refused" }),
		{ error: "exchange_space_refused", failure_category: "scope" },
		{ send: "scope_rejected", receive: null },
	],
	[
		"the peer can't place this device's position",
		space({ out: "bad_position" }),
		{ error: "exchange_space_bad_position", failure_category: "other" },
		{ send: "exchange_failed", receive: null },
	],
])("records the failed direction when %s", (_when, result, attempt, codes) => {
	record(pass({ spaces: [space(), result] }));

	expect(attempts()).toEqual([{ ok: 0, ...attempt }]);
	expect(directions()).toEqual(codes);
});

it.each([
	["timeout", "connectivity"],
	["unauthorized", "trust"],
	["protocol", "compatibility"],
	["send_failed", "connectivity"],
] as const)("records a pass that ended with %s as %s", (ended, category) => {
	record(pass({ ended, spaces: [] }));

	expect(attempts()).toEqual([
		{ ok: 0, error: `exchange_pass_${ended}`, failure_category: category },
	]);
	expect(directions()).toEqual({ send: "exchange_failed", receive: "exchange_failed" });
});

it("records how many changes the pass stored and sent", () => {
	record(pass({ opsIn: 3, opsOut: 2 }));

	expect(db.prepare("SELECT ops_in, ops_out FROM sync_attempts").all()).toEqual([
		{ ops_in: 3, ops_out: 2 },
	]);
});

it("keeps the transport's reason, by which an outdated peer is named", () => {
	const reason =
		"noise_rejected: peer refused the encrypted connection (status 400); plaintext refused";

	record(null, new Error(reason));

	expect(attempts()).toMatchObject([{ ok: 0, error: reason }]);
	expect(outdatedPeers(db)).toEqual([{ peer_device_id: "peer", label: "Laptop" }]);
});

describe.each(["peer_off", "other_pair_kind"] as const)("a pass that ended with %s", (reason) => {
	const mismatch = () => record(pass({ ended: reason, spaces: [] }));

	it("names the device until a pass works", () => {
		mismatch();
		expect(mismatchedPeers(db)).toMatchObject([
			{
				peer_device_id: "peer",
				label: "Laptop",
				reason,
				message: expect.stringContaining("Laptop"),
			},
		]);
		expect(outdatedPeers(db)).toEqual([]);

		record(pass());
		expect(mismatchedPeers(db)).toEqual([]);
	});

	it("doesn't name a device that has to be updated first", () => {
		mismatch();
		noteOlderPeerVersion(db, "peer");

		expect(mismatchedPeers(db)).toEqual([]);
		expect(outdatedPeers(db)).toHaveLength(1);
	});

	it("doesn't also say that the device may need an update", () => {
		mismatch();
		expect(peerUpdateAdvice(db, "peer", { staleAfterMs: 0 })).toBeNull();

		record(pass({ ended: "timeout", spaces: [] }));
		expect(peerUpdateAdvice(db, "peer", { staleAfterMs: 0 })).toBe("may_need_update");
	});

	it("isn't read from a longer text, which a peer could have chosen", () => {
		record(pass({ spaces: [space({ in: "failed", error: `failed: exchange_pass_${reason}` })] }));

		expect(mismatchedPeers(db)).toEqual([]);
	});

	it("names no device that isn't paired any more", () => {
		mismatch();
		db.prepare("DELETE FROM sync_peers").run();

		expect(mismatchedPeers(db)).toEqual([]);
	});
});

it("takes the transport's reason over the pass's own when a send failed", () => {
	record(pass({ ended: "send_failed", spaces: [] }), new Error("peer unreachable"));

	expect(attempts()).toEqual([
		{ ok: 0, error: "peer unreachable", failure_category: "connectivity" },
	]);
});

it("clears an earlier error only once a whole pass went through", () => {
	record(pass({ spaces: [space({ in: "failed" })] }));

	record(pass({ ended: "deadline" }));
	expect(directions().receive).toBe("exchange_failed");

	record(pass());
	expect(directions().receive).toBeNull();
});

it("records nothing for a pairing that was started again during the pass", () => {
	db.prepare("UPDATE sync_peers SET pairing_instance_id = 'second'").run();

	record(pass());

	expect(attempts()).toEqual([]);
});

it("keeps a change that couldn't be applied while its Space is still waiting", () => {
	recordSyncTransferObservation(db, "peer", "receive", {
		errorCode: "apply_failed",
		scopeId: "space-a",
	});

	record(pass({ spaces: [space({ in: "waiting" })] }));
	expect(directions().receive).toBe("apply_failed");

	// A pass that doesn't reach the Space says nothing about it either.
	record(pass({ spaces: [space({ space: "space-b" })] }));
	expect(directions().receive).toBe("apply_failed");

	record(pass());
	expect(directions().receive).toBeNull();
});

it("clears a refused send once a whole pass went through", () => {
	record(pass({ spaces: [space({ out: "refused" })] }));

	record(pass());

	expect(directions()).toEqual({ send: null, receive: null });
});

it("records nothing for a device whose pinned key changed during the pass", () => {
	db.prepare("UPDATE sync_peers SET pinned_fingerprint = 'key-b'").run();

	record(null, new Error("peer unreachable"));

	expect(attempts()).toEqual([]);
});

it("records a failed notice exchange when time ran out before any Space", () => {
	record(pass({ ended: "deadline", notices: "failed", spaces: [] }));

	expect(attempts()).toMatchObject([{ ok: 0, error: "exchange_notices_failed" }]);
});

it("doesn't give one direction's error text to the other", () => {
	record(pass({ spaces: [space({ in: "refused", out: "failed", error: "request failed 503" })] }));

	expect(attempts()).toMatchObject([
		{ ok: 0, error: "exchange_space_refused", failure_category: "scope" },
	]);
});

it("keeps an error that names no Space until a whole pass has read every Space", () => {
	// The apply step doesn't say which Space a change that it couldn't take belongs to.
	recordSyncTransferObservation(db, "peer", "receive", { errorCode: "apply_failed", scopeId: "" });
	const second = space({ space: "space-b" });

	record(pass({ ended: "deadline" }));
	record(pass({ spaces: [space(), space({ space: "space-b", in: "more" })] }));
	expect(directions().receive).toBe("apply_failed");

	record(pass({ spaces: [space(), second] }));
	expect(directions().receive).toBeNull();
});

it("keeps the error until every refused Space has been read", () => {
	const second = space({ space: "space-b" });
	record(pass({ spaces: [space({ in: "refused" }), { ...second, in: "refused" }] }));

	record(pass({ spaces: [space(), { ...second, in: "more" }] }));
	expect(directions().receive).toBe("scope_rejected");

	record(pass({ spaces: [space(), second] }));
	expect(directions().receive).toBeNull();
});

it("keeps a refusal that comes after another failure in the same pass", () => {
	const second = space({ space: "space-b" });
	record(pass({ spaces: [space({ in: "failed" }), { ...second, in: "refused" }] }));

	record(pass({ spaces: [space(), { ...second, in: "more" }] }));

	expect(directions().receive).toBe("scope_rejected");
});

it.each(["peer_off", "other_pair_kind"] as const)(
	"records why the peer didn't answer when the pass ended as %s",
	(ended) => {
		record(pass({ ended, notices: null, spaces: [] }));

		expect(attempts()).toEqual([
			{ ok: 0, error: `exchange_pass_${ended}`, failure_category: "compatibility" },
		]);
	},
);

it("records a pass while another process writes to the store", () => {
	const dir = mkdtempSync(join(tmpdir(), "exchange-pass-record-"));
	db.close();
	open(join(dir, "store.sqlite"));
	db.pragma("journal_mode = WAL");
	const other = new Database(join(dir, "store.sqlite"), { timeout: 0 });
	meanwhile.write = () => {
		try {
			other.prepare("UPDATE sync_peers SET name = 'Desktop'").run();
		} catch {
			// It has to wait while this process holds the write lock.
		}
	};

	record(pass());

	expect(attempts()).toEqual([WORKED]);
	other.close();
	rmSync(dir, { recursive: true });
});
