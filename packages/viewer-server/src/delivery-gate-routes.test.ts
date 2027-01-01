import "../../core/src/exchange-off-test-fixtures.js";
/*
 * What the sync routes answer a paired device for the same access state.
 *
 * Every route that carries a Space's memories decides for itself whether the peer may have
 * them. These tests send real signed requests to each one and pin the answers side by side,
 * disagreements included, so moving the routes onto one shared decision shows every answer
 * that would change.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildDirectPeerAuthHeaders,
	ensureDeviceIdentity,
	fingerprintPublicKey,
	loadPublicKey,
	MemoryStore,
	recordReplicationOp,
	SYNC_CAPABILITY_HEADER,
	setSyncResetState,
} from "@codemem/core";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	afterConfirmation,
	arrangeGateState,
	GATE_CONFIRMED_AT,
	GATE_SPACE,
	GATE_STATE_NAMES,
	type GateStateName,
	insertGateMemory,
	insertGateSpace,
	unprovenKey,
} from "../../core/src/delivery-gate-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import { initTestSchema } from "../../core/src/test-utils.js";
import { syncProtocolRoutes } from "./routes/sync.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

// These tests cover the plaintext sync protocol, so they run with direct Noise off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const SCOPED = `scope_id=${GATE_SPACE}&generation=1&snapshot_id=gate-snapshot`;
const MONTH = 30 * 24 * 60 * 60_000;

interface Signer {
	deviceId: string;
	publicKey: string;
	keysDir: string;
}

let directory: string;
let local: Signer;
let peer: Signer;
let store: MemoryStore;
let storeCount = 0;

/** Creates a device with its own signing key, away from the user's keys. */
function createSigner(name: string): Signer {
	const keysDir = join(directory, name);
	const db = new Database(":memory:");
	initTestSchema(db);
	const [deviceId] = ensureDeviceIdentity(db, { keysDir });
	db.close();
	const publicKey = loadPublicKey(keysDir);
	if (!publicKey) throw new Error("Missing fixture signing key");
	return { deviceId, publicKey, keysDir };
}

