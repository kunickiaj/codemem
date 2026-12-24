import {
	acceptedProjectIntentDigest,
	buildCanonicalRequest,
	type CoordinatorPeerRecord,
	fingerprintPublicKey,
	type InvitePayload,
	PROJECT_SHARES_PAUSED_REFUSAL,
	recipientReviewedIntentDigest,
	type RecipientReviewedIntentV1,
	SIGNATURE_VERSION,
} from "@codemem/core";
import { env, exports } from "cloudflare:workers";
import {
	type KeyObject,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
	sign,
} from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { resetEnrollments } from "./enrollment-reset.js";

interface TestIdentity {
	deviceId: string;
	publicKey: string;
	fingerprint: string;
	privateKey: KeyObject;
}

function derToSshEd25519(spkiDer: Buffer): string | null {
	if (spkiDer.length < 32) return null;
	const rawKey = spkiDer.subarray(spkiDer.length - 32);
	const keyType = Buffer.from("ssh-ed25519");
	const buf = Buffer.alloc(4 + keyType.length + 4 + rawKey.length);
	let offset = 0;
	buf.writeUInt32BE(keyType.length, offset);
	offset += 4;
	keyType.copy(buf, offset);
	offset += keyType.length;
	buf.writeUInt32BE(rawKey.length, offset);
	offset += 4;
	rawKey.copy(buf, offset);
	return `ssh-ed25519 ${buf.toString("base64")}`;
}

function createIdentity(): TestIdentity {
	const deviceId = randomUUID();
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const pubDer = publicKey.export({ type: "spki", format: "der" });
	const sshPublic = derToSshEd25519(Buffer.from(pubDer));
	if (!sshPublic) throw new Error("Failed to derive SSH public key.");
	return {
		deviceId,
		publicKey: sshPublic,
		fingerprint: fingerprintPublicKey(sshPublic),
		privateKey,
	};
}

function teamReviewedIntent(teamId = "policy-team-1"): RecipientReviewedIntentV1 {
	return {
		version: 1,
		journey: "team",
		team: { teamId, displayName: "Product", futureProjectsInherit: true },
		projects: [],
		excludedProjects: [],
	};
}

function addDeviceReviewedIntent(identityId = "identity-brian"): RecipientReviewedIntentV1 {
	return {
		version: 1,
		journey: "add_device",
		targetIdentity: { identityId, displayName: "Brian" },
		projects: [],
		excludedProjects: [],
	};
}

function signHeaders(identity: TestIdentity, method: string, url: string, body: string): Record<string, string> {
	const parsed = new URL(url);
	const pathWithQuery = `${parsed.pathname}${parsed.search}`;
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = randomBytes(16).toString("hex");
	const bodyBytes = Buffer.from(body);
	const canonical = buildCanonicalRequest(method, pathWithQuery, timestamp, nonce, bodyBytes);
	const signature = sign(null, canonical, identity.privateKey).toString("base64");
	return {
		"X-Opencode-Device": identity.deviceId,
		"X-Opencode-Timestamp": timestamp,
		"X-Opencode-Nonce": nonce,
		"X-Opencode-Signature": `${SIGNATURE_VERSION}:${signature}`,
	};
}

const ADMIN_HEADERS = { "X-Codemem-Coordinator-Admin": "test-secret" };

