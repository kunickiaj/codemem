import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { unprovenKey } from "./delivery-gate-test-fixtures.js";
import { applyManagedOperationsWithPermit } from "./managed-incremental-transfer.js";
import { verifyManagedOperationPage } from "./managed-operation-page.js";
import { verifyManagedSnapshotSignature } from "./managed-snapshot-page.js";
import { applyManagedSnapshotWithPermit } from "./managed-snapshot-receiver.js";
import type { ManagedTransferPageBoundary } from "./managed-transfer-boundary.js";
import { sendManagedTransferPermitCommand } from "./managed-transfer-permission.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import * as replication from "./sync-replication.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";
import { TransferPausedError } from "./transfer-paused.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

// Envelope and coordinator permit interoperability are covered by the Noise suite.
// Stub those two decisions here so each case isolates the receiver's local checks.
vi.mock("./managed-snapshot-page.js", async (original) => ({
	...(await original<typeof import("./managed-snapshot-page.js")>()),
	verifyManagedSnapshotSignature: vi.fn(() => true),
}));
vi.mock("./managed-operation-page.js", async (original) => ({
	...(await original<typeof import("./managed-operation-page.js")>()),
	verifyManagedOperationPage: vi.fn(),
}));
vi.mock("./managed-transfer-permission.js", async (original) => ({
	...(await original<typeof import("./managed-transfer-permission.js")>()),
	sendManagedTransferPermitCommand: vi.fn(async () => true),
}));

const scopeId = "fixture-space";
const groupId = "fixture-group";
const coordinatorId = "https://coordinator.example.invalid";
const receiverId = "fixture-receiver";
const senderId = "fixture-sender";
const stamp = "2026-01-01T00:00:00.000Z";
const senderKey = CANONICAL_PUBLIC_KEY;
const receiverKey = unprovenKey();
const scanner = new SecretScanner();

function keyFor(deviceId: string): string {
	const namespace = Buffer.from(deviceId).toString("base64url");
	return `memory-source-v1:${namespace}:00000000-0000-4000-8000-000000000001`;
}

const importKey = keyFor(senderId);
const content = {
	title: "Fixture note",
	body_text: "Synthetic snapshot content",
	scope_id: scopeId,
	import_key: importKey,
	origin_device_id: senderId,
	active: 1,
	visibility: "shared",
};

function item(changes: Partial<SyncMemorySnapshotItem> = {}): SyncMemorySnapshotItem {
	return {
		entity_id: importKey,
		op_type: "upsert",
		payload_json: JSON.stringify(content),
		clock_device_id: senderId,
		clock_updated_at: stamp,
		clock_rev: 1,
		...changes,
	};
}

const withContent = (changes: Record<string, unknown>) =>
	item({ payload_json: JSON.stringify({ ...content, ...changes }) });

let db: Database.Database;
let boundary: ManagedTransferPageBoundary;

async function pin(deviceId: string, publicKey: string) {
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("Missing fixture key ID");
	return {
		deviceId,
		identityId: deviceId,
		bindingId: deviceId,
		keyId,
		fingerprint: fingerprintPublicKey(publicKey),
	};
}

