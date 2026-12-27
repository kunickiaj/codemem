import { describe, expect, it } from "vitest";
import {
	entriesWithinLimit,
	parseSyncEntryTooLarge,
	replyStatementsThatFit,
	SyncEntryTooLargeError,
	statementsThatFit,
	syncEntryBytes,
	syncEntryTooLargeMessage,
} from "./sync-entry-size.js";
import { chunkOpsBySize } from "./sync-replication.js";
import type { ReplicationOp } from "./types.js";

const MiB = 1024 * 1024;

describe("sync entry size", () => {
	it("passes entries through without a limit and throws for the first one over it", () => {
		const entries = [{ id: "a" }, { id: "b", body: "x".repeat(100) }];
		expect(entriesWithinLimit("op", entries, (e) => e.id, undefined)).toBe(entries);
		expect(entriesWithinLimit("op", entries, (e) => e.id, 1000)).toBe(entries);
		const failure = (() => {
			try {
				entriesWithinLimit("op", entries, (e) => e.id, 50);
			} catch (error) {
				return error;
			}
		})();
		expect(failure).toBeInstanceOf(SyncEntryTooLargeError);
		expect((failure as SyncEntryTooLargeError).toResponseBody()).toEqual({
			error: "sync_entry_too_large",
			kind: "op",
			key: "b",
			bytes: Buffer.byteLength(JSON.stringify(entries[1])) + 1,
			limit: 50,
		});
	});

	it("turns a peer's checked refusal into recovery guidance", () => {
		const reply = {
			error: "sync_entry_too_large",
			kind: "snapshot_item",
			key: "memory-source-v1:abc",
			bytes: 20 * MiB,
			limit: 16 * MiB,
		};
		const refusal = parseSyncEntryTooLarge(reply);
		expect(refusal).toEqual({
			kind: "snapshot_item",
			key: "memory-source-v1:abc",
			bytes: 20 * MiB,
			limit: 16 * MiB,
		});
		expect(refusal && syncEntryTooLargeMessage(refusal)).toBe(
			"sync_entry_too_large: memory memory-source-v1:abc is 20.0 MiB, over the 16.0 MiB this connection carries. Trim or delete it on the peer, or exclude its Project from this pairing, then sync again.",
		);
		const op = parseSyncEntryTooLarge({ ...reply, kind: "op", key: "op-1" });
		expect(op && syncEntryTooLargeMessage(op)).toBe(
			"sync_entry_too_large: change op-1 is 20.0 MiB, over the 16.0 MiB this connection carries. Trim or delete the memory on the peer, or exclude its Project from this pairing, then sync again.",
		);
	});

	it.each([
		["another error", { error: "reset_required" }],
		["no payload", null],
		["text after the code", { error: "sync_entry_too_large: arbitrary\n\u001b[31mtext" }],
		["an unknown kind", { error: "sync_entry_too_large", kind: "x", bytes: 1, limit: 1 }],
		["a string size", { error: "sync_entry_too_large", kind: "op", bytes: "1", limit: 1 }],
		["a negative size", { error: "sync_entry_too_large", kind: "op", bytes: -1, limit: 1 }],
		["a fractional limit", { error: "sync_entry_too_large", kind: "op", bytes: 1, limit: 0.5 }],
	])("refuses %s as a size refusal", (_label, payload) => {
		expect(parseSyncEntryTooLarge(payload as Record<string, unknown> | null)).toBeNull();
	});

	it("keeps peer-chosen key text out of local errors unless it is a plain identifier", () => {
		const reply = { error: "sync_entry_too_large", kind: "op", bytes: MiB, limit: 1 };
		for (const key of ["line\nbreak", "\u001b[31mred", "x".repeat(201), 42])
			expect(parseSyncEntryTooLarge({ ...reply, key })?.key).toBe("unknown");
	});
});

describe("sizes with a writer's statement", () => {
	const statement = { payload: "p".repeat(400), signature: "s".repeat(88) };
	const signed = (body: number) => ({ body: "x".repeat(body), author_statement: statement });
	const bare = (body: number) => ({ body: "x".repeat(body) });

	it("leaves the statement out of an entry's size", () => {
		expect(syncEntryBytes(signed(10))).toBe(syncEntryBytes(bare(10)));
	});

	it("keeps statements that there is room for", () => {
		const entries = [signed(10), bare(10)];

		expect(replyStatementsThatFit(entries, 2_000)).toEqual(entries);
	});

	it("drops statements that would take a page past what it can carry", () => {
		// Two entries that fit one request together only without their statements.
		const half = MiB / 2 - 2_448;

		expect(statementsThatFit([signed(half), signed(half)])).toEqual([signed(half), bare(half)]);
	});

	it("keeps a statement at exactly the room there is, and drops it one byte over", () => {
		const room = MiB - 4096;
		const fill = room - (Buffer.byteLength(JSON.stringify(signed(0))) + 1);

		expect(statementsThatFit([signed(fill)])).toEqual([signed(fill)]);
		expect(statementsThatFit([signed(fill + 1)])).toEqual([bare(fill + 1)]);
	});

	it("keeps a statement at exactly the transport's limit, and drops it one byte under", () => {
		const limit = Buffer.byteLength(JSON.stringify(signed(100))) + 1;

		expect(replyStatementsThatFit([signed(100)], limit)).toEqual([signed(100)]);
		expect(replyStatementsThatFit([signed(100)], limit - 1)).toEqual([bare(100)]);
	});

	it("gives a reply the room of a response, above a request's", () => {
		const large = signed(2 * MiB);

		expect(replyStatementsThatFit([large])).toEqual([large]);
		expect(statementsThatFit([large])).toEqual([bare(2 * MiB)]);
	});

	it("leaves statements out of the size of a push batch", () => {
		const ops = [signed(100), signed(100)] as unknown as ReplicationOp[];
		const bareBytes = Buffer.byteLength(JSON.stringify({ ops: [bare(100), bare(100)] }));

		expect(chunkOpsBySize(ops, bareBytes)).toEqual([ops]);
	});
});
