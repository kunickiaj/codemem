import { generateKeyPairSync, sign } from "node:crypto";
import { Hono } from "hono";
import {
	authErrorStatus,
	authorizeRequest,
	type CoordinatorRequestVerifier,
	readRequestBytes,
} from "./coordinator-api.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	type ManagedTransferAuthorityDeps,
	managedTransferPermission,
} from "./coordinator-managed-transfer-permission.js";
import { managedTransferWindowRecord } from "./coordinator-managed-transfer-window.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";
import type {
	ManagedTransferContext,
	ManagedTransferDevicePin,
} from "./managed-transfer-permission-contract.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { type buildAuthHeaders, buildCanonicalRequest, SIGNATURE_VERSION } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

export const COORDINATOR = "https://coordinator.example.test";
export const ROUTE = "/test/managed-transfer-permission";

type Bind = string | number | null;
export interface FixtureSql {
	run(sql: string, ...bind: Bind[]): Promise<void>;
	first(sql: string, ...bind: Bind[]): Promise<Record<string, unknown> | null>;
}

export type FixtureDevice = ManagedTransferDevicePin & { publicKey: string };

export async function fixtureDevice(deviceId: string) {
	const pair = generateKeyPairSync("ed25519");
	const raw = Buffer.from(pair.publicKey.export({ type: "spki", format: "der" })).subarray(-32);
	const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
	const publicKey = `ssh-ed25519 ${wire.toString("base64")}`;
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("Fixture public key is not Ed25519.");
	const device: FixtureDevice = {
		deviceId,
		publicKey,
		keyId,
		fingerprint: fingerprintPublicKey(publicKey),
		identityId: `identity-${deviceId}`,
		bindingId: `binding-${deviceId}`,
	};
	const signRequest: typeof buildAuthHeaders = (opts) => {
		const url = new URL(opts.url);
		const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
		const nonce = opts.nonce ?? crypto.randomUUID().replaceAll("-", "");
		const bytes = buildCanonicalRequest(
			opts.method,
			url.pathname + url.search,
			timestamp,
			nonce,
			opts.bodyBytes,
		);
		const signature = Buffer.from(sign(null, bytes, pair.privateKey)).toString("base64");
		return {
			"X-Opencode-Device": opts.deviceId,
			"X-Opencode-Timestamp": timestamp,
			"X-Opencode-Nonce": nonce,
			"X-Opencode-Signature": `${SIGNATURE_VERSION}:${signature}`,
		};
	};
	return { device, sign: signRequest, privateKey: pair.privateKey };
}

// Only the parts without a production schema use fixture tables. Enrollment, ownership,
// group and scope evidence comes from the coordinator's own tables in the same SELECT.
export async function createFixtureTables(sql: FixtureSql): Promise<void> {
	await sql.run(`CREATE TABLE IF NOT EXISTS fixture_managed_scope (
		scope_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, evidence_complete INTEGER NOT NULL)`);
	await sql.run(`CREATE TABLE IF NOT EXISTS fixture_managed_window (
		scope_id TEXT NOT NULL, revision INTEGER NOT NULL, epoch INTEGER NOT NULL,
		request_hash TEXT NOT NULL, path TEXT NOT NULL, window_json TEXT NOT NULL,
		sender_id TEXT NOT NULL, receiver_id TEXT NOT NULL,
		sender_binding_id TEXT NOT NULL, receiver_binding_id TEXT NOT NULL,
		sender_fingerprint TEXT NOT NULL, receiver_fingerprint TEXT NOT NULL, decision TEXT NOT NULL,
		PRIMARY KEY (scope_id, request_hash))`);
}

async function seedParticipant(
	sql: FixtureSql,
	store: CoordinatorStore,
	input: {
		groupId: string;
		scopeId: string;
		device: FixtureDevice;
		time: string;
		hasOwnership: boolean;
	},
): Promise<void> {
	const { groupId, scopeId, device, time } = input;
	await store.enrollDevice(groupId, device);
	await sql.run(
		"UPDATE enrolled_devices SET identity_id = ? WHERE group_id = ? AND device_id = ?",
		device.identityId,
		groupId,
		device.deviceId,
	);
	if (input.hasOwnership)
		await sql.run(
			`INSERT INTO coordinator_device_ownership_bindings
			(device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			VALUES (?, ?, ?, ?, ?, 'owner_enrollment', 'test', ?)`,
			device.deviceId,
			device.keyId,
			device.identityId,
			COORDINATOR,
			device.bindingId,
			time,
		);
	await sql.run(
		`INSERT INTO coordinator_scope_memberships
		(scope_id, device_id, group_id, coordinator_id, membership_epoch, updated_at)
		VALUES (?, ?, ?, ?, 7, ?)`,
		scopeId,
		device.deviceId,
		groupId,
		COORDINATOR,
		time,
	);
}

