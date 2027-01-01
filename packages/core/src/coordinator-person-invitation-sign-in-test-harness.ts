/** The device's side of a person invitation sign-in, for tests of both coordinator stores. */
import { generateKeyPairSync, sign } from "node:crypto";
import { expect, vi } from "vitest";
import {
	encodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	type PersonSignInStore,
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import {
	PERSON_INVITATION_SEED,
	type PersonInvitationQuery,
	signInsOf,
} from "./coordinator-person-invitation-schema-test-harness.js";
import { personSignInProofMessage } from "./coordinator-person-invitation-sign-in.js";
import { TeamMemberRemovalOperations } from "./coordinator-team-member-removals.js";

export interface Setup {
	storeFactory(): PersonSignInStore;
	query: PersonInvitationQuery;
}

/**
 * A removal that cancels no invitation: one from an older release, or one that couldn't check them.
 * Approval has to refuse the invitation by itself then.
 */
export async function removeWithoutCancelling(
	{ storeFactory }: Setup,
	member: { groupId: string; teamId: string; identityId: string },
) {
	const store = storeFactory();
	try {
		if (!store.personInvitations) throw new Error("The store has no person invitations");
		const { backend } = store.personInvitations.storage();
		return await new TeamMemberRemovalOperations(backend).recordTeamMemberRemoval(member);
	} finally {
		await store.close();
	}
}
export type App = Awaited<ReturnType<typeof personSignInApp>>;

/** Tables that would give an account or a device access. A claim may write none of them. */
const AUTHORITY_TABLES = [
	"coordinator_auth_account_links",
	"coordinator_auth_account_profiles",
	"coordinator_auth_sessions",
	"coordinator_auth_browser_transactions",
	"coordinator_device_ownership_bindings",
	"coordinator_identity_group_grants",
	"coordinator_scope_memberships",
	"coordinator_invites",
	"coordinator_join_requests",
	"enrolled_devices",
];

export function newDevice(id: string) {
	const keys = generateKeyPairSync("ed25519");
	const raw = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
	const field = (value: Buffer) => {
		const length = Buffer.alloc(4);
		length.writeUInt32BE(value.length);
		return Buffer.concat([length, value]);
	};
	const blob = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]);
	return {
		id,
		publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
		privateKey: keys.privateKey,
		sign: (message: string | Uint8Array) => {
			const bytes = typeof message === "string" ? Buffer.from(message) : message;
			return sign(null, bytes, keys.privateKey).toString("base64url");
		},
	};
}
export type Device = ReturnType<typeof newDevice>;

export async function deviceStart(
	t: App,
	token: string,
	device: Device,
	changes: { body?: object; signed?: object; origin?: string } = {},
) {
	const code = crypto.getRandomValues(new Uint8Array(32));
	const fields = {
		token,
		deviceId: device.id,
		publicKey: device.publicKey,
		deviceDisplayName: "Laptop",
		browserStartHash: await hashCoordinatorAuthProofBytes32(code),
		timestampMs: Date.now(),
	};
	const message = personSignInProofMessage({
		...fields,
		origin: SIGN_IN_ORIGIN,
		keyId: (await ed25519KeyId(device.publicKey)) ?? "",
		...changes.signed,
	});
	const body = JSON.stringify({
		version: 1,
		token,
		device_id: device.id,
		public_key: device.publicKey,
		device_display_name: fields.deviceDisplayName,
		browser_start_hash: fields.browserStartHash,
		timestamp_ms: fields.timestampMs,
		signature: device.sign(message),
		...changes.body,
	});
	const send = (to: App = t) =>
		to.app.request(`${changes.origin ?? SIGN_IN_ORIGIN}/v1/person-invitations/sign-ins`, {
			method: "POST",
			body,
		});
	const response = await send();
	const answer = (await response.json()) as { sign_in_id?: string; error?: string };
	return { status: response.status, answer, code: encodeCoordinatorAuthProof32(code), send };
}

export async function admin(t: App, path: string, body: object) {
	const response = await t.app.request(`${SIGN_IN_ORIGIN}/v1/admin/person-invitations${path}`, {
		method: "POST",
		headers: { "X-Codemem-Coordinator-Admin": t.secret },
		body: JSON.stringify({ version: 1, group_id: "adopted", ...body }),
	});
	expect(response.status).toBe(200);
	return (await response.json()) as { invitation: { invitation_id: string }; link: string };
}

export async function invite(
	t: App,
	lifetimeMs = 3_600_000,
	destination = { kind: "team", id: "team-adopted" },
) {
	const { invitation, link } = await admin(t, "", {
		destination_kind: destination.kind,
		destination_id: destination.id,
		intended_email: "person@example.test",
		expires_at: new Date(Date.now() + lifetimeMs).toISOString(),
	});
	return { id: invitation.invitation_id, token: new URL(link).hash.slice(1) };
}

export const row = async (query: PersonInvitationQuery, id: string) =>
	(await query(`SELECT * FROM coordinator_person_invitations WHERE invitation_id = '${id}'`))[0];

