import "../../core/src/exchange-off-test-fixtures.js";
/*
 * Which cleanup notices remove a copy here: the same ones whether the notice is pushed directly,
 * pushed over relay or pulled. The pushes are signed requests to the real routes.
 */
import { applyReplicationOps, filterReceivedOps } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairedSender } from "../../core/src/test-utils.js";
import type { ReplicationOp } from "../../core/src/types.js";
import { createSyncApp } from "./sync-app.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import {
	bytes,
	channelStore,
	json,
	memoryOp,
	SCOPE,
	signedRequest,
} from "./sync-channel-dispatch-test-fixtures.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));
// The direct requests use the plaintext sync protocol, so direct Noise is off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

type Fixture = Awaited<ReturnType<typeof channelStore>>;
let f: Fixture;

beforeEach(async () => {
	f = await channelStore();
});
afterEach(() => {
	f.cleanup();
	vi.unstubAllEnvs();
});

const pushed = (op: ReplicationOp) =>
	signedRequest(f, {
		method: "POST",
		target: "/v1/ops",
		bodyBytes: bytes({ scope_id: SCOPE, sync_capability: "scoped", ops: [op] }),
	});

const ways: [string, (op: ReplicationOp) => Promise<unknown>][] = [
	[
		"a direct push",
		async (op) => {
			const { url, method, headers, bodyBytes } = pushed(op);
			const app = createSyncApp({ storeFactory: f.storeFactory });
			const body = new Uint8Array(bodyBytes);
			return (await app.fetch(new Request(url, { method, headers, body }))).json();
		},
	],
	["a push over relay", async (op) => json(await createSyncChannelDispatcher(f)(pushed(op)))],
	[
		"a pull",
		async (op) =>
			applyReplicationOps(
				f.store.db,
				[op],
				f.localDeviceId,
				f.store.scanner,
				pairedSender(f.store.db, f.peerDeviceId),
			),
	],
];

const memoryFrom = (deviceId: string) =>
	`memory-source-v1:${Buffer.from(deviceId).toString("base64url")}:11111111-1111-4111-8111-111111111111`;
const copies = () => f.store.db.prepare("SELECT import_key FROM memory_items").pluck().all();

/** Stores a memory of that creator here, and has the paired device send a notice about it. */
async function notice(
	send: (typeof ways)[number][1],
	{ creator, target }: { creator: string; target: string | null },
) {
	const memory = { ...memoryOp(f), entity_id: memoryFrom(creator) } as ReplicationOp;
	const from = { ...memory, device_id: creator, clock_device_id: creator };
	const content = { ...JSON.parse(memory.payload_json ?? ""), origin_device_id: creator };
	applyReplicationOps(
		f.store.db,
		[{ ...from, payload_json: JSON.stringify(content) }],
		f.localDeviceId,
		f.store.scanner,
		pairedSender(f.store.db, creator),
	);
	expect(copies()).toEqual([memory.entity_id]);
	const result = await send({
		...memory,
		op_id: "notice",
		op_type: "access_cleanup",
		clock_rev: 2,
		clock_updated_at: "2026-01-02T00:00:00Z",
		created_at: "2026-01-02T00:00:00Z",
		payload_json: JSON.stringify({
			cleanup_scope_id: SCOPE,
			reason: "scope_reassignment",
			...(target ? { target_peer_device_id: target } : {}),
		}),
	});
	return { memory: memory.entity_id, result };
}

describe.each(ways)("%s", (_way, send) => {
	it.each([
		["no device", () => null],
		["this device", () => f.localDeviceId],
	])("removes the copy when its creator's notice names %s", async (_name, target) => {
		const { result } = await notice(send, { creator: f.peerDeviceId, target: target() });
		expect(result).toMatchObject({ applied: 1, skipped: 0 });
		expect(copies()).toEqual([]);
	});

	it.each([
		[
			"the notice names a third device",
			() => ({ creator: f.peerDeviceId, target: "third-device" }),
		],
		["the notice names its sender", () => ({ creator: f.peerDeviceId, target: f.peerDeviceId })],
		["the sender didn't create it", () => ({ creator: "third-device", target: f.localDeviceId })],
	])("keeps the copy when %s", async (_reason, given) => {
		const { memory } = await notice(send, given());
		expect(copies()).toEqual([memory]);
	});
});

it("refuses a notice that names a device while this device's own ID is unknown", () => {
	const op = (target?: string) => ({
		...(memoryOp(f) as ReplicationOp),
		op_type: "access_cleanup",
		payload_json: JSON.stringify({ cleanup_scope_id: SCOPE, target_peer_device_id: target }),
	});
	const sender = { peerDeviceId: f.peerDeviceId, localDeviceId: null };
	const ops = [op(), op(f.localDeviceId), op(f.peerDeviceId)];
	expect(filterReceivedOps(f.store.db, ops, sender).allowed).toEqual([ops[0]]);
});