export async function seedFixture(
	sql: FixtureSql,
	store: CoordinatorStore,
	input: {
		groupId: string;
		sender: FixtureDevice;
		receiver: FixtureDevice;
		omitReceiverOwnership?: true;
	},
): Promise<ManagedTransferContext> {
	const { groupId, sender, receiver } = input;
	const scopeId = `scope-${groupId}`;
	const time = new Date().toISOString();
	await store.createGroup(groupId);
	await seedParticipant(sql, store, { groupId, scopeId, time, device: sender, hasOwnership: true });
	await seedParticipant(sql, store, {
		groupId,
		scopeId,
		time,
		device: receiver,
		hasOwnership: !input.omitReceiverOwnership,
	});
	await sql.run(
		`INSERT INTO coordinator_scopes
		(scope_id, label, kind, coordinator_id, group_id, membership_epoch, created_at, updated_at)
		VALUES (?, ?, 'team', ?, ?, 7, ?, ?)`,
		scopeId,
		scopeId,
		COORDINATOR,
		groupId,
		time,
		time,
	);
	await sql.run("INSERT INTO fixture_managed_scope VALUES (?, 9, 1)", scopeId);
	const context = {
		coordinatorId: COORDINATOR,
		groupId,
		scopeId,
		sender,
		receiver,
		authorityRevision: 9,
		membershipEpoch: 7,
		path: "direct",
		requestHash: "a".repeat(64),
		window: { kind: "snapshot", snapshotId: "snapshot-a", pageToken: null },
	} as const;
	await seedWindow(sql, context);
	return context;
}

export async function seedCommittedTransferWindow(
	sql: FixtureSql,
	context: ManagedTransferContext,
) {
	const { scopeId, coordinatorId, groupId, authorityRevision } = context;
	await sql.run(
		"INSERT INTO coordinator_managed_scopes VALUES (?,?,?,?)",
		scopeId,
		coordinatorId,
		groupId,
		authorityRevision,
	);
	await sql.run(
		"INSERT INTO coordinator_team_group_bindings VALUES (?,?,?,?)",
		`team-${groupId}`,
		groupId,
		new Date().toISOString(),
		"admin",
	);
	await storeAllowedTransferWindow(sql, context);
}

export async function storeAllowedTransferWindow(sql: FixtureSql, context: ManagedTransferContext) {
	const { digest, json } = managedTransferWindowRecord(context);
	await sql.run(
		"INSERT INTO coordinator_managed_transfer_windows VALUES (?,?,?,?,?,'allow')",
		context.scopeId,
		context.coordinatorId,
		context.groupId,
		digest,
		json,
	);
}

export async function seedWindow(sql: FixtureSql, ctx: ManagedTransferContext): Promise<void> {
	await sql.run(
		"INSERT INTO fixture_managed_window VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'allow')",
		ctx.scopeId,
		ctx.authorityRevision,
		ctx.membershipEpoch,
		ctx.requestHash,
		ctx.path,
		JSON.stringify(ctx.window),
		ctx.sender.deviceId,
		ctx.receiver.deviceId,
		ctx.sender.bindingId,
		ctx.receiver.bindingId,
		ctx.sender.fingerprint,
		ctx.receiver.fingerprint,
	);
}

function enrollmentExpr(alias: "s" | "r"): string {
	return `json_object('group_id', ${alias}.group_id, 'device_id', ${alias}.device_id,
		'public_key', ${alias}.public_key, 'identity_id', ${alias}.identity_id,
		'fingerprint', ${alias}.fingerprint, 'enabled', ${alias}.enabled,
		'created_at', ${alias}.created_at, 'display_name', ${alias}.display_name)`;
}

function pinExpr(enrollment: "s" | "r", owner: "so" | "ro"): string {
	return `json_object('deviceId', ${owner}.device_id, 'keyId', ${owner}.key_id,
		'identityId', ${owner}.identity_id, 'bindingId', ${owner}.binding_id, 'fingerprint', ${enrollment}.fingerprint)`;
}

