import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { previewCoordinatorAccess } from "./coordinator-access-preview.js";
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Input = Parameters<typeof previewCoordinatorAccess>[1];
type Backend = Parameters<typeof previewCoordinatorAccess>[0];

export interface AccessPreviewFixture extends Backend {
	prefix: string;
	query(sql: string, ...values: (string | number | null)[]): Promise<unknown[]>;
}

type Fixture = AccessPreviewFixture;

const snapshotTables = [
	"groups",
	"enrolled_devices",
	"coordinator_device_ownership_bindings",
	"coordinator_device_revocations",
	"coordinator_scopes",
	"coordinator_scope_memberships",
	"coordinator_scope_membership_audit_log",
	"request_nonces",
];

export async function snapshot(db: Fixture, extraTables: readonly string[] = []) {
	const schema = await db.query("SELECT * FROM sqlite_schema ORDER BY type, name");
	const records = await Promise.all(
		[...snapshotTables, ...extraTables].map((table) =>
			db.query(`SELECT * FROM ${table} ORDER BY rowid`),
		),
	);
	return { schema, records };
}

function publicKeyFixture(index: number) {
	const header = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
	const bytes = Buffer.alloc(32);
	bytes.writeUInt32BE(index);
	return `ssh-ed25519 ${Buffer.concat([header, bytes]).toString("base64")} synthetic`;
}

export async function seedScope(db: Fixture) {
	const input = {
		scopeId: `${db.prefix}-space`,
		groupId: `${db.prefix}-group`,
		coordinatorId: `${db.prefix}-coordinator`,
	};
	const otherGroup = `${db.prefix}-other-group`;
	await db.query(
		"INSERT INTO groups (group_id, created_at) VALUES (?, 'then'), (?, 'then')",
		input.groupId,
		otherGroup,
	);
	await db.query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
		 membership_epoch, created_at, updated_at) VALUES (?, 'Space', 'team', ?, ?, 2, 'then', 'then')`,
		input.scopeId,
		input.groupId,
		input.coordinatorId,
	);
	return { ...input, otherGroup };
}

type Scope = Awaited<ReturnType<typeof seedScope>>;

export async function seedDevice(
	db: Fixture,
	scope: Scope,
	suffix: string,
	keyByte: number,
	options: {
		membership?: boolean;
		otherGroup?: boolean;
		omitBinding?: boolean;
		identityId?: string;
		coordinatorId?: string;
		keyIdOverride?: string;
	} = {},
) {
	const groupId = options.otherGroup ? scope.otherGroup : scope.groupId;
	const deviceId = `${db.prefix}-${suffix}`;
	const ownershipBindingId = `${deviceId}-binding`;
	const identityId = options.identityId ?? `${deviceId}-identity`;
	const publicKey = publicKeyFixture(keyByte);
	const keyFingerprint = fingerprintPublicKey(publicKey);
	const keyId = options.keyIdOverride ?? (await ed25519KeyIdForRevocation(publicKey));
	if (!keyId) throw new Error("invalid synthetic fixture key");
	await db.query(
		`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint, key_id,
		 identity_id, created_at) VALUES (?, ?, ?, ?, ?, ?, 'then')`,
		groupId,
		deviceId,
		publicKey,
		keyFingerprint,
		keyId,
		identityId,
	);
	if (!options.omitBinding) {
		await db.query(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'synthetic-source', 'then')`,
			deviceId,
			keyId,
			identityId,
			options.coordinatorId ?? scope.coordinatorId,
			ownershipBindingId,
		);
	}
	if (options.membership) {
		await db.query(
			`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, membership_epoch, updated_at) VALUES (?, ?, 2, 'then')`,
			scope.scopeId,
			deviceId,
		);
	}
	const entry = { kind: "device" as const, deviceId, ownershipBindingId, keyFingerprint };
	return { entry, publicKey, keyId, groupId, deviceId, identityId };
}

type Device = Awaited<ReturnType<typeof seedDevice>>;

export function revoke(db: Fixture, device: Device, kind: "device_id" | "ed25519_key") {
	return db.query(
		`INSERT INTO coordinator_device_revocations
		 (subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
		 evidence_public_key, evidence_fingerprint, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'then')`,
		kind,
		kind === "device_id" ? device.deviceId : device.keyId,
		`${device.deviceId}-revocation`,
		device.groupId,
		device.deviceId,
		device.publicKey,
		device.entry.keyFingerprint,
	);
}

