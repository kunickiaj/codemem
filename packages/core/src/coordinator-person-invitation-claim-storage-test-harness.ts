/** The pending claim's storage contract, called directly, with no route or browser involved. */
import { expect, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import type { PersonInvitationOperations } from "./coordinator-person-invitation.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import {
	beginPersonSignInBrowser,
	type ConsumedPersonSignIn,
	claimPersonInvitation,
	consumePersonSignIn,
	type VerifiedPersonAccount,
} from "./coordinator-person-invitation-claim.js";
import {
	PERSON_INVITATION_SEED,
	type PersonInvitationQuery,
} from "./coordinator-person-invitation-schema-test-harness.js";
import {
	type PersonSignInConfig,
	startPersonSignIn,
} from "./coordinator-person-invitation-sign-in.js";
import {
	type App,
	authority,
	type Device,
	invite,
	newDevice,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";

export interface Enrollment {
	deviceId: string;
	key: string;
	identity: string | null;
	/** An older release left the key ID unfilled. */
	unfilled?: boolean;
}

export async function enroll(query: PersonInvitationQuery, row: Enrollment) {
	const keyId = row.unfilled ? "NULL" : `'${(await ed25519KeyId(row.key)) ?? ""}'`;
	const identity = row.identity === null ? "NULL" : `'${row.identity}'`;
	await query(`INSERT INTO enrolled_devices (group_id, device_id, public_key, fingerprint,
 identity_id, enabled, created_at, key_id) VALUES ('open', '${row.deviceId}', '${row.key}',
 'fingerprint', ${identity}, 1, '2026-01-01T00:00:00.000Z', ${keyId})`);
}

import { fingerprintPublicKey } from "./sync-fingerprint.js";

const CONFIG: PersonSignInConfig = {
	coordinatorId: "coordinator",
	issuer: "https://accounts.google.com",
	revision: "a".repeat(64),
	redirectUri: PROVIDER.redirectUri,
};
const CHANGED = { ...CONFIG, revision: "b".repeat(64) };
const INVITED: VerifiedPersonAccount = {
	subject: "subject-invited",
	email: "person@example.test",
	displayName: null,
};

interface Context {
	t: App;
	operations: PersonInvitationOperations;
	query: PersonInvitationQuery;
}

const hash = () =>
	Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");

/** A sign-in that a browser has started, and the callback material that would spend it. */
async function pendingSignIn({ operations }: Context, token: string, device: Device) {
	const startCodeHash = hash();
	const started = await startPersonSignIn(operations, CONFIG, {
		token,
		deviceId: device.id,
		publicKey: device.publicKey,
		deviceDisplayName: "Laptop",
		browserStartHash: startCodeHash,
	});
	const browser = {
		signInId: started?.sign_in_id ?? "",
		startCodeHash,
		stateHash: hash(),
		binderHash: hash(),
		nonce: "nonce",
		pkceVerifier: "verifier",
	};
	expect(await beginPersonSignInBrowser(operations, CONFIG, browser)).toBe(true);
	return browser;
}

async function consumedSignIn(context: Context, token: string, device: Device) {
	const browser = await pendingSignIn(context, token, device);
	const signIn = await consumePersonSignIn(context.operations, CONFIG, browser);
	if (!signIn) throw new Error("The sign-in was not consumed");
	return { browser, signIn };
}

const claim = (
	{ operations }: Context,
	signIn: ConsumedPersonSignIn,
	account: VerifiedPersonAccount = INVITED,
	config = CONFIG,
) => claimPersonInvitation(operations, config, { signIn, account, connections: true });

/** The invitation is still open and nothing about a claimant was written to it. */
async function expectUnclaimed({ query }: Context, id: string) {
	expect(await row(query, id)).toMatchObject({
		state: "invited",
		claim_subject: null,
		claim_device_id: null,
		claimed_at: null,
	});
}

async function checkClaimAndReplay(context: Context) {
	const { t, operations, query } = context;
	const { id, token } = await invite(t);
	const device = newDevice("device-claim");
	const { browser, signIn } = await consumedSignIn(context, token, device);
	const open = await row(query, id);
	const wrong = { ...INVITED, email: "other@example.test" };
	expect(await claim(context, signIn, wrong)).toBe("wrong_account");
	expect(await row(query, id)).toEqual(open);

	expect(await claim(context, signIn)).toBe("waiting");
	const claimed = await row(query, id);
	expect(claimed).toMatchObject({
		state: "claimed",
		claim_subject: INVITED.subject,
		claim_device_id: device.id,
		claim_public_key: device.publicKey,
		claim_identity_id: null,
		approved_at: null,
		approved_identity_id: null,
	});

	// A spent callback can't be spent or bound again, and a claim never changes.
	expect(await consumePersonSignIn(operations, CONFIG, browser)).toBeNull();
	const rebound = { ...browser, stateHash: hash(), binderHash: hash() };
	expect(await beginPersonSignInBrowser(operations, CONFIG, rebound)).toBe(false);
	expect(await claim(context, signIn)).toBe("waiting");
	expect(await claim(context, signIn, { ...INVITED, subject: "another" })).toBe("unavailable");
	const second = await consumedSignIn(context, token, newDevice("device-second"));
	expect(await claim(context, second.signIn)).toBe("unavailable");
	expect(await row(query, id)).toEqual(claimed);
}

async function checkUnconsumed(context: Context) {
	const { t, operations } = context;
	const { id, token } = await invite(t);
	const device = newDevice("device-pending");
	const browser = await pendingSignIn(context, token, device);
	const unspent = {
		sign_in_id: browser.signInId,
		device_id: device.id,
		public_key: device.publicKey,
		key_fingerprint: fingerprintPublicKey(device.publicKey),
		device_display_name: "Laptop",
		nonce: browser.nonce,
		pkce_verifier: browser.pkceVerifier,
	};
	expect(await claim(context, unspent)).toBe("unavailable");
	const otherBrowser = { ...browser, binderHash: hash() };
	expect(await consumePersonSignIn(operations, CONFIG, otherBrowser)).toBeNull();
	expect(await consumePersonSignIn(operations, CHANGED, browser)).toBeNull();
	const signIn = await consumePersonSignIn(operations, CONFIG, browser);
	if (!signIn) throw new Error("The sign-in was not consumed");
	expect(await claim(context, signIn, INVITED, CHANGED)).toBe("unavailable");
	// The claim is written only for the device as it was when the callback was spent.
	const renamed = { ...signIn, device_display_name: "Another" };
	expect(await claim(context, renamed)).toBe("unavailable");
	await expectUnclaimed(context, id);
}

async function after(ms: number, check: () => Promise<void>) {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(Date.now() + ms));
		await check();
	} finally {
		vi.useRealTimers();
	}
}

