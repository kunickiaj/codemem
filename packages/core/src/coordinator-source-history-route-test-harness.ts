import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import { SOURCE_ATTACHMENT_FEATURE } from "./coordinator-source-attachment-sql.js";
import { SOURCE_ATTACHMENT_SCHEMA_STATEMENTS } from "./coordinator-source-attachment-storage.js";
import {
	SOURCE_ATTACHMENT_ACK_PATH,
	sourceAttachmentAckFields,
} from "./source-attachment-ack-wire.js";
import { buildCanonicalRequest, SIGNATURE_VERSION } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

interface RouteFixture {
	backend: DeviceRemovalBackend;
	request(request: Request): Promise<Response> | Response;
}

export type WithHistoryRoute = (test: (fixture: RouteFixture) => Promise<void>) => Promise<void>;

type Statement = Parameters<DeviceRemovalBackend["all"]>[0];
const stmt = (sql: string, ...values: Statement["values"]): Statement => ({ sql, values });
const origin = "https://coordinator.example.test";

async function device(id: string) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
	const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
	const ssh = `ssh-ed25519 ${wire.toString("base64")}`;
	const keyId = await ed25519KeyId(ssh);
	if (!keyId) throw new Error("expected disposable Ed25519 key");
	return { id, privateKey, publicKey: ssh, keyId };
}

type Device = Awaited<ReturnType<typeof device>>;

function signed(
	{ id, privateKey }: Device,
	path: string,
	options: { method?: string; body?: string } = {},
) {
	const { method = "GET", body } = options;
	const nonce = randomUUID();
	const timestamp = String(Math.floor(Date.now() / 1000));
	const signature = sign(
		null,
		buildCanonicalRequest(method, path, timestamp, nonce, Buffer.from(body ?? "")),
		privateKey,
	).toString("base64");
	return {
		nonce,
		init: {
			method,
			body,
			headers: {
				"X-Opencode-Device": id,
				"X-Opencode-Timestamp": timestamp,
				"X-Opencode-Nonce": nonce,
				"X-Opencode-Signature": `${SIGNATURE_VERSION}:${signature}`,
			},
		} satisfies RequestInit,
	};
}

async function seed({ backend, request }: RouteFixture, groupId: string) {
	const member = await device(`${groupId}-member`);
	const outsider = await device(`${groupId}-outsider`);
	const scopeId = `${groupId}-legacy`;
	const second = `${groupId}-other-source`;
	const managed = `${groupId}-project`;
	const queries = new URLSearchParams({ group_id: groupId });
	const legacy = `/v1/project-moves?${queries}`;
	const path = (source: string) => `${legacy}&source_scope_id=${encodeURIComponent(source)}`;
	const scopes = [
		[scopeId, "team"],
		[second, "team"],
		[managed, "managed_project"],
	] as const;
	await backend.batch([
		stmt("INSERT INTO groups(group_id, created_at) VALUES (?, 'seed')", groupId),
		...[member, outsider].map((enrollment) =>
			stmt(
				`INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, key_id, created_at)
			 VALUES (?, ?, ?, ?, ?, 'seed')`,
				groupId,
				enrollment.id,
				enrollment.publicKey,
				fingerprintPublicKey(enrollment.publicKey),
				enrollment.keyId,
			),
		),
		...scopes.flatMap(([id, kind]) => [
			stmt(
				`INSERT INTO coordinator_scopes(scope_id, label, group_id, kind, authority_type, membership_epoch, created_at, updated_at)
				VALUES (?, 'fixture', ?, ?, 'coordinator', 1, 'seed', 'seed')`,
				id,
				groupId,
				kind,
			),
			stmt(
				`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
				VALUES (?, ?, 1, 'seed')`,
				id,
				member.id,
			),
		]),
	]);
	const send = async (target: string, init?: RequestInit) =>
		request(new Request(`${origin}${target}`, init));
	const read = async (source: string, caller = member) => {
		const target = path(source);
		const proof = signed(caller, target);
		return { response: await send(target, proof.init), nonce: proof.nonce };
	};
	return { member, outsider, groupId, scopeId, second, managed, path, legacy, send, read, backend };
}

function expectNoStore(response: Response, status: number) {
	expect(response.status).toBe(status);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
}

async function prepare(fixture: Awaited<ReturnType<typeof seed>>) {
	const { backend, groupId, scopeId, managed, member } = fixture;
	const ops = new SourceAttachmentOperations(backend);
	const key = {
		groupId,
		sourceScopeId: scopeId,
		destinationScopeId: managed,
		attemptId: `${groupId}-attempt`,
		assignmentId: `${groupId}-assignment`,
	};
	const approval = await ops.preview(key, member.id);
	if (!approval) throw new Error("expected disposable attachment approval");
	expect(
		await ops.prepareApproved(approval, {
			adminDeviceId: member.id,
			expiresAtMs: Date.UTC(2099, 0),
		}),
	).toEqual({ kind: "prepared" });
	return key;
}

