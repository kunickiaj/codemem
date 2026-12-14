import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import {
	readCurrentTeamRosterChoiceEvidence,
	type TeamRosterChoiceEvidence,
} from "./coordinator-team-roster-choice-evidence.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Read = Parameters<typeof readCurrentTeamRosterChoiceEvidence>[0];
type Target = Parameters<typeof readCurrentTeamRosterChoiceEvidence>[1];

interface Storage {
	read: Read;
	write(sql: string, ...values: (string | number | null)[]): Promise<void>;
}

interface SeedOptions {
	enrollment?: {
		publicKey?: string;
		keyId?: string | null;
		fingerprint?: string;
		identityId?: string | null;
		enabled?: number;
	};
	omitBinding?: boolean;
	archivedAt?: string;
	revocation?: "device_id" | "ed25519_key";
}

function fixtureKey(byte: number) {
	const header = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
	const wire = Buffer.concat([header, Buffer.alloc(32, byte)]);
	return `ssh-ed25519 ${wire.toString("base64")} synthetic`;
}

function seedGroups(storage: Storage, groupId: string, otherGroupId: string, options: SeedOptions) {
	return storage.write(
		"INSERT INTO groups (group_id, created_at, archived_at) VALUES (?, 'then', ?), (?, 'then', NULL)",
		groupId,
		options.archivedAt ?? null,
		otherGroupId,
	);
}

function seedRevocation(
	storage: Storage,
	kind: NonNullable<SeedOptions["revocation"]>,
	{ groupId, deviceId, keyFingerprint }: Target,
	{ publicKey, keyId }: TeamRosterChoiceEvidence,
) {
	return storage.write(
		`INSERT INTO coordinator_device_revocations
		 (subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
		 evidence_public_key, evidence_fingerprint, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'then')`,
		kind,
		kind === "device_id" ? deviceId : keyId,
		`${deviceId}-revocation`,
		groupId,
		deviceId,
		publicKey,
		keyFingerprint,
	);
}

async function world(storage: Storage, prefix: string, options: SeedOptions, keyByte: number) {
	const groupId = `${prefix}-group`;
	const otherGroupId = `${prefix}-other-group`;
	const deviceId = `${prefix}-device`;
	const coordinatorId = `${prefix}-coordinator`;
	const ownershipBindingId = `${prefix}-binding`;
	const identityId = `${prefix}-identity`;
	const publicKey = fixtureKey(keyByte);
	const keyId = await ed25519KeyIdForRevocation(publicKey);
	if (!keyId) throw new Error("invalid synthetic fixture key");
	const keyFingerprint = fingerprintPublicKey(publicKey);
	const enrollment = {
		publicKey,
		fingerprint: keyFingerprint,
		keyId,
		identityId,
		enabled: 1,
		...options.enrollment,
	};
	await seedGroups(storage, groupId, otherGroupId, options);
	await storage.write(
		`INSERT INTO enrolled_devices
		 (group_id, device_id, public_key, fingerprint, key_id, identity_id, enabled, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'then')`,
		groupId,
		deviceId,
		enrollment.publicKey,
		enrollment.fingerprint,
		enrollment.keyId,
		enrollment.identityId,
		enrollment.enabled,
	);
	if (!options.omitBinding) {
		await storage.write(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'synthetic-source', 'then')`,
			deviceId,
			keyId,
			identityId,
			coordinatorId,
			ownershipBindingId,
		);
	}
	const target = { groupId, deviceId, coordinatorId, ownershipBindingId, keyFingerprint };
	const evidence = { identityId, keyId, publicKey };
	if (options.revocation) await seedRevocation(storage, options.revocation, target, evidence);
	return { target, evidence, otherGroupId };
}

const stalePublicKey = fixtureKey(240);
const missingEvidence: readonly [string, SeedOptions][] = [
	["there is no ledger binding", { omitBinding: true }],
	["the enrollment is disabled", { enrollment: { enabled: 0 } }],
	["the group is archived", { archivedAt: "then" }],
	["the enrollment Identity is missing", { enrollment: { identityId: null } }],
	["the enrollment Identity differs from the ledger", { enrollment: { identityId: "other" } }],
	["the enrollment has no stored canonical key ID", { enrollment: { keyId: null } }],
	[
		"the stored canonical key ID differs from the ledger",
		{ enrollment: { keyId: "b".repeat(64) } },
	],
	["the stored text fingerprint is stale", { enrollment: { publicKey: stalePublicKey } }],
	[
		"the stored canonical key ID is stale",
		{
			enrollment: { publicKey: stalePublicKey, fingerprint: fingerprintPublicKey(stalePublicKey) },
		},
	],
	["the device is revoked", { revocation: "device_id" }],
	["the canonical key is revoked", { revocation: "ed25519_key" }],
];

export function registerTeamRosterChoiceEvidenceTests(
	withStorage: (test: (storage: Storage) => Promise<void>) => Promise<void>,
): void {
	let sequence = 0;
	const seed = (storage: Storage, options: SeedOptions = {}) => {
		const index = ++sequence;
		return world(storage, `choice-evidence-${index}`, options, index);
	};

	it("reads exact current enrollment and ledger evidence with distinct key ID and fingerprint", () =>
		withStorage(async (storage) => {
			const { target, evidence } = await seed(storage);
			expect(evidence.keyId).not.toBe(target.keyFingerprint);
			expect(await readCurrentTeamRosterChoiceEvidence(storage.read, target)).toEqual(evidence);
		}));

	it.each(["group", "coordinator", "binding", "fingerprint"] as const)(
		"returns no evidence for the wrong %s",
		(pin) =>
			withStorage(async (storage) => {
				const { target, evidence, otherGroupId } = await seed(storage);
				const mismatches = {
					group: { groupId: otherGroupId },
					coordinator: { coordinatorId: "other-coordinator" },
					binding: { ownershipBindingId: "old-binding" },
					fingerprint: { keyFingerprint: evidence.keyId },
				};
				expect(
					await readCurrentTeamRosterChoiceEvidence(storage.read, {
						...target,
						...mismatches[pin],
					}),
				).toBeNull();
			}),
	);

	it.each(missingEvidence)("returns no evidence when %s", (_name, options) =>
		withStorage(async (storage) => {
			const { target } = await seed(storage, options);
			const fingerprint = options.enrollment?.fingerprint ?? target.keyFingerprint;
			expect(
				await readCurrentTeamRosterChoiceEvidence(storage.read, {
					...target,
					keyFingerprint: fingerprint,
				}),
			).toBeNull();
		}),
	);
}