beforeAll(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-delivery-gate-routes-"));
	local = createSigner("local");
	peer = createSigner("peer");
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(GATE_CONFIRMED_AT));
	vi.stubEnv("CODEMEM_KEYS_DIR", local.keysDir);
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.stubGlobal("fetch", () => {
		throw new Error("Unexpected network call");
	});
	storeCount += 1;
	store = new MemoryStore(join(directory, `store-${storeCount}.sqlite`));
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** Both devices share the Space, this device holds one memory in it, and `device` is in the state. */
async function arrange(state: GateStateName, device: Signer): Promise<void> {
	const { db } = store;
	db.prepare("DELETE FROM sync_device").run();
	db.prepare(
		"INSERT INTO sync_device(device_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(local.deviceId, local.publicKey, fingerprintPublicKey(local.publicKey), GATE_CONFIRMED_AT);
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run(peer.deviceId, peer.publicKey, fingerprintPublicKey(peer.publicKey), GATE_CONFIRMED_AT);
	insertGateSpace(db, [local.deviceId, peer.deviceId]);
	const keys = { [local.deviceId]: local.publicKey, [peer.deviceId]: peer.publicKey };
	// A request is signed with the pinned key, so here the proof is what names another one.
	if (state === "a member signing with a key the proof does not name")
		keys[device.deviceId] = unprovenKey();
	await refreshTestScopeRows(db, keys);
	const reset = { generation: 1, snapshot_id: "gate-snapshot", baseline_cursor: null };
	setSyncResetState(db, reset, GATE_SPACE);
	const memoryId = insertGateMemory(db, { deviceId: local.deviceId });
	recordReplicationOp(db, { memoryId, opType: "upsert", deviceId: local.deviceId });
	arrangeGateState(db, state, device.deviceId);
}

async function request(path: string, body?: Record<string, unknown>) {
	return signedRequest(path, body ? JSON.stringify(body) : undefined);
}

async function signedRequest(path: string, text?: string) {
	const url = `http://localhost${path}`;
	const method = text === undefined ? "GET" : "POST";
	const headers = buildDirectPeerAuthHeaders({
		deviceId: peer.deviceId,
		recipientId: local.deviceId,
		method,
		url,
		bodyBytes: Buffer.from(text ?? ""),
		keysDir: peer.keysDir,
	});
	headers[SYNC_CAPABILITY_HEADER] = "scoped";
	headers["Content-Type"] = "application/json";
	const app = syncProtocolRoutes(() => store);
	const response = await app.request(url, { method, headers, body: text });
	const payload = (await response.json()) as Record<string, unknown>;
	return { status: response.status, payload };
}

/** A memory the peer wrote in the Space. */
function peerOp(id: string) {
	return {
		op_id: id,
		entity_type: "memory_item",
		entity_id: `${id}-memory`,
		op_type: "upsert",
		payload_json: JSON.stringify({
			body_text: "Peer body",
			created_at: GATE_CONFIRMED_AT,
			kind: "discovery",
			origin_device_id: peer.deviceId,
			project: "garden",
			scope_id: GATE_SPACE,
			title: id,
			updated_at: GATE_CONFIRMED_AT,
			visibility: "shared",
		}),
		clock_rev: 1,
		clock_updated_at: GATE_CONFIRMED_AT,
		clock_device_id: peer.deviceId,
		device_id: peer.deviceId,
		created_at: GATE_CONFIRMED_AT,
		scope_id: GATE_SPACE,
	};
}

/** "sent" with content, "empty" for a success without any, or the refusal the peer is told. */
async function read(path: string): Promise<string> {
	const { status, payload } = await request(path);
	if (status !== 200) return `${status} ${payload.error}`;
	const rows = (payload.items ?? payload.ops) as unknown[];
	return rows.length > 0 ? "sent" : "empty";
}

async function push(id: string, envelope: Record<string, unknown>): Promise<string> {
	const body = { sync_capability: "scoped", ...envelope, ops: [peerOp(id)] };
	const { status, payload } = await request("/v1/ops", body);
	if (status !== 200) return `${status} ${payload.error}`;
	const stored = store.db
		.prepare("SELECT 1 FROM memory_items WHERE import_key = ?")
		.get(`${id}-memory`);
	return stored ? "stored" : "not stored";
}

async function listed(): Promise<boolean> {
	const { payload } = await request("/v1/status");
	const scopes = payload.authorized_scopes as Array<{ scope_id: string }>;
	return scopes.some((scope) => scope.scope_id === GATE_SPACE);
}

interface RouteAnswers {
	/** GET /v1/status without a Space: whether it lists the Space. */
	listed: boolean;
	/** GET /v1/snapshot for the Space. */
	snapshot: string;
	/** GET /v1/ops for the Space. */
	changes: string;
	/** POST /v1/ops naming the Space for the whole batch. */
	push: string;
	/** POST /v1/ops with the Space named only by the change itself. */
	defaultPush: string;
}

async function routeAnswers(): Promise<RouteAnswers> {
	return {
		listed: await listed(),
		snapshot: await read(`/v1/snapshot?${SCOPED}`),
		changes: await read(`/v1/ops?${SCOPED}`),
		push: await push("named", { scope_id: GATE_SPACE }),
		defaultPush: await push("unnamed", {}),
	};
}

const NOTHING_READ = {
	listed: false,
	snapshot: "409 reset_required",
	changes: "409 reset_required",
	push: "409 reset_required",
};
/** The membership row alone already refuses the change, before any proof is read. */
const REFUSED: RouteAnswers = { ...NOTHING_READ, defaultPush: "403 scope_rejected" };
/** The row passes the change, and the check for a proof then refuses the batch. */
const UNPROVEN: RouteAnswers = { ...NOTHING_READ, defaultPush: "409 reset_required" };
const ALLOWED: RouteAnswers = {
	listed: true,
	snapshot: "sent",
	changes: "sent",
	push: "stored",
	defaultPush: "stored",
};

const ROUTE_ANSWERS: Record<GateStateName, RouteAnswers> = {
	"a current, proven member": ALLOWED,
	"a member whose proof is missing": UNPROVEN,
	"a member whose cached membership changed since the proof": UNPROVEN,
	"a member signing with a key the proof does not name": UNPROVEN,
	"a member with no key": UNPROVEN,
	"a member whose last refresh failed": ALLOWED,
	"a device with no membership": REFUSED,
	"a revoked member": REFUSED,
	"a member at an older epoch than the Space": REFUSED,
	"a member of an archived Space": REFUSED,
	"a member of a Space this device has no record of": REFUSED,
	"a member this device's sharing rules refuse": REFUSED,
	"a member of a Space no coordinator manages (manual)": REFUSED,
	"a member of a Space no coordinator manages (invite)": REFUSED,
	"a member of a Space kept on this device only": REFUSED,
	// The Space is listed, and its content waits.
	"a member of a Space with an authority this version does not know": {
		...ALLOWED,
		snapshot: "503 transfer_paused",
		changes: "empty",
		push: "409 reset_required",
		defaultPush: "409 reset_required",
	},
	// The batch succeeds and leaves the change out, so the peer does not send it again.
	"a member of a Space this device left locally": { ...NOTHING_READ, defaultPush: "not stored" },
};

/** The pairing must hold the key a request is signed with, so no request arrives without one. */
const STATES = GATE_STATE_NAMES.filter((state) => state !== "a member with no key");

describe.each([
	["the paired device", () => peer],
	["this device", () => local],
] as const)("sync routes when %s is", (_label, device) => {
	it.each(STATES)("%s", async (state) => {
		await arrange(state, device());

		expect(await routeAnswers()).toEqual(ROUTE_ANSWERS[state]);
	});
});

describe("signed batch inputs", () => {
	beforeEach(async () => arrange("a current, proven member", peer));

	const stored = (id: string) => ({
		memory: store.db.prepare("SELECT 1 FROM memory_items WHERE import_key = ?").get(`${id}-memory`),
		op: store.db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(id),
	});

	it.each([
		["invalid JSON", '{"ops":', "invalid_json"],
		["a null body", "null", "invalid_json"],
		["an array body", "[]", "invalid_json"],
		["a scalar body", "42", "invalid_json"],
		["a non-array operation list", '{"ops":{}}', "invalid_ops"],
	])("refuses %s", async (_case, body, error) => {
		expect(await signedRequest("/v1/ops", body)).toEqual({
			status: 400,
			payload: { error },
		});
	});

	it("checks the operation count before normalizing a batch", async () => {
		const id = "counted";
		const operationLimit = 2_000;
		const ops = [peerOp(id), ...Array.from({ length: operationLimit }, () => null)];

		expect(await request("/v1/ops", { scope_id: GATE_SPACE, ops })).toEqual({
			status: 413,
			payload: { error: "too_many_ops" },
		});
		expect(stored(id)).toEqual({ memory: undefined, op: undefined });
		expect(await push(id, { scope_id: GATE_SPACE })).toBe("stored");
	});

	it.each(["device_id", "clock_device_id"] as const)(
		"refuses the entire signed batch if %s names another device",
		async (field) => {
			const valid = peerOp("valid");
			const invalid = { ...peerOp("unmatched"), [field]: local.deviceId };
			const response = await request("/v1/ops", {
				scope_id: GATE_SPACE,
				ops: [valid, invalid],
			});

			expect(response).toEqual({
				status: 400,
				payload: { error: "invalid_op_device", reason: "device_id_mismatch", op_id: invalid.op_id },
			});
			expect(stored(valid.op_id)).toEqual({ memory: undefined, op: undefined });
			expect(stored(invalid.op_id)).toEqual({ memory: undefined, op: undefined });
		},
	);

	it("requires a snapshot identifier when serving a page", async () => {
		const response = await request(`/v1/snapshot?scope_id=${GATE_SPACE}&generation=1`);

		expect(response).toEqual({ status: 400, payload: { error: "missing_snapshot_id" } });
	});
});

describe("a push that names a memory this device holds for review", () => {
	it.each([
		["with no other members", false],
		["with the peer as a member", true],
	])("leaves it alone where a Space %s replaced the review's record", async (_name, member) => {
		await arrange("a current, proven member", peer);
		const { db } = store;
		const review = "legacy-shared-review";
		db.prepare("DELETE FROM replication_scopes WHERE scope_id = ?").run(review);
		const columns = "coordinator_id, group_id, membership_epoch, status, created_at, updated_at";
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, ${columns})
			SELECT ?, label, kind, authority_type, ${columns} FROM replication_scopes
			WHERE scope_id = ?`).run(review, GATE_SPACE);
		if (member)
			db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status,
				membership_epoch, coordinator_id, group_id, updated_at)
				SELECT ?, device_id, role, status, membership_epoch, coordinator_id, group_id, updated_at
				FROM scope_memberships WHERE scope_id = ?`).run(review, GATE_SPACE);
		const held = insertGateMemory(db, { deviceId: local.deviceId });
		db.prepare("UPDATE memory_items SET scope_id = ?, import_key = 'held-memory' WHERE id = ?").run(
			review,
			held,
		);
		const read = () => db.prepare("SELECT * FROM memory_items WHERE id = ?").get(held);
		const before = read();
		const update = { ...peerOp("held"), clock_rev: 9, clock_updated_at: afterConfirmation(1000) };
		const removal = { ...update, op_id: "held-delete", op_type: "delete", payload_json: null };

		for (const op of [update, removal]) {
			await request("/v1/ops", { sync_capability: "scoped", scope_id: GATE_SPACE, ops: [op] });
			expect(read()).toEqual(before);
		}
	});
});