async function checkExpiry(context: Context) {
	const { t, operations } = context;
	const device = newDevice("device-expiry");
	const lasting = await invite(t);
	const unspent = await pendingSignIn(context, lasting.token, device);
	const { signIn } = await consumedSignIn(context, lasting.token, device);
	await after(11 * 60_000, async () => {
		expect(await consumePersonSignIn(operations, CONFIG, unspent)).toBeNull();
		expect(await claim(context, signIn)).toBe("unavailable");
	});
	await expectUnclaimed(context, lasting.id);

	// The sign-in outlives this invitation, so only the invitation's expiry refuses.
	const short = await invite(t, 60_000);
	const late = await consumedSignIn(context, short.token, device);
	await after(120_000, async () => expect(await claim(context, late.signIn)).toBe("unavailable"));
	await expectUnclaimed(context, short.id);
}

async function checkOwnedDevice(context: Context) {
	const { id, token } = await invite(context.t);
	const device = newDevice("device-owned");
	const { signIn } = await consumedSignIn(context, token, device);
	const owned = { deviceId: device.id, key: device.publicKey, identity: "identity-theirs" };
	await enroll(context.query, owned);
	expect(await claim(context, signIn)).toBe("unavailable");
	await expectUnclaimed(context, id);
}

export async function checkPendingClaimStorage({ storeFactory, query }: Setup) {
	for (const sql of PERSON_INVITATION_SEED) await query(sql);
	const store = storeFactory();
	if (!store.personInvitations) throw new Error("The store has no person invitations");
	const t = await personSignInApp(storeFactory);
	const context = { t, operations: store.personInvitations, query };
	const before = await authority(query);
	await checkClaimAndReplay(context);
	await checkUnconsumed(context);
	await checkExpiry(context);
	// No claim or refusal above wrote an account link, enrollment, session or grant.
	expect(await authority(query)).toEqual(before);
	await checkOwnedDevice(context);
	await store.close();
}