export const authority = (query: PersonInvitationQuery) =>
	Promise.all(AUTHORITY_TABLES.map((table) => query(`SELECT * FROM ${table}`)));

async function checkDeviceStart(t: App, query: PersonInvitationQuery) {
	const { id, token } = await invite(t);
	const device = newDevice("device-start");
	const refusals = [
		[404, { signed: { deviceId: "another" } }],
		[404, { body: { public_key: newDevice("x").publicKey } }],
		[404, { body: { token: "unknown" }, signed: { token: "unknown" } }],
		[404, { origin: "https://attacker.example.test" }],
		[400, { body: { version: 2 } }],
		[400, { body: { intended_email: "person@example.test" } }],
		[400, { body: { timestamp_ms: Date.now() - 3_600_000 } }],
	] as const;
	for (const [status, changes] of refusals) {
		t.client.id += 1;
		expect((await deviceStart(t, token, device, changes)).status).toBe(status);
	}
	expect(await signInsOf(query, id)).toEqual([]);
	const first = await deviceStart(t, token, device);
	expect(Object.keys(first.answer).sort()).toEqual(["expires_at_ms", "sign_in_id", "version"]);
	expect(await (await first.send()).json()).toEqual(first.answer);
	expect(await signInsOf(query, id)).toHaveLength(1);
	const statuses: number[] = [];
	for (let attempt = 0; attempt < 9; attempt += 1) {
		t.client.id += 1;
		statuses.push((await deviceStart(t, token, device)).status);
	}
	expect(statuses).toEqual([...Array(7).fill(200), 404, 404]);
	expect(await signInsOf(query, id)).toHaveLength(8);
}

/** A cancelled or expired link starts nothing, and only unfinished sign-ins hold a place. */
async function checkUnusable(t: App, query: PersonInvitationQuery) {
	const device = newDevice("device-unusable");
	const cancelled = await invite(t);
	await admin(t, "/cancel", { invitation_id: cancelled.id });
	expect((await deviceStart(t, cancelled.token, device)).status).toBe(404);

	const expiring = await invite(t, 60_000);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(Date.now() + 120_000));
		expect((await deviceStart(t, expiring.token, device)).status).toBe(404);
	} finally {
		vi.useRealTimers();
	}

	const full = await invite(t);
	for (let attempt = 0; attempt < 8; attempt += 1) {
		t.client.id += 1;
		expect((await deviceStart(t, full.token, device)).status).toBe(200);
	}
	expect((await deviceStart(t, full.token, device)).status).toBe(404);
	await query(`UPDATE coordinator_person_invitation_sign_ins SET state = 'consumed'
 WHERE invitation_id = '${full.id}'`);
	expect((await deviceStart(t, full.token, device)).status).toBe(200);
}

/** An exact repeat returns the sign-in only while it could still be started as it was. */
async function checkRetries({ storeFactory, query }: Setup, t: App) {
	const device = newDevice("device-retry");
	const { id, token } = await invite(t);
	t.client.id += 1;
	const first = await deviceStart(t, token, device);
	const rows = () =>
		query(`SELECT * FROM coordinator_person_invitation_sign_ins WHERE invitation_id = '${id}'`);
	const retry = async (to: App = t) => (await first.send(to)).status;
	const refusedWithoutWriting = async (name: string, to: App = t) => {
		const before = await rows();
		expect.soft(await retry(to), name).toBe(404);
		expect.soft(await rows(), name).toEqual(before);
	};
	expect(await retry()).toBe(200);

	await query("UPDATE groups SET archived_at = 'then' WHERE group_id = 'adopted'");
	await refusedWithoutWriting("archived destination");
	await query("UPDATE groups SET archived_at = NULL WHERE group_id = 'adopted'");
	expect(await retry()).toBe(200);

	const changes = [
		{ revision: "b".repeat(64) },
		{ redirectUri: `${SIGN_IN_ORIGIN}/auth/other-callback` },
		{ coordinatorId: "another-coordinator" },
	];
	for (const change of changes)
		await refusedWithoutWriting(
			Object.keys(change).join(),
			await personSignInApp(storeFactory, change),
		);

	const stored = `UPDATE coordinator_person_invitation_sign_ins SET`;
	await query(`${stored} issuer = 'https://issuer.example.test' WHERE invitation_id = '${id}'`);
	await refusedWithoutWriting("issuer");
	await query(`${stored} issuer = 'https://accounts.google.com' WHERE invitation_id = '${id}'`);
	expect(await retry()).toBe(200);
	await query(`${stored} state = 'expired' WHERE invitation_id = '${id}'`);
	await refusedWithoutWriting("expired");
	await query(`${stored} state = 'consumed' WHERE invitation_id = '${id}'`);
	await refusedWithoutWriting("consumed");
}

export async function checkPersonSignInStarts({ storeFactory, query }: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await query(sql);
	const t = await personSignInApp(storeFactory);
	const before = await authority(query);
	await checkDeviceStart(t, query);
	await checkUnusable(t, query);
	await checkRetries({ storeFactory, query }, t);
	expect(await authority(query)).toEqual(before);
}
