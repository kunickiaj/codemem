import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { RAW_PUBLIC_KEY_HEX } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type {
	ManagedCurrentScopeInput,
	ManagedCurrentScopeResult,
} from "./coordinator-managed-current-scope.js";

const NOW = "2026-12-14T00:00:00.000Z";
const COORDINATOR = "https://coordinator.example.test";
const DIGEST = "d".repeat(64);
const ORIGINAL_KEY = "e".repeat(64);
const OTHER_KEY = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c";

function device(deviceId: string, rawHex: string) {
	const wire = Buffer.from(`0000000b7373682d6564323535313900000020${rawHex}`, "hex");
	const publicKey = `ssh-ed25519 ${wire.toString("base64")}`;
	const pin = {
		deviceId,
		identityId: `owner-${deviceId}`,
		bindingId: `binding-${deviceId}`,
		keyId: createHash("sha256").update(wire).digest("hex"),
		fingerprint: createHash("sha256").update(publicKey).digest("hex"),
	};
	return { pin, publicKey };
}

export interface ManagedCurrentScopeFixture {
	run(sql: string, ...values: AuthLinkStatement["values"]): Promise<void>;
	read(input: ManagedCurrentScopeInput): Promise<ManagedCurrentScopeResult>;
}

export async function seedCurrentScope(f: ManagedCurrentScopeFixture) {
	const sender = device("sender", RAW_PUBLIC_KEY_HEX);
	const receiver = device("receiver", OTHER_KEY);
	await f.run(
		"INSERT INTO groups (group_id, created_at) VALUES ('g', ?), ('other-g', ?)",
		NOW,
		NOW,
	);
	await f.run(
		`INSERT INTO coordinator_scopes
		(scope_id, label, coordinator_id, group_id, kind, membership_epoch, created_at, updated_at)
		VALUES ('space', 'Space', ?, 'g', 'team', 4, ?, ?),
		('other-space', 'Other Space', ?, 'g', 'team', 4, ?, ?)`,
		COORDINATOR,
		NOW,
		NOW,
		COORDINATOR,
		NOW,
		NOW,
	);
	await f.run(
		`INSERT INTO coordinator_managed_scopes VALUES
		('space', ?, 'g', 7), ('other-space', ?, 'g', 7)`,
		COORDINATOR,
		COORDINATOR,
	);
	await seedPeer(f, sender);
	await seedPeer(f, receiver);
	await f.run(
		`INSERT INTO coordinator_team_group_bindings VALUES
		('team', 'g', ?, 'admin'), ('other-team', 'other-g', ?, 'admin')`,
		NOW,
		NOW,
	);
	return { sender, receiver };
}

async function seedPeer(f: ManagedCurrentScopeFixture, peer: ReturnType<typeof device>) {
	const { deviceId, identityId, keyId, fingerprint, bindingId } = peer.pin;
	await f.run(
		`INSERT INTO enrolled_devices
		(group_id, device_id, public_key, fingerprint, identity_id, created_at, key_id)
		VALUES ('g', ?, ?, ?, ?, ?, ?)`,
		deviceId,
		peer.publicKey,
		fingerprint,
		identityId,
		NOW,
		keyId,
	);
	await f.run(
		`INSERT INTO coordinator_device_ownership_bindings
		(device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
		VALUES (?, ?, ?, ?, ?, 'owner_enrollment', ?, ?)`,
		deviceId,
		keyId,
		identityId,
		COORDINATOR,
		bindingId,
		`source-${deviceId}`,
		NOW,
	);
	await f.run(
		`INSERT INTO coordinator_scope_memberships
		(scope_id, device_id, coordinator_id, group_id, membership_epoch, updated_at)
		VALUES ('space', ?, ?, 'g', 4, ?), ('other-space', ?, ?, 'g', 4, ?)`,
		deviceId,
		COORDINATOR,
		NOW,
		deviceId,
		COORDINATOR,
		NOW,
	);
}

export const currentScopeInput = {
	coordinatorId: COORDINATOR,
	groupId: "g",
	scopeId: "space",
	senderDeviceId: "sender",
	receiverDeviceId: "receiver",
};

export function addHistory(f: ManagedCurrentScopeFixture, deviceId: string, teamId = "team") {
	return f.run(
		`INSERT INTO coordinator_team_recovery_denials VALUES (?, 'g', ?, ?, ?, ?)`,
		COORDINATOR,
		teamId,
		deviceId,
		DIGEST,
		ORIGINAL_KEY,
	);
}

export function addVeto(
	f: ManagedCurrentScopeFixture,
	options: { scopeId?: string; deviceId: string; teamId?: string; revision?: number },
) {
	const { scopeId = "space", deviceId, teamId = "team", revision = 2 } = options;
	return f.run(
		`INSERT INTO coordinator_preserved_scope_vetoes VALUES (?, ?, 'g', ?, ?, ?, ?)`,
		scopeId,
		COORDINATOR,
		deviceId,
		teamId,
		DIGEST,
		revision,
	);
}

export async function revokePeer(
	f: ManagedCurrentScopeFixture,
	subjectKind: "device_id" | "ed25519_key",
) {
	const peer = device("receiver", OTHER_KEY);
	await f.run(
		`INSERT INTO coordinator_device_revocations
		(subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
		 evidence_public_key, evidence_fingerprint, created_at) VALUES (?, ?, 'revocation', 'other-g', ?, ?, ?, ?)`,
		subjectKind,
		subjectKind === "device_id" ? peer.pin.deviceId : peer.pin.keyId,
		peer.pin.deviceId,
		peer.publicKey,
		peer.pin.fingerprint,
		NOW,
	);
}

export async function removePeer(f: ManagedCurrentScopeFixture, groupId: string) {
	const peer = device("receiver", OTHER_KEY);
	await f.run(
		`INSERT INTO coordinator_device_removals
		(removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
		VALUES ('removal', ?, ?, ?, ?, ?, ?)`,
		groupId,
		peer.pin.deviceId,
		peer.publicKey,
		peer.pin.fingerprint,
		peer.pin.keyId,
		NOW,
	);
}

export const UNEXPECTED_TRIGGER = `CREATE TRIGGER managed_unexpected AFTER UPDATE
 ON coordinator_managed_scopes BEGIN SELECT 1; END`;