async function previewWithoutChanges(db: Fixture, input: Input) {
	const before = await snapshot(db);
	const batches: Parameters<Backend["batch"]>[0][] = [];
	const result = await previewCoordinatorAccess(
		{
			batch(statements) {
				batches.push(statements);
				return db.batch(statements);
			},
		},
		input,
	);
	expect(batches.length).toBeLessThanOrEqual(1);
	for (const { sql, read } of batches.flat()) {
		expect(sql.trimStart()).toMatch(/^SELECT\b/u);
		expect(read).toBe(true);
	}
	expect(await snapshot(db)).toEqual(before);
	return result;
}

const NO_PREVIEW = { kind: "unavailable", memoryCounts: null };

export function registerAccessPreviewTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	let sequence = 0;
	const run = (use: (db: Fixture, scope: Scope, key: () => number) => Promise<void>) =>
		withFixture(async (db) => use(db, await seedScope(db), () => ++sequence));
	registerSuccessfulPreviews(run);
	registerIncompleteProposals(run);
	registerRevokedProposalTests(run);
	registerScopeEvidenceTests(run);
	registerMembershipEvidenceTests(run);
}

type Run = (use: (db: Fixture, scope: Scope, key: () => number) => Promise<void>) => Promise<void>;

function registerSuccessfulPreviews(run: Run) {
	it("reports a no-op for a conversion to the same pinned devices", () =>
		run(async (db, scope, key) => {
			const z = await seedDevice(db, scope, "z", key(), { membership: true });
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			expect(
				await previewWithoutChanges(db, {
					...scope,
					desiredAudience: [z.entry, a.entry],
					expectedMembership: { scopeEpoch: 2, deviceIds: [z.deviceId, a.deviceId] },
				}),
			).toEqual({
				kind: "preview",
				gainingDeviceIds: [],
				losingDeviceIds: [],
				deviceCounts: { current: 2, proposed: 2, gaining: 0, losing: 0 },
				memoryCounts: null,
			});
		}));

	it("sorts nonempty gains and losses and counts devices only", () =>
		run(async (db, scope, key) => {
			const z = await seedDevice(db, scope, "z", key(), { membership: true });
			const b = await seedDevice(db, scope, "b", key(), { membership: true });
			const k = await seedDevice(db, scope, "k", key(), { membership: true });
			const x = await seedDevice(db, scope, "x", key());
			const a = await seedDevice(db, scope, "a", key());
			expect(
				await previewWithoutChanges(db, {
					...scope,
					desiredAudience: [x.entry, k.entry, a.entry],
				}),
			).toEqual({
				kind: "preview",
				gainingDeviceIds: [a.deviceId, x.deviceId],
				losingDeviceIds: [b.deviceId, z.deviceId],
				deviceCounts: { current: 3, proposed: 3, gaining: 2, losing: 2 },
				memoryCounts: null,
			});
		}));

	it("reports a loss for an explicitly empty audience and a complete live baseline", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true, omitBinding: true });
			expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [] })).toEqual({
				kind: "preview",
				gainingDeviceIds: [],
				losingDeviceIds: [a.deviceId],
				deviceCounts: { current: 1, proposed: 0, gaining: 0, losing: 1 },
				memoryCounts: null,
			});
		}));
}

function registerIncompleteProposals(run: Run) {
	it.each(["missing", "unsupported", "conflicting pins"] as const)(
		"does not interpret a %s proposal as an empty audience",
		(kind) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key(), { membership: true });
				const inputs = {
					missing: undefined,
					unsupported: [{ ...a.entry, kind: "team" }],
					"conflicting pins": [a.entry, { ...a.entry, ownershipBindingId: "other" }],
				};
				const input = { ...scope, desiredAudience: inputs[kind] } as Input;
				expect(await previewWithoutChanges(db, input)).toEqual(NO_PREVIEW);
			}),
	);

	it.each(["wrong group", "missing binding", "old binding", "old fingerprint"] as const)(
		"does not allow gains or derive losses from proposed devices with %s evidence",
		(kind) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key(), { membership: true });
				const b = await seedDevice(db, scope, "b", key(), {
					otherGroup: kind === "wrong group",
					omitBinding: kind === "missing binding",
				});
				const entry = {
					...b.entry,
					ownershipBindingId:
						kind === "old binding" ? "previous-binding" : b.entry.ownershipBindingId,
					keyFingerprint:
						kind === "old fingerprint" ? a.entry.keyFingerprint : b.entry.keyFingerprint,
				};
				expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [entry] })).toEqual(
					NO_PREVIEW,
				);
			}),
	);

	it("checks the proposed pins even when the device is already a live member", () =>
		run(async (db, scope, key) => {
			const a = await seedDevice(db, scope, "a", key(), { membership: true });
			const oldEntry = { ...a.entry, ownershipBindingId: "previous-binding" };
			expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [oldEntry] })).toEqual(
				NO_PREVIEW,
			);
		}));
}

