import { expect } from "vitest";
import {
	currentScopeInput,
	type ManagedCurrentScopeFixture,
} from "./coordinator-managed-current-scope-test-fixture.js";
import {
	committedManagedTransferAuthority,
	managedTransferWindowRecord,
} from "./coordinator-managed-transfer-window.js";
import type { ManagedTransferPermissionRequest } from "./managed-transfer-permission-contract.js";

export async function windowRequest(
	fixture: ManagedCurrentScopeFixture,
): Promise<ManagedTransferPermissionRequest> {
	const pair = await fixture.read(currentScopeInput);
	if (pair.kind !== "current") throw new Error("Expected a current fixture pair");
	return {
		...pair.scope,
		sender: pair.sender,
		receiver: pair.receiver,
		authorityRevision: pair.authorityRevision,
		membershipEpoch: pair.membershipEpoch,
		version: 1,
		requester: "sender",
		path: "direct",
		requestHash: "a".repeat(64),
		window: { kind: "operations", afterCursor: null, throughCursor: "fixture-end" },
	};
}

export async function checkCommittedWindow(
	fixture: ManagedCurrentScopeFixture,
	store: Parameters<ReturnType<typeof committedManagedTransferAuthority>>[0],
	readBatch: Parameters<typeof committedManagedTransferAuthority>[0],
	options: Parameters<typeof committedManagedTransferAuthority>[1] = {},
) {
	const request = await windowRequest(fixture);
	const read = committedManagedTransferAuthority(readBatch, options);
	expect(await read(store, request)).toBeNull();
	const { digest, json } = managedTransferWindowRecord(request);
	await fixture.run(
		"INSERT INTO coordinator_managed_transfer_windows VALUES (?,?,?,?,?,'allow')",
		request.scopeId,
		request.coordinatorId,
		request.groupId,
		digest,
		json,
	);
	expect(await read(store, request)).toMatchObject({
		context: request,
		decision: "allow",
		senderEnrollment: {
			device_id: request.sender.deviceId,
			fingerprint: request.sender.fingerprint,
		},
		receiverEnrollment: {
			device_id: request.receiver.deviceId,
			fingerprint: request.receiver.fingerprint,
		},
	});
	expect(await read(store, { ...request, requester: "receiver" })).toMatchObject({
		decision: "allow",
	});
	expect(await read(store, { ...request, requestHash: "b".repeat(64) })).toBeNull();
	await fixture.run("UPDATE coordinator_managed_transfer_windows SET decision='deny'");
	expect(await read(store, request)).toMatchObject({ decision: "deny" });
	await fixture.run("UPDATE coordinator_managed_transfer_windows SET context_json='{}'");
	expect(await read(store, request)).toBeNull();
	await fixture.run("UPDATE coordinator_managed_transfer_windows SET context_json=?", json);
	const setRevision = (revision: number) =>
		fixture.run(
			"UPDATE coordinator_managed_scopes SET revision=? WHERE scope_id=?",
			revision,
			request.scopeId,
		);
	await setRevision(8);
	expect(await read(store, request)).toBeNull();
	await setRevision(7);
	return { read: () => read(store, request) };
}