describe("a change that the pairing's Project filter withholds", () => {
	it("tells the peer that one was withheld and why, without naming its Project or Space", async () => {
		await arrange("a current, proven member", peer);
		store.db.prepare("UPDATE sync_peers SET projects_exclude_json = ?").run('["garden"]');

		const pulled = await request(`/v1/ops?${SCOPED}`);
		const body = { sync_capability: "scoped", scope_id: GATE_SPACE, ops: [peerOp("sent")] };
		const pushed = await request("/v1/ops", body);

		expect(pulled).toMatchObject({ status: 200, payload: { ops: [], skipped: 1 } });
		expect(pushed).toMatchObject({ status: 200, payload: { applied: 0, skipped: 1 } });
		const detail = { reason: "project_filter", skipped_count: 1 };
		expect(pulled.payload.skipped_detail).toEqual(detail);
		expect(pushed.payload.skipped_detail).toEqual(detail);
		expect(JSON.stringify(pulled.payload)).not.toContain("garden");
	});
});

describe("the Project filter that a push is checked against", () => {
	it("is read in the transaction that applies the push", async () => {
		await arrange("a current, proven member", peer);
		const { db } = store;
		const prepare = db.prepare.bind(db);
		const reads: boolean[] = [];
		vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
			if (sql.includes("projects_include_json")) reads.push(db.inTransaction);
			return prepare(sql);
		}) as typeof db.prepare);

		expect(await push("held", { scope_id: GATE_SPACE })).toBe("stored");

		expect(reads.length).toBeGreaterThan(0);
		expect(reads).not.toContain(false);
	});
});

