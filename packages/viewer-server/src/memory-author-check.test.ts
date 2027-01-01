import "../../core/src/exchange-off-test-fixtures.js";
import { LOCAL_SYNC_CAPABILITY, LOCAL_SYNC_FEATURES, setPeerProjectFilter } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_SOURCE_GENERATION_PARAM } from "../../core/src/legacy-source-generation-wire.js";
import { writeReleasedSourceState } from "../../core/src/legacy-source-released-state-fixtures.js";
import {
	change,
	evidenceFor,
	hold,
	idFrom,
	refusals,
	TOM,
	text,
} from "../../core/src/memory-author-check-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import type { ReplicationOp } from "../../core/src/types.js";
import { createSyncApp } from "./sync-app.js";
import { channelStore, SCOPE, signedRequest } from "./sync-channel-dispatch-test-fixtures.js";

/* A device pushes a change for a memory that a third device created. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("../../core/src/memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));
// The pushes here use the plaintext protocol, so they run with direct Noise off.
vi.mock("../../core/src/sync-transport-policy.js", async (original) => ({
	...(await original<typeof import("../../core/src/sync-transport-policy.js")>()),
	DIRECT_NOISE_ACTIVE: false,
}));

const TOMS = idFrom(TOM);
/** A Space that the pushing device isn't in. */
const HIDDEN = "hidden-space";
/** A second Space that both devices are in, once `addSecondSpace` ran. */
const SECOND = "second-scope";

type Fixture = Awaited<ReturnType<typeof channelStore>>;

