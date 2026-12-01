import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
	publicKeyFromWire,
	wireBytes,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { AttachmentKey } from "./coordinator-source-attachment-types.js";
import type { LegacySourceHistoryEntry } from "./legacy-source-history.js";
import {
	holdLegacySourcesWithoutFreshHistory,
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	readPreparedLegacyAssignment,
} from "./legacy-source-history-store.js";
import {
	ensureMemorySourceIdentitySchema,
	verifyAuthenticatedMemorySource,
} from "./memory-source-identity.js";
import {
	getOrCreateOpaqueProjectAssignment,
	persistPrivateProjectAssignment,
	readOpaqueProjectAssignment,
	readPrivateProjectAssignment,
	readPrivateProjectIntent,
	renewCancelledProjectAttempt,
} from "./opaque-project-assignment.js";
import { canonicalKeyId } from "./retired-device-aliases.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { initTestSchema } from "./test-utils.js";

const groupId = "group";
const sourceScopeId = "source";
const input = { groupId, sourceScopeId, projectName: " Cafe\u0301 " };
const localDeviceId = "local-device";
const admin = "admin-device";
const peerWire = wireBytes();
peerWire[peerWire.length - 1] = 1;
const adminKey = publicKeyFromWire(peerWire);
const adminKeyId = canonicalKeyId(adminKey) ?? "";
const preparedKey: AttachmentKey = {
	groupId,
	sourceScopeId,
	destinationScopeId: "managed-project:assigned",
	assignmentId: "opaque-assignment",
	attemptId: "opaque-attempt",
};

let directory: string;
let db: Database.Database;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "opaque-project-assignment-"));
	db = new Database(join(directory, "device.sqlite"));
	db.pragma("foreign_keys = ON");
	initTestSchema(db);
	db.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
	db.prepare(
		"INSERT INTO sync_device(device_id,public_key,fingerprint,created_at) VALUES (?,?,?,'now')",
	).run(localDeviceId, CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY));
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id,public_key,pinned_fingerprint,created_at) VALUES (?,?,?,'now')",
	).run(admin, adminKey, fingerprintPublicKey(adminKey));
});

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
});

function install(
	key: Pick<AttachmentKey, "groupId" | "sourceScopeId"> = preparedKey,
	entries: LegacySourceHistoryEntry[] = [],
) {
	const request = {
		groupId: key.groupId,
		sourceScopeId: key.sourceScopeId,
		nonce: "assignment-history-fixture",
	};
	installAuthoritativeLegacySourceHistory(
		db,
		{
			...request,
			request_nonce: request.nonce,
			version: 2,
			complete: true,
			sourceGeneration: entries.length,
			entries,
		},
		request,
	);
}

function entry(overrides: Partial<LegacySourceHistoryEntry> = {}): LegacySourceHistoryEntry {
	return {
		key: preparedKey,
		state: "prepared",
		sourceGeneration: 1,
		initiatorDeviceId: admin,
		initiatorKeyId: adminKeyId,
		participantDeviceIds: [admin, localDeviceId],
		...overrides,
	};
}

const installation = {
	sourceGeneration: 1,
	localDeviceId,
	initiatorDeviceId: admin,
	initiatorKeyId: adminKeyId,
	projectName: input.projectName,
};

it("keeps the same opaque IDs across restart and canonically equivalent local spellings", () => {
	install();
	const first = getOrCreateOpaqueProjectAssignment(db, input);
	db.close();
	db = new Database(join(directory, "device.sqlite"));
	expect(getOrCreateOpaqueProjectAssignment(db, { ...input, projectName: "Café" })).toEqual(first);
	expect(first.key).toEqual({
		groupId,
		sourceScopeId,
		destinationScopeId: expect.stringMatching(/^managed-project:[a-f0-9]{64}$/),
		assignmentId: expect.stringMatching(/^[a-f0-9-]{36}$/),
		attemptId: expect.stringMatching(/^[a-f0-9-]{36}$/),
	});
	expect(first.key.assignmentId).not.toBe(first.key.attemptId);
	expect(first.createsDestination).toBe(true);
	expect(JSON.stringify(first)).not.toContain("Caf");
	expect(readPreparedLegacyAssignment(db, first.key)).toBeNull();
	expect(readPrivateProjectIntent(db, first.key)).toEqual({
		projectName: "Café",
		createsDestination: true,
	});
	expect(readPrivateProjectIntent(db, { ...first.key, groupId: "wrong-group" })).toBeNull();
});

