/**
 * What another device accepts after an admin follows the refusal of an approval: cancel the
 * invitation, then add the person from the Team roster and give back the Space their device lost.
 * The roster save, the membership refresh and the receiving checks are the real client code.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { withSqliteCoordinator } from "./coordinator-person-invitation-sqlite-test-harness.js";
import {
	attempt,
	cancel,
	lostEarlier,
	NOT_RESTORED,
	prepare,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import { connect, type Database } from "./db.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import {
	getCachedScopeAuthorization,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";
import { verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import {
	applyReplicationOps,
	loadReplicationOpsSince,
	recordReplicationOp,
} from "./sync-replication.js";
import { reviewTeamDeviceChoices, saveTeamDeviceChoices } from "./team-device-choices.js";
import { initTestSchema, insertTestSession } from "./test-utils.js";

const REMOTE_URL = "https://coordinator.invalid";
const SPACE = "space-active";
const CLAIMANT = "device-claimant";

let directory = "";
const open: Database[] = [];

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "approval-recovery-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});
afterEach(() => {
	for (const db of open.splice(0)) db.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function database(name: string) {
	const db = connect(join(directory, `${name}.sqlite`));
	open.push(db);
	initTestSchema(db);
	return db;
}

/** Another person's device, with real keys. It signs for the admin and receives from the Space. */
async function otherDevice(setup: Setup) {
	const db = database("peer");
	const keysDir = join(directory, "keys");
	const dbPath = join(directory, "peer.sqlite");
	const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir });
	const publicKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	const store = setup.storeFactory();
	await store.enrollDevice("adopted", { deviceId, publicKey, fingerprint });
	await store.close();
	await setup.query(
		`UPDATE enrolled_devices SET identity_id = 'identity-other' WHERE device_id = '${deviceId}'`,
	);
	await setup.query(`INSERT INTO coordinator_device_ownership_bindings
	 SELECT device_id, key_id, identity_id, 'coordinator', 'binding-peer', 'owner_enrollment',
	 'source', '2026-01-01T00:00:00.000Z' FROM enrolled_devices WHERE device_id = '${deviceId}'`);
	await setup.query(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 VALUES ('${SPACE}', '${deviceId}', 'active', 1, 'coordinator', 'adopted', 'then')`);
	return { db, deviceId, keysDir, dbPath };
}

/** Makes `fetch` reach a coordinator that checks device signatures. */
function answerFetch(setup: Setup, adminSecret: string) {
	const app = createCoordinatorApp({
		storeFactory: setup.storeFactory,
		spaceCoordinatorId: "coordinator",
		runtime: { adminSecret: () => adminSecret, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => app.request(url, init));
}

/** The receiving device's pairing with the claimant's device, which pins that device's key. */
function paired(db: Database, publicKey: string) {
	const fingerprint = fingerprintPublicKey(publicKey);
	db.prepare(
		`INSERT INTO sync_peers (peer_device_id, pinned_fingerprint, public_key, created_at)
		 VALUES (?, ?, ?, 'then')`,
	).run(CLAIMANT, fingerprint, publicKey);
	return {
		activityPeerDeviceId: CLAIMANT,
		admittedFingerprint: fingerprint,
		admittedPairing: readPairingInstanceId(db, CLAIMANT),
	};
}

/** One memory in the Space, as the claimant's device would send it. */
function sentByClaimant() {
	const db = database("claimant");
	const session = insertTestSession(db);
	const { lastInsertRowid } = db
		.prepare(
			`INSERT INTO memory_items (session_id, kind, title, body_text, confidence, tags_text, active,
			  created_at, updated_at, metadata_json, visibility, origin_device_id, rev, import_key,
			  scope_id)
			 VALUES (?, 'discovery', 'from the claimant', 'body', 0.5, '', 1, ?, ?, ?, 'shared', ?, 1,
			  'recovery-memory', ?)`,
		)
		.run(
			session,
			"2026-01-02T00:00:00.000Z",
			"2026-01-02T00:00:00.000Z",
			JSON.stringify({ clock_device_id: CLAIMANT }),
			CLAIMANT,
			SPACE,
		);
	recordReplicationOp(db, {
		memoryId: Number(lastInsertRowid),
		opType: "upsert",
		deviceId: CLAIMANT,
	});
	const [[op]] = loadReplicationOpsSince(db, null, 10, CLAIMANT);
	if (!op) throw new Error("The claimant's device recorded nothing");
	return op;
}

it("has another device accept the claimant's device again after cancel and Add person", () =>
	withSqliteCoordinator(async (setup) => {
		const context = await prepare(setup, lostEarlier(CLAIMANT));
		const peer = await otherDevice(setup);
		answerFetch(setup, context.t.secret);
		const op = sentByClaimant();
		const pairing = paired(peer.db, context.claimant.publicKey);
		/** What the receiving device decides after it refreshes its memberships. */
		const receive = async () => {
			const refreshed = await refreshScopeMembershipCache(peer.db, {
				groupIds: ["adopted"],
				remoteUrl: REMOTE_URL,
				keysDir: peer.keysDir,
				dbPath: peer.dbPath,
			});
			expect(refreshed.status).toBe("refreshed");
			const access = getCachedScopeAuthorization(peer.db, { deviceId: CLAIMANT, scopeId: SPACE });
			const { applied, rejections } = applyReplicationOps(peer.db, [op], peer.deviceId, undefined, {
				...pairing,
				inboundScopeValidation: { peerDeviceId: CLAIMANT, enabled: true },
			});
			const refused = rejections.map(({ reason }) => reason);
			return { authorized: access.authorized, applied, refused };
		};

		expect((await attempt(context)).preview).toEqual(NOT_RESTORED);
		expect(await receive()).toEqual({
			authorized: false,
			applied: 0,
			refused: ["sender_not_member"],
		});

		expect(((await cancel(setup, context)) as Response).status).toBe(200);
		// What `codemem coordinator team add-person` and Add people in the Viewer run.
		const client = {
			target: {
				remoteUrl: REMOTE_URL,
				adminSecret: context.t.secret,
				device: { deviceId: peer.deviceId, keysDir: peer.keysDir, dbPath: peer.dbPath },
			},
			db: peer.db,
		};
		const team = { groupId: "adopted", teamId: "team-adopted" };
		const options = { addIdentityId: "identity-normal", addsBack: true };
		const review = await reviewTeamDeviceChoices(client, team, [], options);
		expect(review.roster?.edit.returningDevices).toEqual([{ scopeId: SPACE, deviceId: CLAIMANT }]);
		expect(await saveTeamDeviceChoices(client, review, { adminDevicesUpgraded: true })).toEqual({
			state: "saved",
		});

		expect(await receive()).toEqual({ authorized: true, applied: 1, refused: [] });
	}));