async function addSecondSpace(f: Fixture): Promise<void> {
	f.store.db.exec(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
			coordinator_id, group_id, membership_epoch, status, created_at, updated_at)
		SELECT '${SECOND}', label, kind, authority_type, coordinator_id, group_id, membership_epoch,
			status, created_at, updated_at FROM replication_scopes WHERE scope_id = '${SCOPE}';
		INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
		SELECT '${SECOND}', device_id, role, status, membership_epoch, updated_at
			FROM scope_memberships WHERE scope_id = '${SCOPE}'`);
	await refreshTestScopeRows(f.store.db, {
		[f.localDeviceId]: f.localPublicKey,
		[f.peerDeviceId]: f.peerPublicKey,
	});
}

/** SCOPE has a history with no move, as a device needs before it reads it as a selected source. */
function recordUnmovedSpace(f: Fixture): void {
	writeReleasedSourceState(
		f.store.db,
		{ name: "a history with no move", generation: 0 },
		{
			sourceScopeId: SCOPE,
			groupId: "group-1",
			coordinatorId: "coordinator-1",
			localDeviceId: f.localDeviceId,
			peerDeviceId: f.peerDeviceId,
		},
	);
}

async function post(f: Fixture, app: ReturnType<typeof createSyncApp>, body: string) {
	const bodyBytes = Buffer.from(body);
	const { url, headers } = signedRequest(f, { method: "POST", target: "/v1/ops", bodyBytes });
	const response = await app.request(url, { method: "POST", headers, body });
	return { status: response.status, reply: await response.json() };
}

/** Pairs the device again with the first write of the next request, after it was signed for. */
function pairAgainDuringNextPush({ store, peerDeviceId }: Fixture): void {
	const peer = store.db
		.prepare("SELECT public_key, pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?")
		.get(peerDeviceId) as Record<string, string>;
	store.db.exec(`CREATE TEMP TRIGGER pair_again AFTER INSERT ON sync_nonces BEGIN
		DELETE FROM sync_peers;
		INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at)
		VALUES ('${peerDeviceId}', '${peer.public_key}', '${peer.pinned_fingerprint}', '2026-12-26');
	END`);
}

beforeEach(() => {
	check.on = true;
});

describe("a push", () => {
	let f: Fixture;
	let hasHistory: boolean;

	beforeEach(async () => {
		f = await channelStore();
		hasHistory = false;
	});

	afterEach(() => {
		f.cleanup();
		vi.unstubAllEnvs();
	});

	const upsert = (
		id: string,
		{ project, ...changes }: Partial<ReplicationOp & { project: string }> = {},
	) =>
		change(f.peerDeviceId, id, {
			payload: text(f.peerDeviceId, { scope_id: SCOPE, project: project ?? "shown" }),
			scope_id: SCOPE,
			...changes,
		});
	const own = () => idFrom(f.peerDeviceId, 9);
	const copies = () =>
		f.store.db.prepare("SELECT import_key, title FROM memory_items ORDER BY id").all();
	const HELD = { import_key: TOMS, title: "Held title" };

	/** `selected` pushes to SCOPE as a selected source, `beside` to no Space while SCOPE is one. */
	async function push(ops: ReplicationOp[], kind: "regular" | "selected" | "beside" = "regular") {
		if (kind !== "regular" && !hasHistory) {
			hasHistory = true;
			recordUnmovedSpace(f);
		}
		const app = createSyncApp({
			storeFactory: f.storeFactory,
			legacySourcePostScopeIds: kind === "regular" ? undefined : new Set([SCOPE]),
		});
		const body = JSON.stringify({
			ops,
			sync_capability: LOCAL_SYNC_CAPABILITY,
			sync_features: LOCAL_SYNC_FEATURES,
			...(kind === "selected" ? { scope_id: SCOPE, [LEGACY_SOURCE_GENERATION_PARAM]: 0 } : {}),
		});
		return post(f, app, body);
	}

	it.each(["regular", "selected"] as const)(
		"goes on past a refused change whose copy is where the sender may not write (%s)",
		async (kind) => {
			hold(f.store.db, TOMS, { scope_id: HIDDEN });
			const refused = upsert(TOMS);
			const ops = () => [refused, upsert(own())];
			check.on = false;
			expect((await push(ops(), kind)).status).not.toBe(200);
			expect(copies()).toEqual([HELD]);

			check.on = true;
			const { status, reply } = await push(ops(), kind);
			expect(status).toBe(200);
			expect(reply).toMatchObject({ applied: 1, rejected: 0, errors: [] });
			expect(reply).not.toHaveProperty("refused");
			expect(copies()).toEqual([HELD, { import_key: own(), title: "New title" }]);
			expect(evidenceFor(f.store.db, own())).toMatchObject({
				kind: "creator",
				voucherDeviceId: f.peerDeviceId,
			});
			expect(refusals(f.store.db)).toMatchObject([{ id: TOMS, reason: "not_from_creator" }]);
		},
	);

	it.each(["shown", "held-back"])(
		"isn't paused by a refused change in a selected source (Project %s)",
		async (project) => {
			setPeerProjectFilter(f.store.db, f.peerDeviceId, { include: [], exclude: ["held-back"] });
			const refused = upsert(TOMS, { project });
			check.on = false;
			expect((await push([refused], "beside")).status).toBe(503);
			check.on = true;
			expect((await push([refused], "beside")).status).toBe(200);
			// This device holds that Project back anyway, so the check is not why it's missing.
			expect(refusals(f.store.db)).toHaveLength(project === "shown" ? 1 : 0);
		},
	);

	it("is still paused by a change with evidence that the Project filter dropped", async () => {
		setPeerProjectFilter(f.store.db, f.peerDeviceId, { include: [], exclude: ["held-back"] });
		const dropped = upsert(own(), { project: "held-back" });
		expect((await push([upsert(TOMS), dropped], "beside")).status).toBe(503);
	});

	it("isn't told of a Space that only a refused change named", async () => {
		hold(f.store.db, own(), { origin_device_id: f.peerDeviceId, scope_id: SCOPE });
		await addSecondSpace(f);
		const payload = text(f.peerDeviceId, { scope_id: SECOND });
		const elsewhere = change(f.peerDeviceId, own(), { payload, scope_id: SECOND });
		const paused = await push([upsert(TOMS), elsewhere], "beside");
		expect(paused.status).toBe(503);
		expect(paused.reply).not.toHaveProperty("scope_id");
	});

	it.each([
		["the Project filter dropped every change", () => [upsert(own(), { project: "held-back" })]],
		["it holds no change", () => []],
	])("isn't acknowledged after the pairing changed when %s", async (_, ops) => {
		setPeerProjectFilter(f.store.db, f.peerDeviceId, { include: [], exclude: ["held-back"] });
		// The new pairing has no filter yet, and the push was already filtered under the old one.
		pairAgainDuringNextPush(f);
		const { reply } = await push(ops());
		expect(reply.errors).not.toEqual([]);
		expect(refusals(f.store.db)).toEqual([]);
	});

	it.each(["regular", "selected"] as const)(
		"applies nothing when the pairing changed after the request was accepted (%s)",
		async (kind) => {
			const { db } = f.store;
			await push([upsert(own())], kind);
			expect(copies()).toHaveLength(1);
			db.prepare("DELETE FROM memory_items").run();
			db.prepare("DELETE FROM replication_ops").run();
			pairAgainDuringNextPush(f);
			const { reply } = await push([upsert(own())], kind);
			expect(reply).toMatchObject({ applied: 0, rejected: 1 });
			expect(copies()).toEqual([]);
			expect(refusals(db)).toEqual([]);
		},
	);
});
