/** Which invitations can be evidence for an approval, on both coordinator stores. */
import { expect, vi } from "vitest";
import {
	personSignInApp,
	SIGN_IN_ORIGIN,
} from "./coordinator-person-invitation-app-test-harness.js";
import { readPersonApprovalEvidence } from "./coordinator-person-invitation-approval.js";
import {
	finish,
	REFUSED,
	toProvider,
	WAITING,
} from "./coordinator-person-invitation-claim-test-harness.js";
import { readClaimedPersonDevice } from "./coordinator-person-invitation-device.js";
import {
	PERSON_INVITATION_SEED,
	signInsOf,
} from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type App,
	type Device,
	deviceStart,
	invite,
	newDevice,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const TABLE = "coordinator_person_invitations";
const DESTINATION = {
	groupId: "adopted",
	destinationKind: "team" as const,
	destinationId: "team-adopted",
};

async function withStore<T>(setup: Setup, use: (store: ReturnType<Setup["storeFactory"]>) => T) {
	const store = setup.storeFactory();
	try {
		return await use(store);
	} finally {
		await store.close();
	}
}

const operationsOf = (store: ReturnType<Setup["storeFactory"]>) => {
	if (!store.personInvitations) throw new Error("The store has no person invitations");
	return store.personInvitations;
};

const evidence = (setup: Setup, invitationId: string, changes: object = {}) =>
	withStore(setup, (store) =>
		readPersonApprovalEvidence(operationsOf(store), { ...DESTINATION, invitationId, ...changes }),
	);

const shown = (setup: Setup, id: string) =>
	withStore(setup, (store) => readClaimedPersonDevice(operationsOf(store), "adopted", id));

/** The column is pinned, so a row that this build didn't issue needs its guard taken off. */
async function setStorageVersion({ query }: Setup, id: string, version: number) {
	const guard = `${TABLE}_forward_only`;
	const [stored] = await query(`SELECT sql FROM sqlite_schema WHERE name = '${guard}'`);
	await query(`DROP TRIGGER ${guard}`);
	await query(`UPDATE ${TABLE} SET version = ${version} WHERE invitation_id = '${id}'`);
	await query(String(stored?.sql));
}

async function claim(t: App, token: string, device: Device) {
	expect(await finish(t, await toProvider(t, token, device), {})).toMatchObject(WAITING);
}

async function send(t: App, path: string, body?: object) {
	const response = await t.app.request(`${SIGN_IN_ORIGIN}${path}`, {
		method: body ? "POST" : "GET",
		headers: { "X-Codemem-Coordinator-Admin": t.secret },
		body: body ? JSON.stringify({ version: 1, ...body }) : undefined,
	});
	return { status: response.status, body: await response.text() };
}
const ADMIN = "/v1/admin/person-invitations";
const list = (t: App) => send(t, `${ADMIN}?version=1&group_id=adopted`);
const act = (t: App, action: "copy" | "cancel", id: string) =>
	send(t, `${ADMIN}/${action}`, { group_id: "adopted", invitation_id: id });
const inspect = (t: App, token: string) => send(t, "/v1/person-invitations/inspect", { token });

const ENDED = {
	state: "cancelled",
	intended_email: null,
	claim_email: null,
	claim_public_key: null,
};

/** A new invitation is numbered after the newest removal, and no response says how it's stored. */
async function checkIssuance(setup: Setup, t: App) {
	await withStore(setup, (store) =>
		store.recordTeamMemberRemoval({
			groupId: "adopted",
			teamId: "team-adopted",
			identityId: "removed-before",
		}),
	);
	const { id } = await invite(t);
	const [head] = await setup.query(
		"SELECT max(seq) AS seq FROM coordinator_team_membership_events",
	);
	expect(Number(head?.seq)).toBeGreaterThan(0);
	expect(await row(setup.query, id)).toMatchObject({
		version: 2,
		issued_after_removal_seq: head?.seq,
	});
	const listed = JSON.parse((await list(t)).body) as { version: number; items: object[] };
	expect(listed.version).toBe(1);
	for (const item of listed.items)
		expect(Object.keys(item)).not.toEqual(expect.arrayContaining(["version", "claim_email"]));
}

const OTHERS = [
	{ groupId: "open" },
	{ invitationId: "another" },
	{ destinationKind: "space" },
	{ destinationId: "team-open" },
];

async function checkConfirmedClaim(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	expect(await evidence(setup, id)).toBeNull();
	const device = newDevice("device-evidence");
	await claim(t, token, device);
	const stored = await row(setup.query, id);
	const found = await evidence(setup, id);
	expect(found?.device).toEqual(await shown(setup, id));
	expect(found?.claim).toMatchObject({
		invitation_id: id,
		claim_subject: "subject-new",
		claim_device_id: device.id,
		claim_public_key: device.publicKey,
		claim_key_fingerprint: stored?.claim_key_fingerprint,
		issued_after_removal_seq: stored?.issued_after_removal_seq,
	});
	expect(Object.keys(found?.claim ?? {}).join()).not.toContain("token");
	for (const other of OTHERS) expect(await evidence(setup, id, other)).toBeNull();
	await setup.query("UPDATE groups SET archived_at = 'then' WHERE group_id = 'adopted'");
	expect(await evidence(setup, id)).toBeNull();
	await setup.query("UPDATE groups SET archived_at = NULL WHERE group_id = 'adopted'");
	expect((await act(t, "cancel", id)).status).toBe(200);
	expect(await evidence(setup, id)).toBeNull();
}

