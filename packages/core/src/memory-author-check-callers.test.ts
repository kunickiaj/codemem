import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { DirectNoiseEndpoint } from "./direct-noise-client.js";
import { verifyManagedOperationPage } from "./managed-operation-page.js";
import { pullManagedDirectOperations } from "./managed-operation-peer-http.js";
import { pullManagedDirectSnapshotSequence } from "./managed-snapshot-peer-http.js";
import type { ManagedTransferPageBoundary } from "./managed-transfer-boundary.js";
import {
	BOUNDARY,
	change,
	type Db,
	everything,
	evidenceFor,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	pairingOf,
	refusals,
	SELF,
	SELF_KEY,
	SPACE,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { writingPush } from "./push-transaction.js";
import { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import {
	applyPeerReplicationOps,
	getReplicationCursor,
	setReplicationCursor,
} from "./sync-replication.js";
import { insertTestPeer } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp } from "./types.js";

/*
 * These callers look at the changes themselves before they apply them. What would hold the page
 * there must not hold it once it's refused.
 */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));
vi.mock("./managed-snapshot-page.js", async (original) => ({
	...(await original<typeof import("./managed-snapshot-page.js")>()),
	verifyManagedSnapshotSignature: () => true,
}));
vi.mock("./managed-operation-page.js", async (original) => ({
	...(await original<typeof import("./managed-operation-page.js")>()),
	verifyManagedOperationPage: vi.fn(),
}));
/** Stands in for the request of a managed page. */
const transport = vi.hoisted(() => ({ page: Buffer.from("page"), duringRequest: () => {} }));
vi.mock("./managed-peer-page.js", async (original) => ({
	...(await original<typeof import("./managed-peer-page.js")>()),
	readManagedPeerPage: async (_endpoint: unknown, admitted: unknown) => {
		transport.duringRequest();
		const page = { bytes: transport.page, timestamp: "2026-12-26", signature: "signature" };
		return { page, admitted };
	},
}));
vi.mock("./managed-transfer-permission.js", async (original) => ({
	...(await original<typeof import("./managed-transfer-permission.js")>()),
	sendManagedTransferPermitCommand: async () => true,
}));

const TOMS = idFrom(TOM);
const MIAS = idFrom(MIA, 9);

let db: Db;

beforeEach(async () => {
	check.on = true;
	transport.duringRequest = () => {};
	db = await openCheckedStore();
});

afterEach(() => db.close());

const live = (id: string) =>
	db
		.prepare("SELECT title, scope_id FROM memory_items WHERE import_key = ? AND active = 1")
		.all(id);

