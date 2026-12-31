import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	authorTriggerWarning,
	connect,
	fingerprintPublicKey,
	initTestSchema,
	MemoryStore,
	recordRetrievalSurface,
	updatePeerAddresses,
} from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { directEnqueuePiHook } from "./pi-hook-ingest.js";
import { syncCommand } from "./sync.js";

const STAMP = "2026-11-01T10:00:00.000Z";

type Db = MemoryStore["db"];

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-doctor-all-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PLUGIN_LOG", "0");
	for (const name of ["CODEMEM_SYNC_COORDINATOR_URL", "CODEMEM_SYNC_COORDINATOR_GROUP"])
		vi.stubEnv(name, undefined);
	writeFileSync(join(dir, "config.json"), "{}");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

function removeTrigger(db: Db) {
	db.exec("DROP TRIGGER own_device_grants_end_unpaired");
}

function leavePairingWaiting(db: Db) {
	updatePeerAddresses(db, "waiting-peer", ["127.0.0.1:1"], {
		pinnedFingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
		publicKey: CANONICAL_PUBLIC_KEY,
		replaceTrust: true,
	});
}

function recordUnappliedChange(db: Db, spaceId: string, memoryId: number) {
	db.prepare(`INSERT INTO sync_peers(peer_device_id, name, pairing_instance_id, created_at)
		VALUES ('peer', 'Work laptop', 'pairing', ?)`).run(STAMP);
	db.prepare(`INSERT INTO unapplied_changes (peer_device_id, pairing_instance, stream,
		change_token, kind, reason, path, copy_ids, first_seen_at, last_seen_at)
		VALUES ('peer', 'pairing', ?, 'change', 'deletion', 'two_copies', 'pull', ?, ?, ?)`).run(
		spaceId,
		JSON.stringify([memoryId]),
		STAMP,
		STAMP,
	);
}

/** A session that was given a memory from a Space whose access then ended. */
function withholdSession() {
	const at = new Date().toISOString();
	recordRetrievalSurface(fixture.store.db, {
		attemptId: "0b0c3c0e-3f2b-4c61-9d52-0a5f3f8f8a11",
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [fixture.spaces.unauthorizedId],
		recorderVersion: "test",
		source: "pi",
		streamId: "talk",
	});
	const event = {
		piEvent: "message_end",
		role: "user",
		entryId: "first",
		sessionId: "talk",
		text: "How is the garden watered in summer?",
	};
	expect(directEnqueuePiHook(event, fixture.dbPath).inserted).toBe(1);
	fixture.deny();
}

/** How many lines of `sync doctor` say each thing. */
async function doctor(dbPath: string) {
	const lines: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(String(line)));
	const args = ["--db-path", dbPath, "--config", join(dir, "config.json")];
	await syncCommand.parseAsync(["doctor", ...args], { from: "user" });
	log.mockRestore();
	const count = (text: string) => lines.filter((line) => line.includes(text)).length;
	// The warning as core words it, so a rewording there can't leave this count behind.
	const lostTrigger = authorTriggerWarning(["own_device_grants_end_unpaired"], dbPath);
	return {
		trigger: count(lostTrigger),
		pairing: count("Waiting for you to accept: waiting-peer."),
		unapplied: count("1 deletion from Work laptop was not applied"),
		hidden: count("Hidden memories: 1 in Space fixture-oss-hidden"),
		withheld: count("Not extracted: 1 session waits for access to Space fixture-oss-hidden"),
	};
}

const NOTHING = { trigger: 0, pairing: 0, unapplied: 0, hidden: 0, withheld: 0 };

// Only a coordinator's refusal withholds a session, and a store that used a coordinator has no
// pairing to accept. So no store can have all five.
it("sync doctor prints each report once on a store that used a coordinator", async () => {
	const { store, spaces, dbPath } = fixture;
	expect(await doctor(dbPath)).toEqual(NOTHING);
	removeTrigger(store.db);
	leavePairingWaiting(store.db);
	recordUnappliedChange(store.db, spaces.authorizedScopeId, spaces.authorizedId);
	withholdSession();
	expect(await doctor(dbPath)).toEqual({
		trigger: 1,
		pairing: 0,
		unapplied: 1,
		hidden: 1,
		withheld: 1,
	});
});

it("sync doctor prints each report once on a store without a coordinator", async () => {
	const dbPath = join(dir, "standalone.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	const store = new MemoryStore(dbPath);
	const session = store.startSession({ cwd: dir, user: "fixture", toolVersion: "test" });
	const memoryId = store.remember(session, "discovery", "Release checklist", "body");
	store.close();
	expect(await doctor(dbPath)).toEqual(NOTHING);
	removeTrigger(db);
	leavePairingWaiting(db);
	recordUnappliedChange(db, "local-default", memoryId);
	expect(await doctor(dbPath)).toEqual({ ...NOTHING, trigger: 1, pairing: 1, unapplied: 1 });
	db.close();
});