/** An invitation of the release before this one keeps working, and can never be approved. */
async function checkEarlierInvitation(setup: Setup, t: App) {
	const { id, token } = await invite(t);
	await setStorageVersion(setup, id, 1);
	expect((await list(t)).body).toContain(id);
	expect((await act(t, "copy", id)).body).toContain(token);
	expect((await inspect(t, token)).status).toBe(200);
	const device = newDevice("device-earlier-row");
	await claim(t, token, device);
	expect(await shown(setup, id)).not.toBeNull();
	expect(await evidence(setup, id)).toBeNull();
	await expect(
		setup.query(`UPDATE ${TABLE} SET version = 2 WHERE invitation_id = '${id}'`),
	).rejects.toThrow("person_invitation_immutable");
	expect((await act(t, "cancel", id)).status).toBe(200);
	expect(await row(setup.query, id)).toMatchObject({ ...ENDED, version: 1 });
	expect(await signInsOf(setup.query, id)).toEqual([]);
}

/** Claims that no sign-in of this release would have written. */
async function checkUnprovableClaim(setup: Setup, t: App) {
	const device = newDevice("device-written-directly");
	const confirmed = `confirmed-v1:${fingerprintPublicKey(device.publicKey)}`;
	for (const [email, fingerprint] of [
		["person@example.test", fingerprintPublicKey(device.publicKey)],
		["another@example.test", confirmed],
	]) {
		const { id } = await invite(t);
		await setup.query(`UPDATE ${TABLE} SET state = 'claimed', claimed_at = 'then', claim_issuer = 'i',
 claim_subject = 's', claim_email = '${email}', claim_auth_config_revision = 'r',
 claim_device_id = '${device.id}', claim_public_key = '${device.publicKey}',
 claim_key_fingerprint = '${fingerprint}' WHERE invitation_id = '${id}'`);
		expect(await evidence(setup, id), email).toBeNull();
	}
}

/** Versions this build doesn't know: nothing shows, signs in, ends or approves them. */
async function checkUnknownVersion(setup: Setup, t: App) {
	// A sign-in that was already at the provider claims nothing.
	const inFlight = await invite(t);
	const pending = await toProvider(t, inFlight.token, newDevice("device-in-flight"));
	await setStorageVersion(setup, inFlight.id, 3);
	expect(await finish(t, pending, {})).toMatchObject(REFUSED);
	expect(await row(setup.query, inFlight.id)).toMatchObject({ state: "invited" });
	const { id, token } = await invite(t);
	await claim(t, token, newDevice("device-unknown"));
	await setStorageVersion(setup, id, 3);
	const before = await row(setup.query, id);
	expect((await list(t)).body).not.toContain(id);
	expect((await act(t, "copy", id)).status).toBe(404);
	expect((await act(t, "cancel", id)).status).toBe(404);
	expect((await inspect(t, token)).status).toBe(404);
	expect((await deviceStart(t, token, newDevice("device-late"))).status).toBe(404);
	expect(await shown(setup, id)).toBeNull();
	expect(await evidence(setup, id)).toBeNull();
	expect(await row(setup.query, id)).toEqual(before);
	return { id, before };
}

/** Expiry counts before any admin request, which then ends rows of both versions. */
async function checkExpiry(setup: Setup, t: App, unknown: { id: string; before: unknown }) {
	const claimed: string[] = [];
	for (const version of [1, 2]) {
		const { id, token } = await invite(t);
		await setStorageVersion(setup, id, version);
		await claim(t, token, newDevice(`device-expiring-${version}`));
		claimed.push(id);
	}
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(Date.now() + 7_200_000);
		for (const id of claimed) {
			expect(await evidence(setup, id)).toBeNull();
			expect(await row(setup.query, id)).toMatchObject({ state: "claimed" });
		}
		expect((await list(t)).status).toBe(200);
		for (const id of claimed) {
			expect(await row(setup.query, id)).toMatchObject(ENDED);
			expect(await signInsOf(setup.query, id)).toEqual([]);
		}
		expect(await row(setup.query, unknown.id)).toEqual(unknown.before);
	} finally {
		vi.useRealTimers();
	}
}

export async function checkPersonApprovalEvidence(setup: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await setup.query(sql);
	const t = await personSignInApp(setup.storeFactory);
	await checkIssuance(setup, t);
	await checkConfirmedClaim(setup, t);
	await checkEarlierInvitation(setup, t);
	await checkUnprovableClaim(setup, t);
	await checkExpiry(setup, t, await checkUnknownVersion(setup, t));
}