/** Mia was known under another key before, and nobody approved the one she has now. */
const replaceMiasKey = () =>
	db
		.prepare(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
			VALUES (?, 'earlier', 'earlier', 'paired', '2026-01-01')`)
		.run(MIA);

type Window = ManagedTransferPageBoundary["permission"]["context"]["window"];

async function managedBoundary(window: Window): Promise<ManagedTransferPageBoundary> {
	const requestBytes = Buffer.from("request");
	const device = async (deviceId: string, publicKey: string) => ({
		deviceId,
		identityId: deviceId,
		bindingId: deviceId,
		keyId: (await ed25519KeyId(publicKey)) ?? "",
		fingerprint: fingerprintPublicKey(publicKey),
	});
	return {
		enabled: true,
		requestNonce: "0".repeat(32),
		requestBytes,
		permission: {
			config: {
				syncCoordinatorUrl: "coordinator-1",
				syncCoordinatorGroups: ["group-1"],
				syncCoordinatorTimeoutS: 1,
			},
			device: {
				deviceId: SELF,
				publicKey: SELF_KEY,
				fingerprint: fingerprintPublicKey(SELF_KEY),
			},
			context: {
				scopeId: SPACE,
				groupId: "group-1",
				coordinatorId: "coordinator-1",
				sender: await device(MIA, CANONICAL_PUBLIC_KEY),
				receiver: await device(SELF, SELF_KEY),
				authorityRevision: 1,
				membershipEpoch: 1,
				path: "direct",
				window,
				requestHash: createHash("sha256").update(requestBytes).digest("hex"),
			},
			readRevisionFloor: () => 1,
			endpointPath: "/unused",
		},
	};
}

const endpoint = () =>
	({ db, localDeviceId: SELF, peerDeviceId: MIA }) as unknown as DirectNoiseEndpoint;

function pairAgain() {
	db.prepare("DELETE FROM sync_peers WHERE peer_device_id = ?").run(MIA);
	insertTestPeer(db, MIA);
}

describe("managed changes", () => {
	const cursorOf = (op: ReplicationOp) => `${op.created_at}|${op.op_id}`;
	const position = () => getReplicationCursor(db, MIA, SPACE)[0];

	beforeEach(() => setReplicationCursor(db, MIA, { lastApplied: `${START}|start` }, SPACE));

	async function receive(ops: ReplicationOp[], options?: { finalizeCursor: true }) {
		vi.mocked(verifyManagedOperationPage).mockReturnValueOnce(ops);
		const last = ops.at(-1) as ReplicationOp;
		const boundary = await managedBoundary({
			kind: "operations",
			afterCursor: `${START}|start`,
			throughCursor: cursorOf(last),
		});
		return pullManagedDirectOperations(endpoint(), boundary, undefined, options);
	}

	it("go on past a refused change whose copy is in another Space", async () => {
		hold(db, TOMS, { scope_id: BOUNDARY });
		const refused = change(MIA, TOMS, { payload: text(TOM) });
		const next = change(MIA, MIAS, { payload: text(MIA) });
		check.on = false;
		await expect(receive([refused, next])).rejects.toThrow(TransferPausedError);
		check.on = true;
		const { result } = await receive([refused, next], { finalizeCursor: true });
		expect(result).toMatchObject({ applied: 1, refused: 1 });
		expect(live(TOMS)).toEqual([{ title: "Held title", scope_id: BOUNDARY }]);
		expect(evidenceFor(db, MIAS)).toMatchObject({ kind: "creator", voucherDeviceId: MIA });
		expect(refusals(db)).toMatchObject([{ id: TOMS, times: 1 }]);
		expect(position()).toBe(cursorOf(next));
	});

	it.each([true, false])("take a memory with a concept that isn't text (check: %s)", async (on) => {
		check.on = on;
		const concepts = [{ toString: null }, "Sync"];
		const ops = [7, 8, 9].map((n) =>
			change(MIA, idFrom(MIA, n), { payload: text(MIA, n === 8 ? { concepts } : {}) }),
		);
		expect((await receive(ops, { finalizeCursor: true })).result).toMatchObject({ applied: 3 });
		expect(position()).toBe(cursorOf(ops[2] as ReplicationOp));
	});

	it("go on when every change was refused", async () => {
		const refused = change(MIA, TOMS, { payload: text(TOM) });
		expect((await receive([refused], { finalizeCursor: true })).result).toMatchObject({
			applied: 0,
			refused: 1,
		});
		expect(position()).toBe(cursorOf(refused));
	});

	it("wait when the pairing changed since the request", async () => {
		transport.duringRequest = pairAgain;
		const ops = [change(MIA, MIAS, { payload: text(MIA) })];
		await expect(receive(ops)).rejects.toThrow(TransferPausedError);
		expect(live(MIAS)).toEqual([]);
		expect(position()).toBe(`${START}|start`);
	});
});

describe("a managed snapshot page", () => {
	const item = {
		entity_id: MIAS,
		op_type: "upsert",
		payload_json: JSON.stringify(text(MIA, { import_key: MIAS })),
		clock_device_id: MIA,
		clock_updated_at: "2026-12-05T00:00:00.000Z",
		clock_rev: 5,
	};

	async function receive() {
		transport.page = Buffer.from(JSON.stringify({ items: [item], nextPageToken: null }));
		const window = { kind: "snapshot", snapshotId: "snapshot-1", pageToken: null } as const;
		const page = {
			...(await managedBoundary(window)),
			snapshotPage: { limit: 10, nextPageToken: null },
		};
		const [result] = await pullManagedDirectSnapshotSequence(endpoint(), [page]);
		return result;
	}

	const bindings = () =>
		db.prepare("SELECT entity_id FROM memory_source_bindings").pluck().all() as string[];

	it("goes on past a refused item whose copy is in another Space, and stores nothing for it", async () => {
		hold(db, MIAS, { scope_id: BOUNDARY, origin_device_id: MIA });
		replaceMiasKey();
		check.on = false;
		await expect(receive()).rejects.toThrow(TransferPausedError);
		check.on = true;
		const before = everything(db);
		expect(await receive()).toMatchObject({ applied: 0, refused: 1 });
		expect(everything(db)).toEqual(before);
		expect(bindings()).toEqual([]);
		expect(refusals(db)).toMatchObject([{ id: MIAS, reason: "key_not_approved" }]);
	});

	it("applies an item from its author", async () => {
		expect(await receive()).toMatchObject({ applied: 1 });
		expect(bindings()).toEqual([MIAS]);
		expect(evidenceFor(db, MIAS)).toMatchObject({ kind: "creator", voucherDeviceId: MIA });
	});

	it("waits when the pairing changed since the request", async () => {
		transport.duringRequest = pairAgain;
		await expect(receive()).rejects.toThrow(TransferPausedError);
		expect(live(MIAS)).toEqual([]);
		expect(bindings()).toEqual([]);
	});
});

describe("the transaction of a push", () => {
	const failures = () =>
		db
			.prepare("SELECT peer_device_id, direction, error_code FROM sync_transfer_observations")
			.all();

	it("holds the check and the write together", () => {
		const during = (selected: boolean) =>
			writingPush(db, { peerDeviceId: MIA, selected }, () => db.inTransaction);
		expect([during(false), during(true)]).toEqual([true, true]);
		check.on = false;
		expect([during(false), during(true)]).toEqual([false, true]);
	});

	it.each([true, false])("keeps the record of a failed push (check: %s)", (on) => {
		check.on = on;
		db.exec(`CREATE TEMP TRIGGER fail BEFORE INSERT ON sync_transfer_receipts
			BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
		const options = {
			peerDeviceId: MIA,
			admittedFingerprint: FINGERPRINT,
			admittedPairing: pairingOf(db, MIA),
		};
		const store = { db, scanner: new SecretScanner() };
		const op = change(MIA, MIAS, { payload: text(MIA) });
		expect(() =>
			writingPush(db, { peerDeviceId: MIA, selected: false }, () =>
				applyPeerReplicationOps(store, [op], SELF, options),
			),
		).toThrow("fixture");
		expect(live(MIAS)).toEqual([]);
		expect(failures()).toMatchObject([
			{ peer_device_id: MIA, direction: "receive", error_code: "apply_failed" },
		]);
	});
});