function verifyReads(withRoute: WithHistoryRoute) {
	it("reads only authorized source history without caching and preserves the legacy list", () =>
		withRoute(async (fixture) => {
			const f = await seed(fixture, "route-history-read");
			const empty = await f.read(f.scopeId);
			expectNoStore(empty.response, 200);
			const envelope = { version: 2, complete: true, groupId: f.groupId, sourceScopeId: f.scopeId };
			expect(await empty.response.json()).toEqual({
				...envelope,
				sourceGeneration: 0,
				entries: [],
				request_nonce: empty.nonce,
			});
			const key = await prepare(f);
			const current = await f.read(f.scopeId);
			expectNoStore(current.response, 200);
			expect(await current.response.json()).toEqual({
				...envelope,
				sourceGeneration: 1,
				request_nonce: current.nonce,
				entries: [
					{
						key,
						sourceGeneration: 1,
						state: "prepared",
						initiatorDeviceId: f.member.id,
						initiatorKeyId: f.member.keyId,
						participantDeviceIds: [f.member.id],
					},
				],
			});
			const other = await f.read(f.second);
			expectNoStore(other.response, 200);
			expect(await other.response.json()).toMatchObject({
				sourceScopeId: f.second,
				sourceGeneration: 0,
				entries: [],
			});
			const legacy = await f.send(f.legacy, signed(f.member, f.legacy).init);
			expect(legacy.status).toBe(200);
			expect(await legacy.json()).toEqual({ moves: [] });
		}));
}

function verifyScopeDenials(withRoute: WithHistoryRoute) {
	it("denies enrolled nonmembers, managed destinations, and members whose grant was removed", () =>
		withRoute(async (fixture) => {
			const f = await seed(fixture, "route-history-scope");
			await prepare(f);
			for (const [target, device] of [
				[f.scopeId, f.outsider],
				[f.managed, f.member],
				["unknown-scope", f.member],
			] as const) {
				const { response } = await f.read(target, device);
				expectNoStore(response, 403);
				expect(await response.json()).toEqual({ error: "source_history_not_authorized" });
			}
			await f.backend.batch([
				stmt(
					"DELETE FROM coordinator_scope_memberships WHERE scope_id = ? AND device_id = ?",
					f.scopeId,
					f.member.id,
				),
			]);
			const { response } = await f.read(f.scopeId);
			expectNoStore(response, 403);
			expect(await response.json()).toEqual({ error: "source_history_not_authorized" });
		}));
}

function verifySignedScopeAndNonce(withRoute: WithHistoryRoute) {
	it("binds the signature to the selected scope and rejects absent or replayed nonces", () =>
		withRoute(async (fixture) => {
			const f = await seed(fixture, "route-history-proof");
			const target = f.path(f.scopeId);
			const proof = signed(f.member, target);
			const unsigned = await f.send(target);
			expectNoStore(unsigned, 401);
			const withoutNonce = new Headers(proof.init.headers);
			withoutNonce.delete("X-Opencode-Nonce");
			const missingNonce = await f.send(target, { headers: withoutNonce });
			expectNoStore(missingNonce, 401);
			const changedScope = await f.send(f.path(f.second), proof.init);
			expectNoStore(changedScope, 401);
			expect(await changedScope.json()).toEqual({ error: "invalid_signature" });
			const response = await f.send(target, proof.init);
			expectNoStore(response, 200);
			expect(await response.json()).toMatchObject({ request_nonce: proof.nonce });
			const replay = await f.send(target, proof.init);
			expectNoStore(replay, 401);
			expect(await replay.json()).toEqual({ error: "nonce_replay" });
			const malformed = await f.read(" ");
			expectNoStore(malformed.response, 400);
		}));
}

function verifyUnavailable(withRoute: WithHistoryRoute) {
	it("returns no-store 503 for missing history schema and inconsistent recorded history", () =>
		withRoute(async (fixture) => {
			const f = await seed(fixture, "route-history-unavailable");
			const key = await prepare(f);
			const index = "coordinator_source_attachment_pending";
			const restore = SOURCE_ATTACHMENT_SCHEMA_STATEMENTS.find((sql) =>
				sql.includes(`INDEX IF NOT EXISTS ${index}`),
			);
			if (!restore) throw new Error("expected attachment index statement");
			await f.backend.batch([stmt(`DROP INDEX ${index}`)]);
			try {
				const { response } = await f.read(f.scopeId);
				expectNoStore(response, 503);
				expect(await response.json()).toEqual({ error: "source_history_unavailable" });
			} finally {
				await f.backend.batch([stmt(restore)]);
			}
			await f.backend.batch([
				stmt(
					"UPDATE coordinator_source_attachment_attempts SET state = 'committed' WHERE attempt_id = ?",
					key.attemptId,
				),
			]);
			const { response } = await f.read(f.scopeId);
			expectNoStore(response, 503);
			expect(await response.json()).toEqual({ error: "source_history_unavailable" });
		}));
}