describe("sync routes long after the last confirmation", () => {
	it("still answer as they did when it was confirmed", async () => {
		await arrange("a current, proven member", peer);
		vi.setSystemTime(afterConfirmation(MONTH));

		expect(await routeAnswers()).toEqual(ALLOWED);
	});
});

describe("sync routes for a pairing whose Project filter blocks the memory's Project", () => {
	it("list the Space and leave the memory out in both directions", async () => {
		await arrange("a current, proven member", peer);
		store.db.prepare("UPDATE sync_peers SET projects_exclude_json = '[\"garden\"]'").run();

		expect(await routeAnswers()).toEqual({
			listed: true,
			snapshot: "empty",
			changes: "empty",
			push: "not stored",
			defaultPush: "not stored",
		});
	});
});

describe("a deletion the author pushes after this device's Project filter changed", () => {
	const FILTERS: Array<[string, string, string]> = [
		["blocks its Project", "projects_exclude_json", '["garden"]'],
		["allows only another Project", "projects_include_json", '["orchard"]'],
	];
	const deletion = { op_type: "delete", payload_json: null };
	const rows = () =>
		store.db.prepare("SELECT import_key, title, active FROM memory_items ORDER BY id").all();

	/** A memory ID that names the device that created the memory, as new memories have. */
	const idFrom = (deviceId: string) =>
		`memory-source-v1:${Buffer.from(deviceId).toString("base64url")}:11111111-1111-4111-8111-111111111111`;

	/** The peer sent this memory, it is stored here under this ID, and then the filter changes. */
	async function holdThenFilter(id: string, column: string, list: string): Promise<void> {
		await arrange("a current, proven member", peer);
		expect(await push("held", { scope_id: GATE_SPACE })).toBe("stored");
		store.db
			.prepare("UPDATE memory_items SET import_key = ? WHERE import_key = 'held-memory'")
			.run(id);
		store.db.prepare(`UPDATE sync_peers SET ${column} = ?`).run(list);
	}

	function pushOp(id: string, change: Record<string, unknown>) {
		const op = {
			...peerOp("held"),
			op_id: "held-later",
			entity_id: id,
			clock_rev: 9,
			clock_updated_at: afterConfirmation(1000).toISOString(),
			...change,
		};
		const body = { sync_capability: "scoped", scope_id: GATE_SPACE, ops: [op] };
		return request("/v1/ops", body);
	}

	async function expectSkipped(id: string, change: Record<string, unknown>): Promise<void> {
		const before = rows();
		const { payload } = await pushOp(id, change);
		expect(payload).toMatchObject({ applied: 0, skipped: 1 });
		expect(rows()).toEqual(before);
		expect(store.db.prepare("SELECT 1 FROM memory_tombstones").all()).toEqual([]);
	}

	describe.each(FILTERS)("when it %s", (_name, column, list) => {
		it("reaches the copy held here", async () => {
			const id = idFrom(peer.deviceId);
			await holdThenFilter(id, column, list);

			const { payload } = await pushOp(id, deletion);

			expect(payload).toMatchObject({ applied: 1, skipped: 0 });
			expect(rows()).toContainEqual({ import_key: id, title: "held", active: 0 });
		});

		it("leaves the copy alone on an edit", async () => {
			const id = idFrom(peer.deviceId);
			await holdThenFilter(id, column, list);

			await expectSkipped(id, {});
		});

		// The stored copy says it came from the sender in each of these.
		it.each([
			["this device", () => idFrom(local.deviceId)],
			["another device", () => idFrom("another-device")],
			["no device", () => "held-memory"],
		])("stays skipped when the memory's ID names %s as its creator", async (_creator, id) => {
			await holdThenFilter(id(), column, list);

			await expectSkipped(id(), deletion);
		});

		it("stays skipped when this device recorded another creator", async () => {
			await holdThenFilter("held-memory", column, list);
			store.db
				.prepare(`INSERT INTO memory_source_bindings(entity_id, source_device_id, evidence, created_at)
					VALUES ('held-memory', 'another-device', 'authenticated_namespace', ?)`)
				.run(GATE_CONFIRMED_AT);

			await expectSkipped("held-memory", deletion);
		});
	});

	it("does not change what a filtered device is sent", async () => {
		await holdThenFilter(idFrom(peer.deviceId), "projects_exclude_json", '["garden"]');
		// The peer's own memory was deleted here, and the pairing still excludes its Project.
		store.db.prepare("UPDATE memory_items SET active = 0, deleted_at = ?").run(GATE_CONFIRMED_AT);

		const { payload } = await request(`/v1/ops?${SCOPED}`);

		expect(payload.ops).toEqual([]);
	});
});