function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
	return exports.default.fetch(`https://example.com${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

const PROJECT_OPERATION_ID = `share_${"a".repeat(40)}`;
const PROJECT_INTENT = [
	{
		canonical_identity: "git:https://example.test/codemem",
		display_name: "codemem",
		existing_memory_count: 3,
	},
];

/** A Project invitation that an earlier version created, before the routes refused them. */
async function storedProjectInvitation(inviterDeviceId: string) {
	const store = new D1CoordinatorStore(env.COORDINATOR_DB);
	await store.createGroup("g1", "Team Alpha");
	const { token } = await store.createInvite({
		groupId: "g1",
		policy: "auto_admit",
		expiresAt: "2099-01-01T00:00:00Z",
		operationId: PROJECT_OPERATION_ID,
		reviewedProjectSetDigest: acceptedProjectIntentDigest(PROJECT_INTENT),
		inviterActorId: "actor-adam",
		inviterDisplayName: "Adam",
		inviterDeviceId,
		pendingPersonId: "pending-brian",
		projectSummaries: [{ display_name: "codemem", existing_memory_count: 3 }],
		projectIntent: PROJECT_INTENT,
	});
	return { store, token };
}

/** What a device sends to accept the stored Project invitation. */
function projectJoinRequest(token: string, joiner: TestIdentity) {
	return {
		token,
		operation_id: PROJECT_OPERATION_ID,
		device_id: joiner.deviceId,
		public_key: joiner.publicKey,
		fingerprint: joiner.fingerprint,
		recipient_actor_id: "actor-brian",
		recipient_display_name: "Brian",
		device_display_name: "Brian's Test Mac",
	};
}

/** The same acceptance as the route hands it to the store. */
function projectAcceptance(token: string, joiner: TestIdentity) {
	return {
		token,
		operationId: PROJECT_OPERATION_ID,
		deviceId: joiner.deviceId,
		publicKey: joiner.publicKey,
		fingerprint: joiner.fingerprint,
		recipientActorId: "actor-brian",
		recipientDisplayName: "Brian",
		deviceDisplayName: "Brian's Test Mac",
		now: new Date().toISOString(),
	};
}

/** Every row that creating or accepting an invitation can write. */
function invitationRows() {
	return Promise.all(
		[
			"groups",
			"coordinator_invites",
			"coordinator_join_requests",
			"coordinator_bootstrap_grants",
			"enrolled_devices",
		].map(async (table) =>
			(await env.COORDINATOR_DB.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results,
		),
	);
}

async function expectProjectSharesPaused(send: () => Promise<Response>) {
	const before = await invitationRows();
	const response = await send();
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual(PROJECT_SHARES_PAUSED_REFUSAL);
	expect(await invitationRows()).toEqual(before);
}

	describe("workers vitest + local D1 validation", () => {
	afterEach(async () => {
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_bootstrap_grants").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_scope_membership_effect_receipts").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_scope_membership_audit_log").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_scope_memberships").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_scopes").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_join_requests").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM coordinator_invites").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM request_nonces").run();
		await env.COORDINATOR_DB.prepare("DELETE FROM presence_records").run();
		await resetEnrollments(env.COORDINATOR_DB);
		await env.COORDINATOR_DB.prepare("DELETE FROM groups").run();
	});

	it("exercises invite, join approval, signed presence, peer lookup, and nonce replay", async () => {
		const inviter = createIdentity();
		const joiner = createIdentity();
		const peer = createIdentity();

		await env.COORDINATOR_DB.prepare(
			"INSERT INTO groups (group_id, display_name, created_at) VALUES (?, ?, ?)",
		)
			.bind("g1", "Team Alpha", "2026-03-28T00:00:00Z")
			.run();

		const enrollPeer = await exports.default.fetch("https://example.com/v1/admin/devices", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				group_id: "g1",
				device_id: peer.deviceId,
				fingerprint: peer.fingerprint,
				public_key: peer.publicKey,
				display_name: "Peer Device",
			}),
		});
		expect(enrollPeer.status).toBe(200);

		const inviteRes = await exports.default.fetch("https://example.com/v1/admin/invites", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				group_id: "g1",
				policy: "approval_required",
				expires_at: "2099-01-01T00:00:00Z",
				coordinator_url: "https://example.com",
			}),
		});
		expect(inviteRes.status).toBe(200);
		const inviteJson = (await inviteRes.json()) as { payload: InvitePayload };

		const joinRes = await exports.default.fetch("https://example.com/v1/join", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: inviteJson.payload.token,
				device_id: joiner.deviceId,
				public_key: joiner.publicKey,
				fingerprint: joiner.fingerprint,
				display_name: "Joiner Device",
			}),
		});
		expect(joinRes.status).toBe(200);
		const joinJson = (await joinRes.json()) as { request_id: string; status: string };
		expect(joinJson.status).toBe("pending");

		const approveRes = await exports.default.fetch("https://example.com/v1/admin/join-requests/approve", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({ request_id: joinJson.request_id, reviewed_by: inviter.deviceId }),
		});
		expect(approveRes.status).toBe(200);

		const peerPresenceBody = JSON.stringify({
			group_id: "g1",
			fingerprint: peer.fingerprint,
			addresses: ["http://10.0.0.5:7337"],
			ttl_s: 180,
		});
		const peerPresenceRes = await exports.default.fetch("https://example.com/v1/presence", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...signHeaders(peer, "POST", "https://example.com/v1/presence", peerPresenceBody),
			},
			body: peerPresenceBody,
		});
		expect(peerPresenceRes.status).toBe(200);

		const joinerPresenceBody = JSON.stringify({
			group_id: "g1",
			fingerprint: joiner.fingerprint,
			addresses: ["http://10.0.0.6:7337"],
			ttl_s: 180,
		});
		const joinerPresenceInit = {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...signHeaders(joiner, "POST", "https://example.com/v1/presence", joinerPresenceBody),
			},
			body: joinerPresenceBody,
		};
		const joinerPresenceRes = await exports.default.fetch("https://example.com/v1/presence", joinerPresenceInit);
		expect(joinerPresenceRes.status).toBe(200);

		const peersRes = await exports.default.fetch("https://example.com/v1/peers?group_id=g1", {
			method: "GET",
			headers: signHeaders(joiner, "GET", "https://example.com/v1/peers?group_id=g1", ""),
		});
		expect(peersRes.status).toBe(200);
		const peersJson = (await peersRes.json()) as { items: CoordinatorPeerRecord[] };
		expect(peersJson.items).toEqual([
			expect.objectContaining({
				device_id: peer.deviceId,
				fingerprint: peer.fingerprint,
				stale: false,
				addresses: ["http://10.0.0.5:7337"],
			}),
		]);

		const replayRes = await exports.default.fetch("https://example.com/v1/presence", joinerPresenceInit);
		expect(replayRes.status).toBe(401);
		expect(await replayRes.json()).toEqual({ error: "nonce_replay" });
	});

	it("refuses paused project invites without changes while preserving legacy join behavior after migration 0008", async () => {
		const projectInviter = createIdentity();
		const projectJoiner = createIdentity();
		const legacyJoiner = createIdentity();
		const { token } = await storedProjectInvitation(projectInviter.deviceId);
		const projectInviteBody = {
			group_id: "g1",
			policy: "auto_admit",
			expires_at: "2099-01-01T00:00:00Z",
			coordinator_url: "https://example.com",
			operation_id: PROJECT_OPERATION_ID,
			reviewed_project_set_digest: acceptedProjectIntentDigest(PROJECT_INTENT),
			inviter_actor_id: "actor-adam",
			inviter_display_name: "Adam",
			inviter_device_id: projectInviter.deviceId,
			pending_person_id: "pending-brian",
			project_summaries: [{ display_name: "codemem", existing_memory_count: 3 }],
			project_intent: PROJECT_INTENT,
		};

		// A new invitation, and a repeat of the request that created the stored one.
		for (const operation_id of [`share_${"b".repeat(40)}`, PROJECT_OPERATION_ID]) {
			await expectProjectSharesPaused(() =>
				postJson("/v1/admin/invites", { ...projectInviteBody, operation_id }, ADMIN_HEADERS),
			);
		}
		await expectProjectSharesPaused(() => postJson("/v1/invites/inspect", { token }));
		await expectProjectSharesPaused(() =>
			exports.default.fetch(
				`https://example.com/v1/admin/project-invites/${PROJECT_OPERATION_ID}?group_id=g1`,
				{ headers: ADMIN_HEADERS },
			),
		);
		const joinRequest = projectJoinRequest(token, projectJoiner);
		await expectProjectSharesPaused(() => postJson("/v1/join", joinRequest));
		await expectProjectSharesPaused(() =>
			postJson("/v1/join", { ...joinRequest, projects: [{ canonical_identity: "attacker-controlled" }] }),
		);

		// A key that doesn't match its fingerprint is refused before the invitation is read.
		const before = await invitationRows();
		const mismatch = await postJson("/v1/join", {
			...joinRequest,
			fingerprint: legacyJoiner.fingerprint,
		});
		expect(mismatch.status).toBe(400);
		expect(await mismatch.json()).toEqual({ error: "fingerprint_mismatch" });
		expect(await invitationRows()).toEqual(before);

		const legacyInviteResponse = await postJson(
			"/v1/admin/invites",
			{
				group_id: "g1",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				coordinator_url: "https://example.com",
			},
			ADMIN_HEADERS,
		);
		expect(legacyInviteResponse.status).toBe(200);
		const legacyInvite = (await legacyInviteResponse.json()) as { payload: InvitePayload };
		const legacyJoinResponse = await postJson("/v1/join", {
			token: legacyInvite.payload.token,
			device_id: legacyJoiner.deviceId,
			public_key: legacyJoiner.publicKey,
			fingerprint: legacyJoiner.fingerprint,
		});
		expect(legacyJoinResponse.status).toBe(200);
		expect(await legacyJoinResponse.json()).toMatchObject({ status: "enrolled" });
	});

	it("grants a stored project acceptance once in D1, and never through the paused routes", async () => {
		const projectInviter = createIdentity();
		const projectJoiner = createIdentity();
		const { store, token } = await storedProjectInvitation(projectInviter.deviceId);
		await expect(
			env.COORDINATOR_DB.prepare(
				`INSERT INTO coordinator_invites(
					invite_id, group_id, token, policy, expires_at, created_at, operation_id,
					reviewed_project_set_digest
				 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
				.bind(
					"duplicate-operation",
					"g1",
					"duplicate-token",
					"auto_admit",
					"2099-01-01T00:00:00Z",
					"2026-03-28T00:00:00Z",
					PROJECT_OPERATION_ID,
					acceptedProjectIntentDigest(PROJECT_INTENT),
				)
				.run(),
		).rejects.toThrow(/UNIQUE constraint failed: coordinator_invites\.operation_id/u);

		// An earlier version accepted the invitation before the inviter's device was enrolled.
		const acceptance = projectAcceptance(token, projectJoiner);
		expect(await store.consumeProjectInvite(acceptance)).toMatchObject({
			status: "accepted",
			invite: { operation_id: PROJECT_OPERATION_ID, trust_state: "pending_inviter_device" },
			bootstrap_grant: null,
		});
		const inviterEnrollment = await postJson(
			"/v1/admin/devices",
			{
				group_id: "g1",
				device_id: projectInviter.deviceId,
				public_key: projectInviter.publicKey,
				fingerprint: projectInviter.fingerprint,
				display_name: "Adam's Mac",
			},
			ADMIN_HEADERS,
		);
		expect(inviterEnrollment.status).toBe(200);

		// Repeating that acceptance would now create the grant, so the pause refuses the repeat too.
		await expectProjectSharesPaused(() =>
			postJson("/v1/join", projectJoinRequest(token, projectJoiner)),
		);
		expect(await store.listBootstrapGrants("g1")).toEqual([]);

		// The D1 statements behind the route still create it exactly once.
		for (let repeat = 0; repeat < 2; repeat += 1) {
			expect(await store.consumeProjectInvite(acceptance)).toMatchObject({
				status: "existing",
				invite: { trust_state: "bootstrap_grant_created" },
				bootstrap_grant: { grant_id: expect.any(String) },
				seed_enrollment: {
					device_id: projectInviter.deviceId,
					public_key: projectInviter.publicKey,
					fingerprint: projectInviter.fingerprint,
				},
			});
		}
		expect(await store.listBootstrapGrants("g1")).toMatchObject([
			{ seed_device_id: projectInviter.deviceId, worker_device_id: projectJoiner.deviceId },
		]);
		await expect(
			store.consumeProjectInvite(projectAcceptance(token, createIdentity())),
		).rejects.toThrow(/^invite_already_bound$/u);
		expect(
			await env.COORDINATOR_DB.prepare(
				`SELECT token, token_digest, bound_device_id, recipient_actor_id, project_intent_json
				 FROM coordinator_invites WHERE operation_id = ?`,
			)
				.bind(PROJECT_OPERATION_ID)
				.first(),
		).toEqual({
			token: expect.stringMatching(/^consumed:/),
			token_digest: expect.any(String),
			bound_device_id: projectJoiner.deviceId,
			recipient_actor_id: "actor-brian",
			project_intent_json: JSON.stringify(PROJECT_INTENT),
		});
	});

	it("manages Sharing domain metadata and explicit memberships through worker admin routes", async () => {
		await env.COORDINATOR_DB.prepare(
			"INSERT INTO groups (group_id, display_name, created_at) VALUES (?, ?, ?)",
		)
			.bind("g1", "Team Alpha", "2026-03-28T00:00:00Z")
			.run();

		const device = createIdentity();
		const observer = createIdentity();
		const adminHeaders = {
			"content-type": "application/json",
			"X-Codemem-Coordinator-Admin": "test-secret",
			"X-Codemem-Coordinator-Admin-Actor": "admin-worker",
		};

		const enrollRes = await exports.default.fetch("https://example.com/v1/admin/devices", {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				group_id: "g1",
				device_id: device.deviceId,
				fingerprint: device.fingerprint,
				public_key: device.publicKey,
				display_name: "Laptop",
			}),
		});
		expect(enrollRes.status).toBe(200);
		const enrollObserverRes = await exports.default.fetch("https://example.com/v1/admin/devices", {
			method: "POST",
			headers: adminHeaders,
			body: JSON.stringify({
				group_id: "g1",
				device_id: observer.deviceId,
				fingerprint: observer.fingerprint,
				public_key: observer.publicKey,
				display_name: "Observer Device",
			}),
		});
		expect(enrollObserverRes.status).toBe(200);

		const createScopeRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes",
			{
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({
					scope_id: "scope-a",
					label: "Scope A",
					membership_epoch: 1,
					memory_payload: { must_not_matter: true },
				}),
			},
		);
		expect(createScopeRes.status).toBe(201);
		expect(await createScopeRes.json()).toMatchObject({
			ok: true,
			scope: { scope_id: "scope-a", group_id: "g1", label: "Scope A" },
		});

		const listScopesRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(listScopesRes.status).toBe(200);
		const scopesJson = (await listScopesRes.json()) as { items: Array<Record<string, unknown>> };
		expect(scopesJson.items).toEqual([
			expect.objectContaining({ scope_id: "scope-a", label: "Scope A" }),
		]);

		const updateScopeRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a",
			{
				method: "PATCH",
				headers: adminHeaders,
				body: JSON.stringify({ label: "Renamed Scope", membership_epoch: 2 }),
			},
		);
		expect(updateScopeRes.status).toBe(200);
		expect(await updateScopeRes.json()).toMatchObject({
			scope: { scope_id: "scope-a", label: "Renamed Scope", membership_epoch: 2 },
		});

		const initialMembersRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(initialMembersRes.status).toBe(200);
		expect(await initialMembersRes.json()).toMatchObject({ items: [] });

		const grantRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members",
			{
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({
					effect_id: "worker:scope-a:grant:device",
					device_id: device.deviceId,
					role: "reader",
					membership_epoch: 3,
					memory_items: [{ id: 1 }],
				}),
			},
		);
		expect(grantRes.status).toBe(201);
		expect(await grantRes.json()).toMatchObject({
			membership: {
				scope_id: "scope-a",
				group_id: "g1",
				device_id: device.deviceId,
				status: "active",
			},
		});

		const activeMembersRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(activeMembersRes.status).toBe(200);
		const activeMembersJson = (await activeMembersRes.json()) as {
			items: Array<Record<string, unknown>>;
		};
		expect(activeMembersJson.items).toEqual([
			expect.objectContaining({ device_id: device.deviceId, status: "active" }),
		]);

		const revokeRes = await exports.default.fetch(
			`https://example.com/v1/admin/groups/g1/scopes/scope-a/members/${encodeURIComponent(device.deviceId)}/revoke`,
			{
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({
					effect_id: "worker:scope-a:revoke:device",
					membership_epoch: 4,
					memory_payload: { id: 1 },
				}),
			},
		);
		expect(revokeRes.status).toBe(200);
		expect(await revokeRes.json()).toMatchObject({
			ok: true,
			scope_id: "scope-a",
			device_id: device.deviceId,
		});

		const revokedDevicePresenceBody = JSON.stringify({
			group_id: "g1",
			fingerprint: device.fingerprint,
			addresses: ["http://10.0.0.7:7337"],
			ttl_s: 180,
		});
		const revokedDevicePresenceRes = await exports.default.fetch("https://example.com/v1/presence", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...signHeaders(
					device,
					"POST",
					"https://example.com/v1/presence",
					revokedDevicePresenceBody,
				),
			},
			body: revokedDevicePresenceBody,
		});
		expect(revokedDevicePresenceRes.status).toBe(200);

		const peersAfterRevokeRes = await exports.default.fetch(
			"https://example.com/v1/peers?group_id=g1",
			{
				method: "GET",
				headers: signHeaders(observer, "GET", "https://example.com/v1/peers?group_id=g1", ""),
			},
		);
		expect(peersAfterRevokeRes.status).toBe(200);
		const peersAfterRevokeJson = (await peersAfterRevokeRes.json()) as {
			items: CoordinatorPeerRecord[];
		};
		expect(peersAfterRevokeJson.items).toEqual([
			expect.objectContaining({
				device_id: device.deviceId,
				fingerprint: device.fingerprint,
				stale: false,
				addresses: ["http://10.0.0.7:7337"],
			}),
		]);

		const activeMembersAfterRevokeRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(activeMembersAfterRevokeRes.status).toBe(200);
		expect(await activeMembersAfterRevokeRes.json()).toMatchObject({ items: [] });

		const revokedMembersRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members?include_revoked=1",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(revokedMembersRes.status).toBe(200);
		const revokedMembersJson = (await revokedMembersRes.json()) as {
			items: Array<Record<string, unknown>>;
		};
		expect(revokedMembersJson.items).toEqual([
			expect.objectContaining({ device_id: device.deviceId, status: "revoked" }),
		]);

		const auditRows = await env.COORDINATOR_DB.prepare(
			`SELECT effect_id, action, scope_id, device_id, status, membership_epoch,
				previous_status, previous_membership_epoch, actor_type, actor_id
			 FROM coordinator_scope_membership_audit_log
			 WHERE scope_id = ?
			 ORDER BY event_id ASC`,
		)
			.bind("scope-a")
			.all<Record<string, unknown>>();
		expect(auditRows.results).toEqual([
			expect.objectContaining({
				effect_id: "worker:scope-a:grant:device",
				action: "grant",
				scope_id: "scope-a",
				device_id: device.deviceId,
				status: "active",
				membership_epoch: 3,
				previous_status: null,
				previous_membership_epoch: null,
				actor_type: "admin",
				actor_id: "admin-worker",
			}),
			expect.objectContaining({
				effect_id: "worker:scope-a:revoke:device",
				action: "revoke",
				scope_id: "scope-a",
				device_id: device.deviceId,
				status: "revoked",
				membership_epoch: 4,
				previous_status: "active",
				previous_membership_epoch: 3,
				actor_type: "admin",
				actor_id: "admin-worker",
			}),
		]);

		const dataPlaneRes = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/scope-a/members/device-1/memories",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		expect(dataPlaneRes.status).toBe(404);
	});

	it("reuses a managed project boundary and grants only the explicit bounded device set", async () => {
		await env.COORDINATOR_DB.prepare(
			"INSERT INTO groups (group_id, display_name, created_at) VALUES ('g1', 'Team', ?)",
		)
			.bind("2026-07-20T00:00:00Z")
			.run();
		const devices = [createIdentity(), createIdentity(), createIdentity(), createIdentity()];
		for (const [index, device] of devices.entries()) {
			const enrolled = await exports.default.fetch("https://example.com/v1/admin/devices", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
				},
				body: JSON.stringify({
					group_id: "g1",
					device_id: device.deviceId,
					fingerprint: device.fingerprint,
					public_key: device.publicKey,
					display_name: `Device ${index + 1}`,
				}),
			});
			expect(enrolled.status).toBe(200);
		}
		const scopeBody = JSON.stringify({
			scope_id: "managed-project:deterministic",
			label: "api",
			kind: "managed_project",
			authority_type: "coordinator",
			membership_epoch: 1,
		});
		const create = () =>
			exports.default.fetch("https://example.com/v1/admin/groups/g1/scopes", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
				},
				body: scopeBody,
			});
		expect((await create()).status).toBe(201);
		// Duplicate create may report conflict; the durable boundary remains unique
		// and is safely recoverable by re-reading it.
		expect([200, 400, 409]).toContain((await create()).status);
		const scopes = await exports.default.fetch("https://example.com/v1/admin/groups/g1/scopes", {
			headers: { "X-Codemem-Coordinator-Admin": "test-secret" },
		});
		const scopesPayload = (await scopes.json()) as { items: Array<{ scope_id: string }> };
		expect(
			scopesPayload.items.filter((scope) => scope.scope_id === "managed-project:deterministic"),
		).toHaveLength(1);
		const reviewed = devices.slice(0, 3);
		for (const device of reviewed) {
			const grant = () =>
				exports.default.fetch(
					"https://example.com/v1/admin/groups/g1/scopes/managed-project%3Adeterministic/members",
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							"X-Codemem-Coordinator-Admin": "test-secret",
						},
						body: JSON.stringify({
							effect_id: `worker:managed-project:grant:${device.deviceId}:1`,
							device_id: device.deviceId,
							role: "member",
							membership_epoch: 1,
						}),
					},
				);
			expect((await grant()).status).toBe(201);
			expect((await grant()).status).toBe(201);
		}
		const conflictingEffect = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/managed-project%3Adeterministic/members",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"X-Codemem-Coordinator-Admin": "test-secret",
				},
				body: JSON.stringify({
					effect_id: `worker:managed-project:grant:${reviewed[0]?.deviceId}:1`,
					device_id: reviewed[0]?.deviceId,
					role: "admin",
					membership_epoch: 1,
				}),
			},
		);
		expect(conflictingEffect.status).toBe(409);
		expect(await conflictingEffect.json()).toEqual({ error: "scope_membership_effect_conflict" });
		expect(
			await env.COORDINATOR_DB.prepare(
				"SELECT COUNT(*) AS count FROM coordinator_scope_membership_effect_receipts WHERE scope_id = ?",
			)
				.bind("managed-project:deterministic")
				.first<{ count: number }>(),
		).toEqual({ count: reviewed.length });
		expect(
			await env.COORDINATOR_DB.prepare(
				"SELECT COUNT(*) AS count FROM coordinator_scope_membership_audit_log WHERE scope_id = ?",
			)
				.bind("managed-project:deterministic")
				.first<{ count: number }>(),
		).toEqual({ count: reviewed.length });
		const listed = await exports.default.fetch(
			"https://example.com/v1/admin/groups/g1/scopes/managed-project%3Adeterministic/members",
			{ headers: { "X-Codemem-Coordinator-Admin": "test-secret" } },
		);
		const payload = (await listed.json()) as { items: Array<{ device_id: string }> };
		expect(payload.items.map((item) => item.device_id).sort()).toEqual(
			reviewed.map((device) => device.deviceId).sort(),
		);
		expect(payload.items.some((item) => item.device_id === devices[3]?.deviceId)).toBe(false);
	});

	it("creates signed add-device invitations for the caller's persisted Identity", async () => {
		const device = createIdentity();
		const identityId = "identity-owner";
		const reviewedIntent = addDeviceReviewedIntent(identityId);
		const digest = await recipientReviewedIntentDigest(reviewedIntent);
		await env.COORDINATOR_DB.prepare(
			"INSERT INTO groups (group_id, display_name, created_at) VALUES ('g1', 'Coordinator Team', ?)",
		)
			.bind("2026-07-25T00:00:00Z")
			.run();
		const enrollment = await exports.default.fetch("https://example.com/v1/admin/devices", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Codemem-Coordinator-Admin": "test-secret",
			},
			body: JSON.stringify({
				group_id: "g1",
				device_id: device.deviceId,
				fingerprint: device.fingerprint,
				public_key: device.publicKey,
				display_name: "Owner Device",
			}),
		});
		expect(enrollment.status).toBe(200);
		await env.COORDINATOR_DB.prepare(
			"UPDATE enrolled_devices SET identity_id = ? WHERE group_id = 'g1' AND device_id = ?",
		)
			.bind(identityId, device.deviceId)
			.run();

		const url = "https://example.com/v1/invites/add-device";
		const body = JSON.stringify({
			group_id: "g1",
			expires_at: "2099-01-01T00:00:00Z",
			reviewed_preview_digest: digest,
			reviewed_intent: reviewedIntent,
		});
		const signedRequest = (identity: TestIdentity, requestBody: string) => ({
			method: "POST",
			headers: {
				"content-type": "application/json",
				...signHeaders(identity, "POST", url, requestBody),
			},
			body: requestBody,
		});
		const unknown = createIdentity();
		const unknownResponse = await exports.default.fetch(url, signedRequest(unknown, body));
		expect(unknownResponse.status).toBe(401);
		expect(await unknownResponse.json()).toEqual({ error: "unknown_device" });

		await env.COORDINATOR_DB.prepare(
			"UPDATE enrolled_devices SET identity_id = NULL WHERE group_id = 'g1' AND device_id = ?",
		)
			.bind(device.deviceId)
			.run();
		const unboundResponse = await exports.default.fetch(url, signedRequest(device, body));
		expect(unboundResponse.status).toBe(403);
		expect(await unboundResponse.json()).toEqual({ error: "identity_binding_required" });

		await env.COORDINATOR_DB.prepare(
			"UPDATE enrolled_devices SET identity_id = ?, enabled = 0 WHERE group_id = 'g1' AND device_id = ?",
		)
			.bind(identityId, device.deviceId)
			.run();
		const disabledResponse = await exports.default.fetch(url, signedRequest(device, body));
		expect(disabledResponse.status).toBe(403);
		expect(await disabledResponse.json()).toEqual({ error: "device_disabled" });
		await env.COORDINATOR_DB.prepare(
			"UPDATE enrolled_devices SET enabled = 1 WHERE group_id = 'g1' AND device_id = ?",
		)
			.bind(device.deviceId)
			.run();

		const invalidSignatureRequest = signedRequest(device, body);
		invalidSignatureRequest.headers["X-Opencode-Signature"] = `${SIGNATURE_VERSION}:AAAA`;
		const invalidSignature = await exports.default.fetch(url, invalidSignatureRequest);
		expect(invalidSignature.status).toBe(401);
		expect(await invalidSignature.json()).toEqual({ error: "invalid_signature" });

		const crossIdentityIntent = addDeviceReviewedIntent("identity-other");
		const crossIdentityBody = JSON.stringify({
			group_id: "g1",
			expires_at: "2099-01-01T00:00:00Z",
			reviewed_preview_digest: await recipientReviewedIntentDigest(crossIdentityIntent),
			reviewed_intent: crossIdentityIntent,
		});
		const crossIdentityResponse = await exports.default.fetch(
			url,
			signedRequest(device, crossIdentityBody),
		);
		expect(crossIdentityResponse.status).toBe(409);
		expect(await crossIdentityResponse.json()).toEqual({
			error: "recipient_invite_intent_mismatch",
		});

		const teamIntent = teamReviewedIntent();
		const teamBody = JSON.stringify({
			group_id: "g1",
			expires_at: "2099-01-01T00:00:00Z",
			reviewed_preview_digest: await recipientReviewedIntentDigest(teamIntent),
			reviewed_intent: teamIntent,
		});
		const teamResponse = await exports.default.fetch(url, signedRequest(device, teamBody));
		expect(teamResponse.status).toBe(409);
		expect(await teamResponse.json()).toEqual({ error: "recipient_invite_intent_mismatch" });

		const kindFieldBody = JSON.stringify({
			...JSON.parse(body),
			invite_kind: "team_member",
		});
		const kindFieldResponse = await exports.default.fetch(
			url,
			signedRequest(device, kindFieldBody),
		);
		expect(kindFieldResponse.status).toBe(400);
		expect(await kindFieldResponse.json()).toEqual({
			error: "unexpected_add_device_invite_fields",
		});

		const successfulRequest = signedRequest(device, body);
		const response = await exports.default.fetch(url, successfulRequest);

		expect(response.status).toBe(200);
		const result = (await response.json()) as { payload: InvitePayload };
		expect(result.payload).toMatchObject({
			kind: "add_device",
			coordinator_url: "https://example.com",
			group_id: "g1",
			policy: "auto_admit",
			target_identity_id: identityId,
			reviewed_preview_digest: digest,
		});
		const replay = await exports.default.fetch(url, successfulRequest);
		expect(replay.status).toBe(401);
		expect(await replay.json()).toEqual({ error: "nonce_replay" });
		expect(
			await env.COORDINATOR_DB.prepare(
				`SELECT invite_kind, target_identity_id, created_by, policy
				 FROM coordinator_invites WHERE token_digest IS NOT NULL`,
			).first(),
		).toEqual({
			invite_kind: "add_device",
			target_identity_id: identityId,
			created_by: identityId,
			policy: "auto_admit",
		});
	});

	it("persists explicit Team and add-device invitation bindings without mutating coordinator memberships", async () => {
		const device = createIdentity();
		const otherDevice = createIdentity();
		const teamIntent = teamReviewedIntent();
		const teamDigest = await recipientReviewedIntentDigest(teamIntent);
		const adminHeaders = {
			"content-type": "application/json",
			"X-Codemem-Coordinator-Admin": "test-secret",
		};
		await env.COORDINATOR_DB.prepare(
			"INSERT INTO groups (group_id, display_name, created_at) VALUES ('g1', 'Coordinator Team', ?)",
		)
			.bind("2026-07-21T00:00:00Z")
			.run();
		const createInvite = async (body: Record<string, unknown>) => {
			const response = await exports.default.fetch("https://example.com/v1/admin/invites", {
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({
					group_id: "g1",
					policy: "auto_admit",
					expires_at: "2099-01-01T00:00:00Z",
					coordinator_url: "https://example.com",
					...body,
				}),
			});
			expect(response.status).toBe(200);
			return (await response.json()) as { payload: InvitePayload };
		};
		const callerAssigned = await exports.default.fetch(
			"https://example.com/v1/admin/invites",
			{
				method: "POST",
				headers: adminHeaders,
				body: JSON.stringify({
					group_id: "g1",
					policy: "auto_admit",
					expires_at: "2099-01-01T00:00:00Z",
					coordinator_url: "https://example.com",
					invite_kind: "team_member",
					policy_team_id: "policy-team-1",
					assigned_identity_id: "identity-owner",
					reviewed_preview_digest: teamDigest,
					reviewed_intent: teamIntent,
				}),
			},
		);
		expect(callerAssigned.status).toBe(400);
		expect(await callerAssigned.json()).toEqual({ error: "assigned_identity_id_forbidden" });

		const team = await createInvite({
			invite_kind: "team_member",
			policy_team_id: "policy-team-1",
			reviewed_preview_digest: teamDigest,
			reviewed_intent: teamIntent,
		});
		expect(team.payload).toMatchObject({
			kind: "team_member",
			policy_team_id: "policy-team-1",
			assigned_identity_id: expect.any(String),
			reviewed_preview_digest: teamDigest,
		});
		const assignedIdentityId = String(team.payload.assigned_identity_id);
		expect(team.payload).not.toHaveProperty("reviewed_intent");
		const inspect = await exports.default.fetch("https://example.com/v1/invites/inspect", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: team.payload.token }),
		});
		expect(await inspect.json()).toMatchObject({
			kind: "team_member",
			policy_team_id: "policy-team-1",
			assigned_identity_id: assignedIdentityId,
			reviewed_preview_digest: teamDigest,
			reviewed_intent: teamIntent,
			bound: false,
		});
		const acceptBody = {
			token: team.payload.token,
			invite_kind: "team_member",
			identity_id: assignedIdentityId,
			device_id: device.deviceId,
			public_key: device.publicKey,
			fingerprint: device.fingerprint,
		};
		const accept = () =>
			exports.default.fetch("https://example.com/v1/join", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(acceptBody),
			});
		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET assigned_identity_id = NULL WHERE token_digest IS NOT NULL AND invite_kind = 'team_member'",
		).run();
		const missingAssignment = await exports.default.fetch(
			"https://example.com/v1/invites/inspect",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ token: team.payload.token }),
			},
		);
		expect(missingAssignment.status).toBe(404);
		expect(await missingAssignment.json()).toEqual({ error: "invite_invalid" });
		const missingAssignmentAcceptance = await accept();
		expect(missingAssignmentAcceptance.status).toBe(404);
		expect(await missingAssignmentAcceptance.json()).toEqual({ error: "invite_invalid" });
		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET assigned_identity_id = ? WHERE token_digest IS NOT NULL AND invite_kind = 'team_member'",
		)
			.bind(assignedIdentityId)
			.run();
		const wrongTeamIdentity = await exports.default.fetch("https://example.com/v1/join", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...acceptBody, identity_id: "identity-owner" }),
		});
		expect(wrongTeamIdentity.status).toBe(409);
		expect(await wrongTeamIdentity.json()).toEqual({ error: "invite_identity_conflict" });
		expect(await (await accept()).json()).toMatchObject({
			status: "accepted",
			reviewed_intent: teamIntent,
		});
		expect(await (await accept()).json()).toMatchObject({
			status: "existing",
			reviewed_intent: teamIntent,
		});
		const changedDevice = await exports.default.fetch("https://example.com/v1/join", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				...acceptBody,
				device_id: otherDevice.deviceId,
				public_key: otherDevice.publicKey,
				fingerprint: otherDevice.fingerprint,
			}),
		});
		expect(changedDevice.status).toBe(409);
		expect(await changedDevice.json()).toEqual({ error: "invite_already_bound" });

		const addDeviceIntent = addDeviceReviewedIntent(assignedIdentityId);
		const addDeviceDigest = await recipientReviewedIntentDigest(addDeviceIntent);
		const addDevice = await createInvite({
			invite_kind: "add_device",
			target_identity_id: assignedIdentityId,
			reviewed_preview_digest: addDeviceDigest,
			reviewed_intent: addDeviceIntent,
		});
		const wrongIdentity = await exports.default.fetch("https://example.com/v1/join", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: addDevice.payload.token,
				invite_kind: "add_device",
				identity_id: "identity-other",
				device_id: otherDevice.deviceId,
				public_key: otherDevice.publicKey,
				fingerprint: otherDevice.fingerprint,
			}),
		});
		expect(wrongIdentity.status).toBe(409);
		expect(await wrongIdentity.json()).toEqual({ error: "invite_identity_conflict" });
		const addDeviceBody = {
			token: addDevice.payload.token,
			invite_kind: "add_device",
			identity_id: assignedIdentityId,
			device_id: otherDevice.deviceId,
			public_key: otherDevice.publicKey,
			fingerprint: otherDevice.fingerprint,
		};
		const acceptAddDevice = () =>
			exports.default.fetch("https://example.com/v1/join", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(addDeviceBody),
			});
		expect(await (await acceptAddDevice()).json()).toMatchObject({
			status: "accepted",
			reviewed_intent: addDeviceIntent,
		});
		expect(await (await acceptAddDevice()).json()).toMatchObject({
			status: "existing",
			reviewed_intent: addDeviceIntent,
		});

		const enrollments = await env.COORDINATOR_DB.prepare(
			`SELECT group_id, device_id, public_key, fingerprint, identity_id, enabled
			 FROM enrolled_devices ORDER BY device_id ASC`,
		).all<Record<string, unknown>>();
		expect(enrollments.results).toEqual(
			[device, otherDevice]
				.toSorted((left, right) => left.deviceId.localeCompare(right.deviceId))
				.map((enrolledDevice) => ({
					group_id: "g1",
					device_id: enrolledDevice.deviceId,
					public_key: enrolledDevice.publicKey,
					fingerprint: enrolledDevice.fingerprint,
					identity_id: assignedIdentityId,
					enabled: 1,
				})),
		);
		expect(
			await env.COORDINATOR_DB.prepare("SELECT COUNT(*) AS count FROM coordinator_scope_memberships")
				.first<{ count: number }>(),
		).toEqual({ count: 0 });

		const storedTeamReview = await env.COORDINATOR_DB.prepare(
			"SELECT reviewed_intent_json, reviewed_preview_digest FROM coordinator_invites WHERE invite_kind = 'team_member'",
		).first<{ reviewed_intent_json: string; reviewed_preview_digest: string }>();
		if (!storedTeamReview) throw new Error("Expected stored Team reviewed intent.");
		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET reviewed_intent_json = ? WHERE invite_kind = 'team_member'",
		)
			.bind('{"invalid":true}')
			.run();
		const unavailable = await exports.default.fetch("https://example.com/v1/invites/inspect", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: team.payload.token }),
		});
		expect(unavailable.status).toBe(409);
		expect(await unavailable.json()).toEqual({ error: "recipient_invite_review_unavailable" });
		const unavailableAcceptance = await accept();
		expect(unavailableAcceptance.status).toBe(409);
		expect(await unavailableAcceptance.json()).toEqual({
			error: "recipient_invite_review_unavailable",
		});
		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET reviewed_intent_json = ?, reviewed_preview_digest = ? WHERE invite_kind = 'team_member'",
		)
			.bind(storedTeamReview.reviewed_intent_json, "f".repeat(64))
			.run();
		const mismatched = await exports.default.fetch("https://example.com/v1/invites/inspect", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: team.payload.token }),
		});
		expect(mismatched.status).toBe(409);
		expect(await mismatched.json()).toEqual({ error: "recipient_invite_intent_mismatch" });
		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET reviewed_preview_digest = ? WHERE invite_kind = 'team_member'",
		)
			.bind(storedTeamReview.reviewed_preview_digest)
			.run();

		await env.COORDINATOR_DB.prepare(
			"UPDATE coordinator_invites SET revoked_at = ? WHERE token_digest IS NOT NULL AND invite_kind = 'team_member'",
		)
			.bind("2026-07-21T01:00:00Z")
			.run();
		expect((await accept()).status).toBe(400);
		await env.COORDINATOR_DB.prepare("UPDATE groups SET archived_at = ? WHERE group_id = 'g1'")
			.bind("2026-07-21T01:00:00Z")
			.run();
		const archived = await exports.default.fetch("https://example.com/v1/invites/inspect", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token: addDevice.payload.token }),
		});
		expect(archived.status).toBe(409);
		expect(await archived.json()).toEqual({ error: "group_archived" });
	});
});
