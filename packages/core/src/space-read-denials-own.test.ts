import { expect, it } from "vitest";
import { hiddenMemoryReport } from "./hidden-memories.js";
import { refreshManagedScopeFixture } from "./managed-scope-test-fixtures.js";
import { scopeId, useLocalCaptureFixture } from "./memory-local-capture-test-fixtures.js";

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
});
