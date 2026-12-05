import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { expect, it } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import { SOURCE_ATTACHMENT_FEATURE } from "./coordinator-source-attachment-sql.js";
import { SOURCE_ATTACHMENT_SCHEMA_STATEMENTS } from "./coordinator-source-attachment-storage.js";
import { attachmentWireKey } from "./coordinator-source-attachment-types.js";
import {
	SOURCE_ATTACHMENT_ACK_PATH,
	sourceAttachmentAckFields,
} from "./source-attachment-ack-wire.js";
import { TEST_SOURCE_ATTACHMENT_ADMIN_PATH } from "./source-attachment-admin-wire.js";
import { SOURCE_ATTACHMENT_RECOVERY_PATH } from "./source-attachment-recovery-wire.js";
import { buildCanonicalRequest, SIGNATURE_VERSION } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

interface RouteFixture {
	backend: DeviceRemovalBackend;
	request(request: Request): Promise<Response> | Response;
	/** The admin attachment path under test. Defaults to the test-only path. */
	adminPath?: string;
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
			for (const path of [
				SOURCE_ATTACHMENT_ACK_PATH,
				"/v1/project-moves/test-attachment",
				SOURCE_ATTACHMENT_RECOVERY_PATH,
			]) {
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

export const recoveryFixtureAdmin = "fixture-recovery-admin";

async function prepareRecoveryFixture(fixture: RouteFixture, groupId: string) {
	const f = await seed(fixture, groupId);
	const key = await prepare(f);
	const fields = sourceAttachmentAckFields(key, 1);
	const call = async (body: object, caller = f.member, admin = recoveryFixtureAdmin) => {
		const proof = signed(caller, SOURCE_ATTACHMENT_RECOVERY_PATH, {
			method: "POST",
			body: JSON.stringify(body),
		});
		const headers = new Headers(proof.init.headers);
		headers.set("X-Codemem-Coordinator-Admin", admin);
		return {
			response: await f.send(SOURCE_ATTACHMENT_RECOVERY_PATH, { ...proof.init, headers }),
			nonce: proof.nonce,
		};
	};
	const attempt = () =>
		f.backend.all({
			...stmt(
				"SELECT * FROM coordinator_source_attachment_attempts WHERE attempt_id = ?",
				key.attemptId,
			),
			read: true,
		});
	const expire = () =>
		f.backend.batch([
			stmt(
				"UPDATE coordinator_source_attachment_attempts SET expires_at_ms = 0 WHERE attempt_id = ?",
				key.attemptId,
			),
		]);
	return { ...f, key, fields, call, attempt, expire };
}

async function expectRecoveryState(
	result: Awaited<ReturnType<Awaited<ReturnType<typeof prepareRecoveryFixture>>["call"]>>,
	kind: "prepared" | "expired" | "cancelled" | "committed",
) {
	expectNoStore(result.response, 200);
	expect(await result.response.json()).toEqual({ kind, request_nonce: result.nonce });
}

function verifyExpiryRecovery(withRoute: WithHistoryRoute) {
	it("only cancels the exact expired attempt and retains approved provenance after source churn", () =>
		withRoute(async (fixture) => {
			const f = await prepareRecoveryFixture(fixture, "route-recovery");
			const inspect = { ...f.fields, action: "inspect" };
			const cancel = { ...f.fields, action: "cancel_expired" };
			await expectRecoveryState(await f.call(inspect), "prepared");
			expectNoStore((await f.call(cancel)).response, 409);
			expectNoStore((await f.call(cancel, f.outsider)).response, 409);
			expectNoStore((await f.call(cancel, f.member, "incorrect")).response, 401);
			expectNoStore((await f.call({ ...cancel, attempt_id: "another" })).response, 409);
			expectNoStore((await f.call({ ...cancel, source_generation: 2 })).response, 409);
			expectNoStore((await f.call({ ...cancel, project_name: "private" })).response, 400);
			await f.expire();
			await f.backend.batch([
				stmt(
					"DELETE FROM coordinator_scope_memberships WHERE scope_id = ? AND device_id = ?",
					f.scopeId,
					f.member.id,
				),
			]);
			const before = (await f.attempt()) as { results: Array<Record<string, unknown>> };
			await expectRecoveryState(await f.call(inspect), "expired");
			await expectRecoveryState(await f.call(cancel), "cancelled");
			await expectRecoveryState(await f.call(cancel), "cancelled");
			expect(await f.attempt()).toMatchObject({
				results: [{ ...before.results[0], state: "cancelled" }],
			});
			expect(await (await f.send(f.legacy, signed(f.member, f.legacy).init)).json()).toEqual({
				moves: [],
			});
		}));
}

function verifyRecoveryProof(withRoute: WithHistoryRoute) {
	it("refuses the same signed key after its stored enrollment tuple changes", () =>
		withRoute(async (fixture) => {
			const f = await prepareRecoveryFixture(fixture, "route-recovery-enrollment");
			await f.expire();
			await f.backend.batch([
				stmt(
					`UPDATE enrolled_devices SET created_at = 're-enrolled'
					WHERE group_id = ? AND device_id = ?`,
					f.groupId,
					f.member.id,
				),
			]);
			expectNoStore((await f.call({ ...f.fields, action: "cancel_expired" })).response, 409);
			expect(await f.attempt()).toMatchObject({ results: [{ state: "prepared" }] });
		}));

	it("only reports committed with an exact durable receipt and never cancels it", () =>
		withRoute(async (fixture) => {
			const f = await prepareRecoveryFixture(fixture, "route-recovery-terminal");
			const inspect = { ...f.fields, action: "inspect" };
			await f.backend.batch([
				stmt(
					"UPDATE coordinator_source_attachment_attempts SET state = 'committed' WHERE attempt_id = ?",
					f.key.attemptId,
				),
			]);
			expectNoStore((await f.call(inspect)).response, 409);
			await f.backend.batch([
				stmt(
					`INSERT INTO coordinator_source_attachments
					(attempt_id, assignment_id, source_scope_id, destination_scope_id, committed_at_ms)
					VALUES (?, ?, ?, ?, 1)`,
					f.key.attemptId,
					f.key.assignmentId,
					f.scopeId,
					f.managed,
				),
			]);
			await expectRecoveryState(await f.call(inspect), "committed");
			expectNoStore((await f.call({ ...f.fields, action: "cancel_expired" })).response, 409);
			expect(await f.attempt()).toMatchObject({ results: [{ state: "committed" }] });
		}));
}

export function registerSourceRecoveryRouteContract(withRoute: WithHistoryRoute) {
	verifyExpiryRecovery(withRoute);
	verifyRecoveryProof(withRoute);
	it("refuses to prepare opaque IDs that the wire reader cannot read", () =>
		withRoute(async (fixture) => {
			const f = await prepareRecoveryFixture(fixture, "route-recovery-opaque-length");
			const ops = new SourceAttachmentOperations(f.backend);
			const approval = await ops.preview(f.key, f.member.id);
			if (!approval) throw new Error("expected fixture approval");
			await expect(
				ops.prepareApproved(
					{
						...approval,
						key: { ...f.key, attemptId: "x".repeat(257) },
					},
					{ expiresAtMs: Date.UTC(2099, 0), adminDeviceId: f.member.id },
				),
			).rejects.toThrow("source_attachment_invalid_key");
		}));
}

async function testApprovalFixture(
	fixture: RouteFixture,
	groupId: string,
	createDestination = false,
) {
	const f = await seed(fixture, groupId);
	const key = {
		groupId,
		sourceScopeId: f.scopeId,
		destinationScopeId: createDestination
			? `managed-project:${randomBytes(32).toString("hex")}`
			: f.managed,
		assignmentId: `${groupId}-reviewed-assignment`,
		attemptId: `${groupId}-reviewed-attempt`,
	};
	const candidate = {
		...attachmentWireKey(key),
		recipient_device_ids: null,
		...(createDestination ? { create_destination: true } : {}),
	};
	const path = fixture.adminPath ?? TEST_SOURCE_ATTACHMENT_ADMIN_PATH;
	const call = async (fields: object, caller = f.member, admin = recoveryFixtureAdmin) => {
		const proof = signed(caller, path, { method: "POST", body: JSON.stringify(fields) });
		const headers = new Headers(proof.init.headers);
		headers.set("X-Codemem-Coordinator-Admin", admin);
		return { response: await f.send(path, { ...proof.init, headers }), nonce: proof.nonce };
	};
	const preview = async () => {
		const { response, nonce } = await call({ ...candidate, action: "preview" });
		expectNoStore(response, 200);
		const payload = (await response.json()) as { manifest: string };
		expect(payload).toEqual({
			kind: "preview",
			manifest: expect.any(String),
			request_nonce: nonce,
		});
		return payload.manifest;
	};
	const rowsForCandidate = (
		table: "coordinator_source_attachment_attempts" | "coordinator_source_attachment_assignments",
	) =>
		f.backend.all({
			...stmt(`SELECT * FROM ${table} WHERE assignment_id = ?`, key.assignmentId),
			read: true,
		});
	return { ...f, key, candidate, call, preview, rowsForCandidate, adminPath: path };
}

type ApprovalFixture = Awaited<ReturnType<typeof testApprovalFixture>>;

function addCandidateSourceMember(f: ApprovalFixture) {
	return f.backend.batch([
		stmt(
			"INSERT INTO coordinator_scope_memberships(scope_id,device_id,membership_epoch,updated_at) VALUES (?,?,1,'seed')",
			f.scopeId,
			f.outsider.id,
		),
	]);
}

async function expectPreparedRetry(f: ApprovalFixture, manifest: string) {
	const body = { ...f.candidate, action: "prepare", approved_manifest: manifest };
	const first = await f.call(body);
	expectNoStore(first.response, 200);
	const prepared = (await first.response.json()) as { expiresAtMs: number };
	expect(prepared).toEqual({
		kind: "prepared",
		sourceGeneration: 1,
		expiresAtMs: expect.any(Number),
		request_nonce: first.nonce,
	});
	const retry = await f.call(body);
	expectNoStore(retry.response, 200);
	expect(await retry.response.json()).toEqual({ ...prepared, request_nonce: retry.nonce });
	expect(await f.rowsForCandidate("coordinator_source_attachment_attempts")).toMatchObject({
		results: [
			{
				attempt_id: f.key.attemptId,
				initiator_device_id: f.member.id,
				state: "prepared",
				expires_at_ms: prepared.expiresAtMs,
				source_generation: 1,
			},
		],
	});
}

function verifyExactTestPrepare(withRoute: WithHistoryRoute) {
	it.each([false, true])(
		"previews and durably prepares the exact opaque audience (create %s)",
		(create) =>
			withRoute(async (fixture) => {
				const f = await testApprovalFixture(fixture, `route-preview-${create}`, create);
				await addCandidateSourceMember(f);
				const manifest = await f.preview();
				const approved = JSON.parse(manifest);
				expect(approved).toMatchObject({
					...attachmentWireKey(f.key),
					recipient_device_ids: null,
					create_destination: create,
					source_generation: 0,
				});
				expect(approved.audience.source.members.map(([id]: [string]) => id)).toEqual([
					f.member.id,
					f.outsider.id,
				]);
				if (create) expect(approved.audience.destination).toBe("absent");
				else
					expect(approved.audience.destination.members.map(([id]: [string]) => id)).toEqual([
						f.member.id,
					]);
				expect(approved).not.toHaveProperty("project_name");
				expect(approved).not.toHaveProperty("project_hash");
				expect(await f.rowsForCandidate("coordinator_source_attachment_assignments")).toMatchObject(
					{ results: [] },
				);
				expect(await f.rowsForCandidate("coordinator_source_attachment_attempts")).toMatchObject({
					results: [],
				});
				await expectPreparedRetry(f, manifest);
				const destination = await f.backend.all({
					...stmt(
						"SELECT scope_id FROM coordinator_scopes WHERE scope_id = ?",
						f.key.destinationScopeId,
					),
					read: true,
				});
				expect(destination).toMatchObject({ results: create ? [] : [{ scope_id: f.managed }] });
			}),
	);
}

function verifyTestPrepareDrift(withRoute: WithHistoryRoute) {
	it.each(["source", "destination", "generation"] as const)(
		"refuses %s drift without persisting the candidate",
		(kind) =>
			withRoute(async (fixture) => {
				const f = await testApprovalFixture(fixture, `route-preview-drift-${kind}`);
				const manifest = await f.preview();
				if (kind === "generation") {
					const intervening = await prepare(f);
					await f.backend.batch([
						stmt(
							"UPDATE coordinator_source_attachment_attempts SET state = 'cancelled' WHERE attempt_id = ?",
							intervening.attemptId,
						),
					]);
				} else {
					await f.backend.batch([
						stmt(
							"UPDATE coordinator_scope_memberships SET updated_at = 'drift' WHERE scope_id = ? AND device_id = ?",
							kind === "source" ? f.scopeId : f.managed,
							f.member.id,
						),
					]);
				}
				expectNoStore(
					(await f.call({ ...f.candidate, action: "prepare", approved_manifest: manifest }))
						.response,
					409,
				);
				expect(await f.rowsForCandidate("coordinator_source_attachment_assignments")).toMatchObject(
					{ results: [] },
				);
				expect(await f.rowsForCandidate("coordinator_source_attachment_attempts")).toMatchObject({
					results: [],
				});
			}),
	);
}

function verifyTestPrepareActor(withRoute: WithHistoryRoute) {
	it("requires the signed original enrolled initiator and rejects changed candidate or extra private fields", () =>
		withRoute(async (fixture) => {
			const f = await testApprovalFixture(fixture, "route-preview-auth");
			const preview = { ...f.candidate, action: "preview" };
			expectNoStore((await f.call(preview, f.outsider)).response, 409);
			expectNoStore((await f.call(preview, f.member, "wrong-admin")).response, 401);
			await addCandidateSourceMember(f);
			const approved_manifest = await f.preview();
			const prepareBody = { ...f.candidate, action: "prepare", approved_manifest };
			expectNoStore((await f.call({ ...prepareBody, attempt_id: "different" })).response, 409);
			expectNoStore(
				(await f.call({ ...prepareBody, project_name: "private-fixture" })).response,
				400,
			);
			expectNoStore(
				(await f.call({ ...prepareBody, project_hash: "private-fixture" })).response,
				400,
			);
			const proof = signed(f.member, f.adminPath, {
				method: "POST",
				body: JSON.stringify(preview),
			});
			const headers = new Headers(proof.init.headers);
			headers.set("X-Codemem-Coordinator-Admin", recoveryFixtureAdmin);
			expectNoStore(
				await f.send(f.adminPath, {
					...proof.init,
					headers,
					body: JSON.stringify(prepareBody),
				}),
				401,
			);
			expectNoStore((await f.call(prepareBody, f.outsider)).response, 409);
			expect(await f.rowsForCandidate("coordinator_source_attachment_attempts")).toMatchObject({
				results: [],
			});
		}));
}

function verifyTestPrepareBatch(withRoute: WithHistoryRoute) {
	it("rechecks exact reviewed evidence inside the prepare batch after the initial read", () =>
		withRoute(async (fixture) => {
			const f = await testApprovalFixture(fixture, "route-preview-batch-drift");
			const approvedManifest = await f.preview();
			const operations = new SourceAttachmentOperations({
				...f.backend,
				batch: async (statements) => {
					await f.backend.batch([
						stmt(
							"UPDATE coordinator_scope_memberships SET updated_at = 'late-drift' WHERE scope_id = ? AND device_id = ?",
							f.managed,
							f.member.id,
						),
					]);
					return f.backend.batch(statements);
				},
			});
			expect(
				await operations.previewOrPrepareTestCandidate(
					{ action: "prepare", key: f.key, createDestination: false, approvedManifest },
					{ deviceId: f.member.id, keyId: f.member.keyId },
				),
			).toMatchObject({ kind: "refused" });
			expect(await f.rowsForCandidate("coordinator_source_attachment_assignments")).toMatchObject({
				results: [],
			});
		}));
}

async function acknowledgeApprovedSource(f: ApprovalFixture, sourceGeneration: number) {
	const ops = new SourceAttachmentOperations(f.backend);
	for (const { id: deviceId, keyId } of [f.member, f.outsider]) {
		await f.backend.batch([
			stmt(
				`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
				VALUES (?, ?, '[]', 'seed', '2099-01-01T00:00:00Z', ?)`,
				f.groupId,
				deviceId,
				JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
			),
		]);
		expect(await ops.acknowledgeDrained(f.key, { deviceId, keyId, sourceGeneration })).toEqual({
			kind: "acknowledged",
		});
	}
	return ops;
}

function verifyNullRecipientCommit(withRoute: WithHistoryRoute) {
	it.each(["unchanged", "changed"] as const)(
		"commits the preview's null recipient request only with identical live membership (%s)",
		(membership) =>
			withRoute(async (fixture) => {
				const f = await testApprovalFixture(fixture, `route-preview-null-${membership}`);
				await addCandidateSourceMember(f);
				const manifest = await f.preview();
				const approved = JSON.parse(manifest) as {
					create_destination: boolean;
					recipient_device_ids: string[] | null;
				};
				expect(approved).toMatchObject({ create_destination: false, recipient_device_ids: null });
				const { response } = await f.call({
					...f.candidate,
					action: "prepare",
					approved_manifest: manifest,
				});
				expectNoStore(response, 200);
				const prepared = (await response.json()) as { sourceGeneration: number };
				const ops = await acknowledgeApprovedSource(f, prepared.sourceGeneration);
				if (membership === "changed") {
					await f.backend.batch([
						stmt(
							`INSERT INTO coordinator_scope_memberships(scope_id, device_id, membership_epoch, updated_at)
							VALUES (?, ?, 1, 'seed')`,
							f.managed,
							f.outsider.id,
						),
					]);
				}
				const grants = async () => {
					const result = await f.backend.all({
						...stmt(
							"SELECT * FROM coordinator_scope_memberships WHERE scope_id IN (?, ?) ORDER BY scope_id, device_id",
							f.scopeId,
							f.managed,
						),
						read: true,
					});
					return (result as { results: unknown[] }).results;
				};
				const before = await grants();
				const result = await ops.commit(f.key, f.member.id, {
					createDestination: approved.create_destination,
					recipientDeviceIds: approved.recipient_device_ids,
				});
				if (membership === "unchanged") {
					expect(result).toEqual({
						kind: "committed",
						attachmentId: f.key.attemptId,
						repeated: false,
					});
				} else {
					expect(result).toEqual({ kind: "refused", reason: "stale_approval" });
					expect(await f.rowsForCandidate("coordinator_source_attachment_attempts")).toMatchObject({
						results: [{ state: "prepared" }],
					});
				}
				expect(await grants()).toEqual(before);
			}),
	);
}

export function registerTestSourcePrepareRouteContract(withRoute: WithHistoryRoute) {
	verifyExactTestPrepare(withRoute);
	verifyTestPrepareDrift(withRoute);
	verifyTestPrepareActor(withRoute);
	verifyTestPrepareBatch(withRoute);
	verifyNullRecipientCommit(withRoute);
}

async function testCommitFixture(
	fixture: RouteFixture,
	groupId: string,
	createDestination = false,
) {
	const f = await testApprovalFixture(fixture, groupId, createDestination);
	await addCandidateSourceMember(f);
	await expectPreparedRetry(f, await f.preview());
	const participants = [f.member, f.outsider];
	await f.backend.batch(
		participants.map((device) =>
			stmt(
				`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
			VALUES (?, ?, '[]', 'seed', '2099-01-01T00:00:00Z', ?)`,
				f.groupId,
				device.id,
				JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
			),
		),
	);
	const acknowledge = async () => {
		const operations = new SourceAttachmentOperations(f.backend);
		for (const participant of participants)
			expect(
				await operations.acknowledgeDrained(f.key, {
					deviceId: participant.id,
					keyId: participant.keyId,
					sourceGeneration: 1,
				}),
			).toEqual({ kind: "acknowledged" });
	};
	return {
		...f,
		acknowledge,
		snapshot: () => commitRouteSnapshot(f),
		body: { ...f.candidate, action: "commit", source_generation: 1 },
	};
}

async function commitRouteSnapshot(f: ApprovalFixture) {
	const query = async (sql: string, id: string) =>
		((await f.backend.all({ ...stmt(sql, id), read: true })) as { results: unknown[] }).results;
	const { attemptId, destinationScopeId } = f.key;
	return {
		attempts: await query(
			"SELECT * FROM coordinator_source_attachment_attempts WHERE attempt_id = ?",
			attemptId,
		),
		receipts: await query(
			"SELECT * FROM coordinator_source_attachments WHERE attempt_id = ?",
			attemptId,
		),
		scopes: await query("SELECT * FROM coordinator_scopes WHERE scope_id = ?", destinationScopeId),
		grants: await query(
			"SELECT * FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
			destinationScopeId,
		),
		audits: await query(
			"SELECT * FROM coordinator_scope_membership_audit_log WHERE scope_id = ? ORDER BY device_id",
			destinationScopeId,
		),
	};
}

type CommitRouteFixture = Awaited<ReturnType<typeof testCommitFixture>>;

async function expectCommitResponse(
	f: CommitRouteFixture,
	{ response, nonce }: Awaited<ReturnType<CommitRouteFixture["call"]>>,
	repeated: boolean,
) {
	expectNoStore(response, 200);
	expect(await response.json()).toEqual({
		kind: "committed",
		attachmentId: f.key.attemptId,
		repeated,
		request_nonce: nonce,
	});
}

function verifySignedTestCommit(withRoute: WithHistoryRoute) {
	it.each([false, true])(
		"commits the exact approved roster and terminal history (create %s)",
		(create) =>
			withRoute(async (fixture) => {
				const f = await testCommitFixture(fixture, `signed-commit-${create}`, create);
				const before = await f.snapshot();
				expectNoStore((await f.call(f.body)).response, 409);
				expect(await f.snapshot()).toEqual(before);
				await f.acknowledge();
				await expectCommitResponse(f, await f.call(f.body), false);
				const committed = await f.snapshot();
				expect(committed.attempts).toMatchObject([{ state: "committed", source_generation: 1 }]);
				expect(committed.receipts).toMatchObject([
					{ attempt_id: f.key.attemptId, destination_scope_id: f.key.destinationScopeId },
				]);
				if (create) {
					expect(committed.grants).toMatchObject([
						{ device_id: f.member.id },
						{ device_id: f.outsider.id },
					]);
					expect(committed.audits).toMatchObject(
						[f.member.id, f.outsider.id].map((id) => ({
							device_id: id,
							actor_type: "source_attachment",
							actor_id: f.member.id,
							effect_id: `source-attachment:${f.key.destinationScopeId}:${id}`,
						})),
					);
				} else {
					expect(committed.grants).toEqual(before.grants);
					expect(committed.grants).toMatchObject([{ device_id: f.member.id }]);
					expect(committed.audits).toEqual([]);
				}
				await expectCommitResponse(f, await f.call(f.body), true);
				expect(await f.snapshot()).toEqual(committed);
				expect(await (await f.read(f.scopeId)).response.json()).toMatchObject({
					entries: [{ state: "committed", key: f.key, sourceGeneration: 1 }],
				});
			}),
	);
}

function verifyTestCommitRejections(withRoute: WithHistoryRoute) {
	it("does not write an attachment for bad signed proofs, recipients or a drifted approval", () =>
		withRoute(async (fixture) => {
			const f = await testCommitFixture(fixture, "signed-commit-rejected");
			await f.acknowledge();
			const before = await f.snapshot();
			for (const body of [
				{ ...f.body, source_generation: 2 },
				{ ...f.body, attempt_id: "wrong-attempt" },
				{ ...f.body, recipient_device_ids: [f.outsider.id] },
				{ ...f.body, create_destination: true },
			])
				expectNoStore((await f.call(body)).response, 409);
			expectNoStore((await f.call(f.body, f.outsider)).response, 409);
			expectNoStore((await f.call({ ...f.body, source_generation: "1" })).response, 400);
			expectNoStore((await f.call({ ...f.body, project_hash: "private" })).response, 400);
			const proof = signed(f.member, f.adminPath, {
				method: "POST",
				body: JSON.stringify(f.body),
			});
			const headers = new Headers(proof.init.headers);
			headers.set("X-Codemem-Coordinator-Admin", recoveryFixtureAdmin);
			expectNoStore(
				await f.send(f.adminPath, {
					...proof.init,
					headers,
					body: JSON.stringify({ ...f.body, source_generation: 2 }),
				}),
				401,
			);
			expect(await f.snapshot()).toEqual(before);
			await f.backend.batch([
				stmt(
					"UPDATE coordinator_scope_memberships SET updated_at = 'drift' WHERE scope_id = ? AND device_id = ?",
					f.scopeId,
					f.member.id,
				),
			]);
			expectNoStore((await f.call(f.body)).response, 409);
			expect(await f.snapshot()).toEqual(before);
		}));
}

function verifyTestCommitReplay(withRoute: WithHistoryRoute) {
	it("rechecks the original enrollment and recipients even before terminal replay", () =>
		withRoute(async (fixture) => {
			const f = await testCommitFixture(fixture, "signed-commit-terminal");
			await f.acknowledge();
			await expectCommitResponse(f, await f.call(f.body), false);
			const before = await f.snapshot();
			expectNoStore(
				(await f.call({ ...f.body, recipient_device_ids: [f.outsider.id] })).response,
				409,
			);
			expectNoStore((await f.call({ ...f.body, source_generation: 2 })).response, 409);
			await f.backend.batch([
				stmt(
					"UPDATE enrolled_devices SET created_at = 're-enrolled' WHERE group_id = ? AND device_id = ?",
					f.groupId,
					f.member.id,
				),
			]);
			expectNoStore((await f.call(f.body)).response, 409);
			expect(await f.snapshot()).toEqual(before);
		}));
}

function verifyAbsentDestinationDrift(withRoute: WithHistoryRoute) {
	it("does not commit if the approved absent destination was created before the signed call", () =>
		withRoute(async (fixture) => {
			const f = await testCommitFixture(fixture, "signed-commit-occupied", true);
			await f.acknowledge();
			await f.backend.batch([
				stmt(
					`INSERT INTO coordinator_scopes
					(scope_id, label, group_id, kind, authority_type, membership_epoch, created_at, updated_at)
					VALUES (?, 'other writer', ?, 'managed_project', 'coordinator', 1, 'drift', 'drift')`,
					f.key.destinationScopeId,
					f.groupId,
				),
			]);
			const before = await f.snapshot();
			expectNoStore((await f.call(f.body)).response, 409);
			expect(await f.snapshot()).toEqual(before);
		}));
}

export function registerTestSourceCommitRouteContract(withRoute: WithHistoryRoute) {
	verifySignedTestCommit(withRoute);
	verifyTestCommitRejections(withRoute);
	verifyTestCommitReplay(withRoute);
	verifyAbsentDestinationDrift(withRoute);
	verifyExcludedCreate(withRoute);
}

async function acknowledgeEveryone(f: ApprovalFixture) {
	const participants = [f.member, f.outsider];
	await f.backend.batch(
		participants.map((device) =>
			stmt(
				`INSERT INTO presence_records(group_id, device_id, addresses_json, last_seen_at, expires_at, capabilities_json)
				VALUES (?, ?, '[]', 'seed', '2099-01-01T00:00:00Z', ?)`,
				f.groupId,
				device.id,
				JSON.stringify({ sync_features: [SOURCE_ATTACHMENT_FEATURE] }),
			),
		),
	);
	const operations = new SourceAttachmentOperations(f.backend);
	for (const participant of participants)
		expect(
			await operations.acknowledgeDrained(f.key, {
				deviceId: participant.id,
				keyId: participant.keyId,
				sourceGeneration: 1,
			}),
		).toEqual({ kind: "acknowledged" });
}

/** Prepare a created Project that leaves out the outsider, through the admin route. */
async function prepareExcluded(f: ApprovalFixture) {
	const candidate = { ...f.candidate, excluded_device_ids: [f.outsider.id] };
	expectNoStore(
		(
			await f.call({
				...f.candidate,
				create_destination: undefined,
				excluded_device_ids: [f.outsider.id],
				action: "preview",
			})
		).response,
		400,
	);
	const previewed = await f.call({ ...candidate, action: "preview" });
	expectNoStore(previewed.response, 200);
	const { manifest } = (await previewed.response.json()) as { manifest: string };
	expect(JSON.parse(manifest)).toMatchObject({ excluded_device_ids: [f.outsider.id] });
	expectNoStore(
		(await f.call({ ...f.candidate, action: "prepare", approved_manifest: manifest })).response,
		409,
	);
	const prepared = await f.call({ ...candidate, action: "prepare", approved_manifest: manifest });
	expectNoStore(prepared.response, 200);
}

function verifyExcludedCreate(withRoute: WithHistoryRoute) {
	it("creates a Project that leaves out a filtered source member, who still acknowledges", () =>
		withRoute(async (fixture) => {
			const f = await testApprovalFixture(fixture, "route-excluded", true);
			await addCandidateSourceMember(f);
			await prepareExcluded(f);
			await acknowledgeEveryone(f);
			const commit = { ...f.candidate, action: "commit", source_generation: 1 };
			expectNoStore(
				(await f.call({ ...commit, excluded_device_ids: [f.outsider.id] })).response,
				400,
			);
			expectNoStore(
				(await f.call({ ...commit, recipient_device_ids: [f.member.id, f.outsider.id] })).response,
				409,
			);
			const committed = await f.call({ ...commit, recipient_device_ids: [f.member.id] });
			expectNoStore(committed.response, 200);
			expect(
				await f.backend.all({
					...stmt(
						"SELECT device_id FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
						f.key.destinationScopeId,
					),
					read: true,
				}),
			).toMatchObject({ results: [{ device_id: f.member.id }] });
		}));
}