it("separates case and source identities, and rejects conflicting destinations within a source", () => {
	const another = { groupId, sourceScopeId: "other-source" };
	install();
	install(another);
	const first = getOrCreateOpaqueProjectAssignment(db, {
		...input,
		destinationScopeId: "existing-project",
	});
	const upper = getOrCreateOpaqueProjectAssignment(db, { ...input, projectName: "CAFÉ" });
	const other = getOrCreateOpaqueProjectAssignment(db, { ...input, ...another });
	expect(new Set([first, upper, other].map(({ key }) => key.destinationScopeId)).size).toBe(3);
	expect(first.createsDestination).toBe(false);
	expect(() =>
		getOrCreateOpaqueProjectAssignment(db, { ...input, destinationScopeId: "changed" }),
	).toThrow("private_assignment_destination_conflict");
	expect(() =>
		getOrCreateOpaqueProjectAssignment(db, {
			...input,
			projectName: "Different",
			destinationScopeId: "existing-project",
		}),
	).toThrow("private_assignment_destination_conflict");
	expect(() =>
		getOrCreateOpaqueProjectAssignment(db, { ...input, groupId: "wrong-group" }),
	).toThrow("private_assignment_source_unavailable");
});

it("keeps local allocation dormant until history is available", () => {
	expect(readOpaqueProjectAssignment(db, input)).toBeNull();
	expect(readPrivateProjectAssignment(db, preparedKey)).toBeNull();
	expect(persistPrivateProjectAssignment(db, preparedKey, installation)).toBe(false);
	expect(() => getOrCreateOpaqueProjectAssignment(db, input)).toThrow(
		"private_assignment_source_unavailable",
	);
	expect(
		db
			.prepare("SELECT name FROM sqlite_master WHERE name IN (?, ?)")
			.all("legacy_source_private_assignments", "legacy_source_local_assignment_ids"),
	).toEqual([]);
});

it("renews only an exactly cancelled attempt and never reallocates its destination", () => {
	install();
	const first = getOrCreateOpaqueProjectAssignment(db, input);
	install(first.key, [entry({ key: first.key, createsDestination: true })]);
	expect(renewCancelledProjectAttempt(db, first.key)).toBe(false);
	install(first.key, [entry({ key: first.key, state: "cancelled", createsDestination: true })]);
	expect(renewCancelledProjectAttempt(db, { ...first.key, destinationScopeId: "wrong" })).toBe(
		false,
	);
	expect(renewCancelledProjectAttempt(db, first.key)).toBe(true);
	expect(renewCancelledProjectAttempt(db, first.key)).toBe(false);
	const renewed = getOrCreateOpaqueProjectAssignment(db, input);
	expect(renewed).toEqual({ ...first, key: { ...first.key, attemptId: expect.any(String) } });
	expect(renewed.key.attemptId).not.toBe(first.key.attemptId);
	expect(readPrivateProjectIntent(db, first.key)).toBeNull();
	expect(readPrivateProjectIntent(db, renewed.key)).toMatchObject({ projectName: "Café" });
});

