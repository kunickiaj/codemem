import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExchangePassResult } from "./exchange-pass.js";
import type { ExchangeAttempt, ExchangePeerSyncOptions } from "./exchange-peer-sync.js";
import { runExchangeSyncPass } from "./exchange-sync-pass.js";

const calls = vi.hoisted(() => ({
	attempt: null as unknown,
	options: [] as unknown[],
}));
vi.mock("./exchange-peer-sync.js", () => ({
	syncPeerOverExchange: async (options: unknown) => {
		calls.options.push(options);
		return calls.attempt;
	},
}));

let db: InstanceType<typeof Database>;

beforeEach(() => {
	db = new Database(":memory:");
});

afterEach(() => {
	db.close();
	calls.options.length = 0;
});

const pass = (over: Partial<ExchangePassResult> = {}): ExchangePassResult => ({
	ended: null,
	notices: "done",
	spaces: [{ space: "space-a", in: "done", out: "done" }],
	opsIn: 2,
	opsOut: 3,
	upsertMemoryIds: [],
	deletedMemoryIds: [],
	...over,
});

async function resultOf(attempt: Partial<ExchangeAttempt>) {
	calls.attempt = { ok: true, transport: "direct", pass: pass(), ...attempt };
	return runExchangeSyncPass(db, "peer", { keysDir: "keys", refreshAuthorization: true });
}

describe("a pass of the exchange as the daemon reads it", () => {
	it("keeps the counts and the way it went", async () => {
		expect(await resultOf({ transport: "relay" })).toEqual({
			ok: true,
			transport: "relay",
			opsIn: 2,
			opsOut: 3,
			addressErrors: [],
		});
		expect(calls.options[0]).toMatchObject({
			peerDeviceId: "peer",
			keysDir: "keys",
			refreshAuthorization: true,
		});
	});

	it.each([
		["the time ran out", pass({ ended: "deadline", spaces: [] })],
		["a Space has more to read", pass({ spaces: [{ space: "a", in: "more", out: "done" }] })],
		["a Space has more to send", pass({ spaces: [{ space: "a", in: "done", out: "more" }] })],
		["there are more removal notices", pass({ notices: "more" })],
	])("says there is more when %s", async (_when, result) => {
		expect(await resultOf({ pass: result })).toMatchObject({ more: true });
	});

	it("says why a pass didn't work, by what the connection said or else the pass", async () => {
		const refused = pass({ spaces: [{ space: "a", in: "refused", out: "done" }] });

		expect(await resultOf({ ok: false, pass: refused })).toMatchObject({
			error: "exchange_space_refused",
		});
		expect(await resultOf({ ok: false, pass: refused, error: "reset" })).toMatchObject({
			error: "reset",
		});
		expect(await resultOf({ ok: false, pass: null, error: "no address" })).toMatchObject({
			error: "no address",
			opsIn: 0,
		});
	});

	it.each([
		["another pass holds the peer", { ok: false, pass: null, busy: true }],
		["the peer asks for a later pass", { ok: false, pass: pass({ ended: "later" }) }],
	])("holds nothing against the peer when %s", async (_when, attempt) => {
		expect(await resultOf(attempt)).toMatchObject({ busy: true });
	});

	it("keeps what it learned about Spaces for the next pass on the same store", async () => {
		await resultOf({});
		await resultOf({});

		const [first, second] = calls.options as ExchangePeerSyncOptions[];
		expect(second?.memory).toBe(first?.memory);
	});
});