function registerRevokedProposalTests(run: Run) {
	it.each(["device_id", "ed25519_key"] as const)("does not show gains from a revoked %s", (kind) =>
		run(async (db, scope, key) => {
			const b = await seedDevice(db, scope, "b", key());
			await revoke(db, b, kind);
			expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [b.entry] })).toEqual(
				NO_PREVIEW,
			);
		}),
	);
}

function registerScopeEvidenceTests(run: Run) {
	it.each(["scope epoch", "membership set"] as const)(
		"reports stale membership when the prior %s differs",
		(kind) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key(), { membership: true });
				expect(
					await previewWithoutChanges(db, {
						...scope,
						desiredAudience: [],
						expectedMembership: {
							scopeEpoch: kind === "scope epoch" ? 1 : 2,
							deviceIds: kind === "membership set" ? [] : [a.deviceId],
						},
					}),
				).toEqual({ kind: "stale_membership", memoryCounts: null });
			}),
	);
	it.each(["missing", "wrong group", "wrong coordinator", "archived group"] as const)(
		"does not report an empty baseline for a %s scope",
		(kind) =>
			run(async (db, scope) => {
				if (kind === "archived group")
					await db.query("UPDATE groups SET archived_at = 'now' WHERE group_id = ?", scope.groupId);
				expect(
					await previewWithoutChanges(db, {
						scopeId: kind === "missing" ? "absent" : scope.scopeId,
						groupId: kind === "wrong group" ? scope.otherGroup : scope.groupId,
						coordinatorId: kind === "wrong coordinator" ? "other" : scope.coordinatorId,
						desiredAudience: [],
					}),
				).toEqual(NO_PREVIEW);
			}),
	);
}

function registerMembershipEvidenceTests(run: Run) {
	it.each(["missing enrollment", "source conflict", "canonical key conflict"] as const)(
		"does not hide %s on an active membership",
		(kind) =>
			run(async (db, scope, key) => {
				const a = await seedDevice(db, scope, "a", key(), {
					membership: true,
					otherGroup: kind === "missing enrollment",
				});
				if (kind === "source conflict") {
					await db.query(
						"UPDATE coordinator_scope_memberships SET group_id = ? WHERE scope_id = ?",
						scope.otherGroup,
						scope.scopeId,
					);
				}
				if (kind === "canonical key conflict") {
					await db.query(
						"UPDATE enrolled_devices SET key_id = ? WHERE device_id = ?",
						"a".repeat(64),
						a.deviceId,
					);
				}
				expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [] })).toEqual(
					NO_PREVIEW,
				);
			}),
	);

	it("does not report losses of already-stale, disabled, or revoked members", () =>
		run(async (db, scope, key) => {
			const stale = await seedDevice(db, scope, "stale", key(), { membership: true });
			const disabled = await seedDevice(db, scope, "disabled", key(), { membership: true });
			const revoked = await seedDevice(db, scope, "revoked", key(), { membership: true });
			await db.query(
				"UPDATE coordinator_scope_memberships SET membership_epoch = 1 WHERE device_id = ?",
				stale.deviceId,
			);
			await db.query(
				"UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?",
				disabled.deviceId,
			);
			await revoke(db, revoked, "ed25519_key");
			expect(await previewWithoutChanges(db, { ...scope, desiredAudience: [] })).toEqual({
				kind: "preview",
				gainingDeviceIds: [],
				losingDeviceIds: [],
				deviceCounts: { current: 0, proposed: 0, gaining: 0, losing: 0 },
				memoryCounts: null,
			});
		}));
}