function verifyMutationsStayDisabled(withRoute: WithHistoryRoute) {
	it("does not register any source attachment mutation routes", () =>
		withRoute(async (fixture) => {
			const f = await seed(fixture, "route-history-no-mutations");
			for (const path of ["/v1/project-moves/ack", "/v1/project-moves/test-attachment"]) {
				const proof = signed(f.member, path, { method: "POST", body: "{}" });
				const response = await f.send(path, proof.init);
				expect(response.status).toBe(404);
			}
		}));
}

export function registerSourceHistoryRouteContract(withRoute: WithHistoryRoute) {
	verifyReads(withRoute);
	verifyScopeDenials(withRoute);
	verifySignedScopeAndNonce(withRoute);
	verifyUnavailable(withRoute);
	verifyMutationsStayDisabled(withRoute);
}

async function prepareAckFixture(fixture: RouteFixture) {
	const f = await seed(fixture, "route-source-ack");
	const key = await prepare(f);
	const path = SOURCE_ATTACHMENT_ACK_PATH;
	await f.backend.batch([
		stmt(
			`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
			VALUES (?, ?, '[]', 'seed', '2099-01-01T00:00:00Z', ?)`,
			f.groupId,
			f.member.id,
			JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
		),
	]);
	const ack = async (fields: object, caller = f.member) => {
		const proof = signed(caller, path, { method: "POST", body: JSON.stringify(fields) });
		return { response: await f.send(path, proof.init), proof };
	};
	const stored = () =>
		f.backend.all({
			...stmt(
				"SELECT device_id,key_id FROM coordinator_source_attachment_acks WHERE attempt_id = ?",
				key.attemptId,
			),
			read: true,
		});
	return { ...f, ack, stored, fields: sourceAttachmentAckFields(key, 1) };
}

async function expectAckRefusals(f: Awaited<ReturnType<typeof prepareAckFixture>>) {
	const { ack, stored, fields } = f;
	const path = SOURCE_ATTACHMENT_ACK_PATH;
	for (const invalid of [
		{ ...fields, source_generation: 2 },
		{ ...fields, attempt_id: "wrong-attempt" },
		{ ...fields, assignment_id: "wrong-assignment" },
	])
		expectNoStore((await ack(invalid)).response, 409);
	expectNoStore((await ack(fields, f.outsider)).response, 409);
	expectNoStore((await ack({ ...fields, project_name: "local-only" })).response, 400);
	expectNoStore((await ack({ ...fields, project_hash: "local-only" })).response, 400);
	const tampered = signed(f.member, path, { method: "POST", body: JSON.stringify(fields) });
	expectNoStore(
		await f.send(path, {
			...tampered.init,
			body: JSON.stringify({ ...fields, source_generation: 2 }),
		}),
		401,
	);
	expect(await stored()).toMatchObject({ results: [] });
}

export function registerSourceAckRouteContract(withRoute: WithHistoryRoute) {
	it("acknowledges only the exact signed eligible attempt and rechecks eligibility on retry", () =>
		withRoute(async (fixture) => {
			const f = await prepareAckFixture(fixture);
			const { ack, fields, stored } = f;
			await expectAckRefusals(f);
			const { response, proof } = await ack(fields);
			expectNoStore(response, 200);
			expect(await response.json()).toEqual({ kind: "acknowledged", request_nonce: proof.nonce });
			expectNoStore(await f.send(SOURCE_ATTACHMENT_ACK_PATH, proof.init), 401);
			expectNoStore((await ack(fields)).response, 200);
			expect(await stored()).toMatchObject({
				results: [{ device_id: f.member.id, key_id: f.member.keyId }],
			});
			expect(await (await f.read(f.scopeId)).response.json()).toMatchObject({
				entries: [{ state: "prepared" }],
			});
			await f.backend.batch([
				stmt(
					"UPDATE presence_records SET expires_at = '2000-01-01T00:00:00Z' WHERE group_id = ?",
					f.groupId,
				),
			]);
			expectNoStore((await ack(fields)).response, 409);
			expect(await stored()).toMatchObject({
				results: [{ device_id: f.member.id, key_id: f.member.keyId }],
			});
			expect(await (await f.send(f.legacy, signed(f.member, f.legacy).init)).json()).toEqual({
				moves: [],
			});
		}));
}