it("binds once for the exact current prepared tuple and authenticated initiator", () => {
	install(preparedKey, [entry()]);
	const keyWithLocalName = { ...preparedKey, projectName: input.projectName };
	const prepared = readPreparedLegacyAssignment(db, keyWithLocalName);
	expect(prepared).toMatchObject({
		sourceGeneration: 1,
		initiatorDeviceId: admin,
		initiatorKeyId: adminKeyId,
	});
	expect(prepared?.key).toEqual(preparedKey);
	for (const invalid of [
		{ sourceGeneration: 2 },
		{ initiatorKeyId: EXPECTED_KEY_ID },
		{ localDeviceId: "not-this-device" },
		{ initiatorDeviceId: "not-the-admin" },
	])
		expect(persistPrivateProjectAssignment(db, preparedKey, { ...installation, ...invalid })).toBe(
			false,
		);
	expect(
		persistPrivateProjectAssignment(
			db,
			{ ...preparedKey, assignmentId: "different" },
			installation,
		),
	).toBe(false);
	expect(readPrivateProjectAssignment(db, preparedKey)).toBeNull();
	expect(persistPrivateProjectAssignment(db, preparedKey, installation)).toBe(true);
	expect(
		persistPrivateProjectAssignment(db, preparedKey, { ...installation, projectName: "Café" }),
	).toBe(true);
	expect(
		persistPrivateProjectAssignment(db, preparedKey, { ...installation, projectName: "CAFÉ" }),
	).toBe(false);
	db.close();
	db = new Database(join(directory, "device.sqlite"));
	expect(readPrivateProjectAssignment(db, preparedKey)).toEqual({
		projectName: "Café",
		unnamedBeforeBinding: null,
	});
	expect(
		db.prepare("SELECT attachment_key_json FROM legacy_source_cutoff_attempts").pluck().get(),
	).toBe(
		JSON.stringify([
			preparedKey.attemptId,
			preparedKey.assignmentId,
			groupId,
			sourceScopeId,
			preparedKey.destinationScopeId,
		]),
	);
});

it.each(["outside cohort", "rekeyed", "held history", "cancelled"] as const)(
	"refuses a private name when the attempt is %s",
	(kind) => {
		install(preparedKey, [
			entry({
				participantDeviceIds: kind === "outside cohort" ? [admin] : [admin, localDeviceId],
				state: kind === "cancelled" ? "cancelled" : "prepared",
			}),
		]);
		if (kind === "rekeyed")
			db.prepare(
				"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
			).run(CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), admin);
		if (kind === "held history") holdLegacySourcesWithoutFreshHistory(db, [sourceScopeId]);
		expect(persistPrivateProjectAssignment(db, preparedKey, installation)).toBe(false);
		expect(readPrivateProjectAssignment(db, preparedKey)).toBeNull();
	},
);

it("requires matching local intent for the initiating device, including an unnamed Project", () => {
	install();
	const { key } = getOrCreateOpaqueProjectAssignment(db, { ...input, projectName: null });
	const author = { initiatorDeviceId: localDeviceId, initiatorKeyId: EXPECTED_KEY_ID };
	install(key, [entry({ ...author, key, createsDestination: true })]);
	expect(persistPrivateProjectAssignment(db, key, { ...installation, ...author })).toBe(false);
	ensureMemorySourceIdentitySchema(db);
	const establishMemorySource = (suffix: number) =>
		db.transaction(() =>
			verifyAuthenticatedMemorySource(db, {
				entityId: `memory-source-v1:${Buffer.from(localDeviceId).toString("base64url")}:00000000-0000-4000-8000-00000000000${suffix}`,
				verifiedPeerDeviceId: localDeviceId,
			}),
		)();
	establishMemorySource(1);
	expect(
		persistPrivateProjectAssignment(db, key, { ...installation, ...author, projectName: null }),
	).toBe(true);
	establishMemorySource(2);
	expect(
		persistPrivateProjectAssignment(db, key, { ...installation, ...author, projectName: null }),
	).toBe(true);
	expect(readPrivateProjectAssignment(db, key)).toEqual({
		projectName: null,
		unnamedBeforeBinding: 1,
	});
});
