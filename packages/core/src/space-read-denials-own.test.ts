import { expect, it } from "vitest";
import { hiddenMemoryReport } from "./hidden-memories.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import { scopeId, useLocalCaptureFixture } from "./memory-local-capture-test-fixtures.js";
import { recordRetrievalSurface } from "./retrieval-surface-ledger.js";
import { isSessionWithheld } from "./withheld-sessions.js";

const { fixture, rememberScoped, enroll } = useLocalCaptureFixture();

it("keeps a memory that was written here readable in a Space that is denied", async () => {
	enroll();
	const { store } = fixture;
	await refreshManagedScopeFixture(store.db, {
		keysDir: fixture.keysDir,
		deviceId: store.deviceId,
		scopeIds: [scopeId],
	});
	const own = rememberScoped("Written here");
	const { coordinator_id, group_id } = store.db
		.prepare("SELECT coordinator_id, group_id FROM replication_scopes WHERE scope_id = ?")
		.get(scopeId) as { coordinator_id: string; group_id: string };
	const evidence = store.db
		.prepare(`SELECT evidence_json FROM scope_membership_authorization_evidence
			WHERE scope_id = ? AND device_id = ?`)
		.pluck()
		.get(scopeId, store.deviceId) as string;
	expect(store.isScopeWritable(scopeId)).toBe(true);

	store.db
		.prepare(
			"INSERT INTO space_read_denials VALUES (?, ?, ?, ?, '', 'device_removed', '2026-04-02')",
		)
		.run(coordinator_id, group_id, store.deviceId, JSON.parse(evidence).items[0].key_id);

	expect(store.isScopeWritable(scopeId)).toBe(false);
	expect(store.get(own)?.title).toBe("Written here");
	expect(store.stillReadable([...store.sourceTokens([own]).values()]).size).toBe(1);
	expect(hiddenMemoryReport(store)).toEqual({ hidden: [], unclear: [] });

	const at = "2026-04-02T10:00:00.000Z";
	const used = recordRetrievalSurface(store.db, {
		attemptId: "0b0c3c0e-3f2b-4c61-9d52-0a5f3f8f8a10",
		surface: "prompt_pack",
		trigger: "automatic",
		startedAt: at,
		completedAt: at,
		retrievalStatus: "succeeded",
		deliveryStatus: "handed_off",
		selectedIds: [own],
		recorderVersion: "test",
		source: "opencode",
		streamId: "talk",
	});
	expect(used.ok).toBe(true);
	const talk = { source: "opencode", streamId: "talk" };
	expect(isSessionWithheld(store, talk)).toBe(false);
	// The proof of who wrote a memory ends with it, whether its row stays or not.
	store.forget(own);
	expect(isSessionWithheld(store, talk)).toBe(true);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(own);
	expect(isSessionWithheld(store, talk)).toBe(true);
});