beforeEach(async () => {
	vi.clearAllMocks();
	db = new Database(":memory:");
	initTestSchema(db);
	const sender = await pin(senderId, senderKey);
	const receiver = await pin(receiverId, receiverKey);
	recordTestLocalIdentity(db, receiverId, receiverKey);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(senderId, senderKey, sender.fingerprint, stamp);
	db.prepare(
		`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
		   group_id, membership_epoch, status, created_at, updated_at)
		 VALUES (?, 'Fixture Space', 'team', 'coordinator', ?, ?, 1, 'active', ?, ?)`,
	).run(scopeId, coordinatorId, groupId, stamp, stamp);
	const addMember = db.prepare(
		`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		 VALUES (?, ?, 'member', 'active', 1, ?)`,
	);
	for (const deviceId of [senderId, receiverId]) addMember.run(scopeId, deviceId, stamp);
	await refreshTestScopeRows(db, { [senderId]: senderKey, [receiverId]: receiverKey });
	const requestBytes = Buffer.from("fixture request");
	boundary = {
		enabled: true,
		requestNonce: "0".repeat(32),
		requestBytes,
		permission: {
			config: {
				syncCoordinatorUrl: coordinatorId,
				syncCoordinatorGroups: [groupId],
				syncCoordinatorTimeoutS: 1,
			},
			device: { deviceId: receiverId, publicKey: receiverKey, fingerprint: receiver.fingerprint },
			context: {
				scopeId,
				groupId,
				coordinatorId,
				sender,
				receiver,
				authorityRevision: 1,
				membershipEpoch: 1,
				path: "direct",
				window: { kind: "snapshot", snapshotId: "fixture-snapshot", pageToken: null },
				requestHash: createHash("sha256").update(requestBytes).digest("hex"),
			},
			readRevisionFloor: () => 1,
			endpointPath: "/fixture",
			fetch: async () => {
				throw new Error("Unexpected network request in managed snapshot fixture");
			},
		},
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

const bytesFor = (items: unknown[], nextPageToken: string | null = null) =>
	Buffer.from(JSON.stringify({ items, nextPageToken }));

const receive = (bytes: Uint8Array) =>
	applyManagedSnapshotWithPermit(
		db,
		{ bytes, timestamp: stamp, signature: "fixture" },
		boundary,
		scanner,
		null,
		readPairingInstanceId(db, senderId),
	);

const receivedCopies = () =>
	db.prepare("SELECT import_key, scope_id, title FROM memory_items ORDER BY id").all();

it("applies a valid managed snapshot page under a receiver permit", async () => {
	const result = await receive(bytesFor([item()]));

	expect(result).toMatchObject({ result: { applied: 1 }, permitCompleted: true });
	expect(receivedCopies()).toEqual([
		{ import_key: importKey, scope_id: scopeId, title: content.title },
	]);
	expect(
		vi.mocked(sendManagedTransferPermitCommand).mock.calls.map(([, command]) => command.action),
	).toEqual(["acquire", "complete"]);
});

it("rechecks the local key after acquiring a managed snapshot permit", async () => {
	vi.mocked(sendManagedTransferPermitCommand).mockImplementationOnce(async (_request, command) => {
		expect(command.action).toBe("acquire");
		db.prepare("UPDATE sync_device SET fingerprint = ? WHERE device_id = ?").run(
			"different-fixture",
			receiverId,
		);
		return true;
	});
	const apply = vi.spyOn(replication, "applyReplicationOps");

	await expect(receive(bytesFor([item()]))).rejects.toThrow(TransferPausedError);

	expect(verifyManagedSnapshotSignature).toHaveBeenCalledOnce();
	expect(apply).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
	expect(
		vi.mocked(sendManagedTransferPermitCommand).mock.calls.map(([, command]) => command.action),
	).toEqual(["acquire", "complete"]);
});

it("rolls back a managed snapshot when apply places the copy outside its permitted Space", async () => {
	db.exec(`CREATE TEMP TRIGGER fixture_local_placement AFTER INSERT ON memory_items
		BEGIN
			UPDATE memory_items SET scope_id = 'other-space' WHERE id = NEW.id;
		END`);
	const apply = vi.spyOn(replication, "applyReplicationOps");

	await expect(receive(bytesFor([item()]))).rejects.toThrow(TransferPausedError);

	expect(apply).toHaveReturnedWith(expect.objectContaining({ applied: 1, errors: [] }));
	expect(receivedCopies()).toEqual([]);
	expect(db.prepare("SELECT op_id FROM replication_ops").all()).toEqual([]);
	expect(
		vi.mocked(sendManagedTransferPermitCommand).mock.calls.map(([, command]) => command.action),
	).toEqual(["acquire", "complete"]);
});

it.each([
	["a delete operation", item({ op_type: "delete" })],
	["a missing key", { ...item(), entity_id: undefined }],
	[
		"a different key namespace",
		item({
			entity_id: keyFor(receiverId),
			payload_json: JSON.stringify({ ...content, import_key: keyFor(receiverId) }),
		}),
	],
	["a different clock writer", item({ clock_device_id: receiverId })],
	["an invalid clock date", item({ clock_updated_at: "invalid" })],
	["a missing clock date", { ...item(), clock_updated_at: undefined }],
	["a nonnumeric revision", { ...item(), clock_rev: "1" }],
	["a fractional revision", item({ clock_rev: 1.5 })],
	["a zero revision", item({ clock_rev: 0 })],
	["non-text content", { ...item(), payload_json: content }],
	["noncanonical content", item({ payload_json: JSON.stringify(content, null, 1) })],
	["a different payload Space", withContent({ scope_id: "another-space" })],
	["a different payload import key", withContent({ import_key: keyFor(receiverId) })],
	["a different stored origin", withContent({ origin_device_id: receiverId })],
	["an inactive memory", withContent({ active: 0 })],
	["a deletion time", withContent({ deleted_at: stamp })],
	["a deletion marker", withContent({ has_deleted_at: true })],
	["an unsupported visibility", withContent({ visibility: "fixture-unknown" })],
	["a private memory", withContent({ visibility: "private" })],
])("refuses a managed snapshot before acquiring a permit for %s", async (_case, invalid) => {
	await expect(receive(bytesFor([invalid]))).rejects.toThrow(TransferPausedError);

	expect(verifyManagedSnapshotSignature).toHaveBeenCalledOnce();
	expect(sendManagedTransferPermitCommand).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
});

function operation(opId: string, serial: number): ReplicationOp {
	const key = `${importKey.slice(0, -1)}${serial}`;
	return {
		op_id: opId,
		entity_type: "memory_item",
		entity_id: key,
		op_type: "upsert",
		payload_json: JSON.stringify({ ...content, import_key: key }),
		clock_device_id: senderId,
		device_id: senderId,
		clock_updated_at: stamp,
		created_at: stamp,
		clock_rev: 1,
		scope_id: scopeId,
	};
}

function receiveOperations(ops: ReplicationOp[], afterOpId: string | null = null) {
	vi.mocked(verifyManagedOperationPage).mockReturnValueOnce(ops);
	return applyManagedOperationsWithPermit(
		db,
		{
			page: {
				bytes: Buffer.from("fixture signed operations"),
				timestamp: stamp,
				signature: "fixture",
			},
			localDeviceId: receiverId,
			peerDeviceId: senderId,
			pairingInstanceId: readPairingInstanceId(db, senderId),
			scanner,
		},
		{
			...boundary,
			permission: {
				...boundary.permission,
				context: {
					...boundary.permission.context,
					window: {
						kind: "operations",
						afterCursor: afterOpId === null ? null : `${stamp}|${afterOpId}`,
						throughCursor: `${stamp}|c`,
					},
				},
			},
		},
	);
}

it("applies a managed operation page in its permitted order", async () => {
	const result = await receiveOperations([operation("a", 1), operation("c", 3)]);

	expect(result).toMatchObject({ result: { applied: 2 }, permitCompleted: true });
	expect(receivedCopies()).toHaveLength(2);
});

it.each([
	["an empty page", []],
	["operations out of order", [operation("b", 2), operation("a", 1), operation("c", 3)]],
	["a page ending before its permitted position", [operation("a", 1), operation("b", 2)]],
	["a page ending beyond its permitted position", [operation("a", 1), operation("d", 4)]],
	[
		"an unsupported operation",
		[operation("a", 1), { ...operation("c", 3), op_type: "access_cleanup" }],
	],
	[
		"private operation content",
		[
			operation("a", 1),
			{
				...operation("c", 3),
				payload_json: JSON.stringify({ ...content, visibility: "private" }),
			},
		],
	],
	["a nonobject payload", [operation("a", 1), { ...operation("c", 3), payload_json: "[]" }]],
] satisfies Array<[string, ReplicationOp[]]>)("applies nothing from %s", async (_case, ops) => {
	const apply = vi.spyOn(replication, "applyReplicationOps");

	await expect(receiveOperations(ops)).rejects.toThrow(TransferPausedError);

	expect(verifyManagedOperationPage).toHaveBeenCalledOnce();
	expect(apply).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
	expect(db.prepare("SELECT op_id FROM replication_ops").all()).toEqual([]);
});

it("refuses a managed page that repeats the permitted starting operation", async () => {
	await expect(receiveOperations([operation("a", 1), operation("c", 3)], "a")).rejects.toThrow(
		TransferPausedError,
	);
	expect(receivedCopies()).toEqual([]);
	expect(db.prepare("SELECT op_id FROM replication_ops").all()).toEqual([]);
});

it.each(["snapshot", "operations"] as const)(
	"leaves an existing copy in another Space alone when receiving %s",
	async (mode) => {
		const session = db.prepare("INSERT INTO sessions(started_at) VALUES (?)").run(stamp);
		db.prepare(
			`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			   import_key, visibility, scope_id, origin_device_id)
			 VALUES (?, 'discovery', 'Other copy', 'Kept', ?, ?, ?, 'shared', 'other-space', ?)`,
		).run(session.lastInsertRowid, stamp, stamp, importKey, senderId);
		const before = receivedCopies();
		const apply = vi.spyOn(replication, "applyReplicationOps");

		const incoming =
			mode === "snapshot" ? receive(bytesFor([item()])) : receiveOperations([operation("c", 1)]);

		await expect(incoming).rejects.toThrow(TransferPausedError);
		expect(apply).not.toHaveBeenCalled();
		expect(receivedCopies()).toEqual(before);
		expect(db.prepare("SELECT op_id FROM replication_ops").all()).toEqual([]);
	},
);

it("refuses an oversized managed snapshot before verifying its envelope", async () => {
	await expect(receive(new Uint8Array(replication.SYNC_PAGE_MAX_BYTES + 1))).rejects.toThrow(
		TransferPausedError,
	);

	expect(verifyManagedSnapshotSignature).not.toHaveBeenCalled();
	expect(sendManagedTransferPermitCommand).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
});

it.each([
	[
		"an archived Space",
		"UPDATE replication_scopes SET status = 'archived' WHERE scope_id = ?",
		scopeId,
	],
	[
		"a newer Space epoch",
		"UPDATE replication_scopes SET membership_epoch = 2 WHERE scope_id = ?",
		scopeId,
	],
	[
		"a different coordinator",
		"UPDATE replication_scopes SET coordinator_id = 'different-fixture' WHERE scope_id = ?",
		scopeId,
	],
	[
		"a changed peer pin",
		"UPDATE sync_peers SET pinned_fingerprint = 'different-fixture' WHERE peer_device_id = ?",
		senderId,
	],
	[
		"a changed local fingerprint",
		"UPDATE sync_device SET fingerprint = 'different-fixture' WHERE device_id = ?",
		receiverId,
	],
])("refuses a managed snapshot before verification for %s", async (_case, sql, id) => {
	db.prepare(sql).run(id);

	await expect(receive(bytesFor([item()]))).rejects.toThrow(TransferPausedError);

	expect(verifyManagedSnapshotSignature).not.toHaveBeenCalled();
	expect(sendManagedTransferPermitCommand).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
});

it.each([
	["invalid UTF-8", Buffer.from([255])],
	["no item array", Buffer.from(JSON.stringify({ items: {}, nextPageToken: null }))],
	["a different continuation", bytesFor([item()], "different-continuation")],
	["a noncanonical page", Buffer.from(` ${bytesFor([item()]).toString()}`)],
	["a repeated memory key", bytesFor([item(), item()])],
])("refuses %s in a managed snapshot envelope", async (_case, bytes) => {
	await expect(receive(bytes)).rejects.toThrow(TransferPausedError);

	expect(verifyManagedSnapshotSignature).toHaveBeenCalledOnce();
	expect(sendManagedTransferPermitCommand).not.toHaveBeenCalled();
	expect(receivedCopies()).toEqual([]);
});

/** An older and a newer copy of the memory an operation names, so it has no clear target. */
function storeTwice(key: string) {
	const session = insertTestSession(db);
	for (const [title, rev] of [
		["First", 0],
		["Second", 2],
	])
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, rev, visibility, scope_id, origin_device_id, metadata_json)
			VALUES (?, 'discovery', ?, 'body', ?, ?, ?, ?, 'shared', ?, ?, '{}')`).run(
			session,
			title,
			stamp,
			stamp,
			key,
			rev,
			scopeId,
			senderId,
		);
}

const unapplied = () =>
	db.prepare("SELECT peer_device_id, stream, reason FROM unapplied_changes").all();

it("records an operation a managed receive leaves unapplied, once its transaction ended", async () => {
	const ambiguous = operation("c", 1);
	storeTwice(ambiguous.entity_id);

	await receiveOperations([ambiguous]);

	expect(unapplied()).toEqual([
		{ peer_device_id: senderId, stream: scopeId, reason: "two_copies" },
	]);
});

it("records nothing for a managed receive that is rolled back", async () => {
	const ambiguous = operation("a", 1);
	storeTwice(ambiguous.entity_id);
	db.exec(`CREATE TEMP TRIGGER fixture_refused_write BEFORE INSERT ON memory_items
		BEGIN SELECT RAISE(ABORT, 'fixture'); END`);

	await expect(receiveOperations([ambiguous, operation("c", 3)])).rejects.toThrow(
		TransferPausedError,
	);

	expect(unapplied()).toEqual([]);
});