const CURRENT = `
	SELECT m.revision AS authorityRevision, c.membership_epoch AS membershipEpoch,
		c.coordinator_id AS coordinatorId, c.group_id AS groupId, c.scope_id AS scopeId,
		w.path, w.request_hash AS requestHash, w.window_json, w.decision,
		${enrollmentExpr("s")} AS senderEnrollment, ${enrollmentExpr("r")} AS receiverEnrollment,
		${pinExpr("s", "so")} AS sender, ${pinExpr("r", "ro")} AS receiver
	FROM coordinator_scopes c
	JOIN groups g ON g.group_id = c.group_id AND g.archived_at IS NULL
	JOIN fixture_managed_scope m ON m.scope_id = c.scope_id AND m.evidence_complete = 1
	JOIN fixture_managed_window w ON w.scope_id = c.scope_id AND w.revision = m.revision
		AND w.epoch = c.membership_epoch
	JOIN enrolled_devices s ON s.group_id = c.group_id AND s.device_id = w.sender_id AND s.enabled = 1
	JOIN enrolled_devices r ON r.group_id = c.group_id AND r.device_id = w.receiver_id AND r.enabled = 1
	JOIN coordinator_device_ownership_bindings so ON so.coordinator_id = c.coordinator_id
		AND so.device_id = s.device_id AND so.identity_id = s.identity_id AND so.key_id = s.key_id
	JOIN coordinator_device_ownership_bindings ro ON ro.coordinator_id = c.coordinator_id
		AND ro.device_id = r.device_id AND ro.identity_id = r.identity_id AND ro.key_id = r.key_id
	JOIN coordinator_scope_memberships sm ON sm.scope_id = c.scope_id AND sm.group_id = c.group_id
		AND sm.coordinator_id = c.coordinator_id AND sm.device_id = s.device_id
		AND sm.status = 'active' AND sm.membership_epoch = c.membership_epoch
	JOIN coordinator_scope_memberships rm ON rm.scope_id = c.scope_id AND rm.group_id = c.group_id
		AND rm.coordinator_id = c.coordinator_id AND rm.device_id = r.device_id
		AND rm.status = 'active' AND rm.membership_epoch = c.membership_epoch
	WHERE c.coordinator_id = ? AND c.group_id = ? AND c.scope_id = ?
		AND w.request_hash = ? AND c.status = 'active' AND c.authority_type = 'coordinator'
		AND w.sender_binding_id = so.binding_id AND w.receiver_binding_id = ro.binding_id
		AND w.sender_fingerprint = s.fingerprint AND w.receiver_fingerprint = r.fingerprint
		AND NOT EXISTS (
			SELECT 1 FROM coordinator_device_revocations dv
			WHERE (dv.subject_kind = 'device_id' AND dv.subject_value IN (s.device_id, r.device_id))
				OR (dv.subject_kind = 'ed25519_key' AND dv.subject_value IN (so.key_id, ro.key_id))
		)`;

function parseField<T>(row: Record<string, unknown>, key: string): T {
	return JSON.parse(String(row[key])) as T;
}

export function disposableApp(options: {
	storeFactory: () => CoordinatorStore;
	sql: FixtureSql;
	verify: CoordinatorRequestVerifier;
	onRead?: () => void;
	applyPermit?: ManagedTransferAuthorityDeps["applyPermit"];
	readCurrent?: ManagedTransferAuthorityDeps["readCurrent"];
	authLimit?: number;
}) {
	const app = new Hono();
	const limiter = createInMemoryRequestRateLimiter();
	const runtime = { now: () => new Date().toISOString(), adminSecret: () => null };
	app.post(ROUTE, (c) =>
		managedTransferPermission(c, {
			storeFactory: options.storeFactory,
			coordinatorId: COORDINATOR,
			applyPermit: options.applyPermit,
			authErrorStatus,
			readRequestBytes,
			authorizeRequest: (store, request) =>
				authorizeRequest(store, runtime, options.verify, request),
			rateLimitedResponse: (c, key, { authenticated }) => {
				const { allowed, retryAfterS } = limiter.check(
					`${c.req.method}:${authenticated ? "auth" : "anon"}:${key}`,
					authenticated ? (options.authLimit ?? 60) : 10,
				);
				if (allowed) return null;
				c.header("Retry-After", String(retryAfterS));
				return c.json({ error: "rate_limited" }, 429);
			},
			readCurrent:
				options.readCurrent ??
				(async (_store, req) => {
					options.onRead?.();
					const row = await options.sql.first(
						CURRENT,
						req.coordinatorId,
						req.groupId,
						req.scopeId,
						req.requestHash,
					);
					if (!row || (row.decision !== "allow" && row.decision !== "deny")) return null;
					return {
						context: {
							coordinatorId: String(row.coordinatorId),
							groupId: String(row.groupId),
							scopeId: String(row.scopeId),
							authorityRevision: Number(row.authorityRevision),
							membershipEpoch: Number(row.membershipEpoch),
							requestHash: String(row.requestHash),
							path: row.path as ManagedTransferContext["path"],
							sender: parseField<ManagedTransferDevicePin>(row, "sender"),
							receiver: parseField<ManagedTransferDevicePin>(row, "receiver"),
							window: parseField<ManagedTransferContext["window"]>(row, "window_json"),
						},
						senderEnrollment: parseField<CoordinatorEnrollment>(row, "senderEnrollment"),
						receiverEnrollment: parseField<CoordinatorEnrollment>(row, "receiverEnrollment"),
						decision: row.decision,
					};
				}),
		}),
	);
	return app;
}
