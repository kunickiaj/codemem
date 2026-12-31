import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { seedConnectionOrder } from "./coordinator-account-schema-sqlite-test-fixtures.js";
import type { CoordinatorAuthBrowserConfig } from "./coordinator-auth-browser-transaction-contract.js";
import { type Backend, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { importBrowserCsrfKey } from "./coordinator-browser-csrf.js";
import { createDeviceRebindCeremony } from "./coordinator-device-rebind-ceremony.js";
import { deviceRebindFinalMessage } from "./coordinator-device-rebind-proof.js";
import { addedByEvent, type Query, teamSpace } from "./coordinator-event-grants-test-fixture.js";
import { commitPendingKey } from "./coordinator-owner-enrollment-commit-test-fixtures.js";
import { browserForm, config, ORIGIN } from "./coordinator-owner-enrollment-start-test-fixtures.js";
import { recipientReviewedIntentDigest } from "./recipient-reviewed-intent.js";

const NOW = 1_791_028_800_000;
const GROUP = "group-a";
const PERSON = "identity-person";
const SUBJECT = "subject-person";
const ATTEMPT = "second-device";
const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const closers: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

function device(deviceId: string) {
	const key = commitPendingKey();
	return {
		key,
		signer: {
			groupId: GROUP,
			deviceId,
			publicKey: key.publicKey,
			fingerprint: sha(key.publicKey),
		},
	};
}

/** Adds a Space that names the person directly, and returns its ID. */
async function directSpace(query: Query) {
	const scopeId = "direct-space";
	await query(
		`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
		 membership_epoch, created_at, updated_at) VALUES (?, 'Space', 'team', ?, ?, 2, 'then', 'then')`,
		scopeId,
		GROUP,
		config.coordinatorId,
	);
	await query(
		"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)",
		scopeId,
		config.coordinatorId,
		GROUP,
	);
	await query(
		"INSERT INTO coordinator_space_audience_entries VALUES (?, 'identity', ?, NULL, NULL)",
		scopeId,
		PERSON,
	);
	return scopeId;
}

/**
 * A person with a first device and a linked account, in an adopted group with a Team Space and a
 * Space that names the person.
 */
async function personWithSpace(kind: Backend) {
	const { db, store } = setupStore(kind, { authClock: () => NOW });
	closers.push(async () => {
		await store.close();
		if (db.open) db.close();
	});
	const first = device("device-first");
	await store.createGroup(GROUP);
	await store.enrollDevice(GROUP, { ...first.signer, identityId: PERSON });
	db.prepare(
		`INSERT INTO coordinator_auth_account_links (coordinator_id, link_id, issuer, subject, identity_id,
		 attempt_id, auth_config_revision, created_at_ms, authority_kind, device_claim_id)
		 VALUES (?, 'link-person', ?, ?, ?, 'link-attempt', ?, 1, 'device_claim', 'claim-first')`,
	).run(config.coordinatorId, config.issuer, SUBJECT, PERSON, config.revision);
	seedConnectionOrder(db, config.coordinatorId);
	const query: Query = async (sql, ...values) => {
		const statement = db.prepare(sql);
		if (statement.reader) return statement.all(...values);
		statement.run(...values);
		return [];
	};
	const group = { groupId: GROUP, coordinatorId: config.coordinatorId, identityId: PERSON };
	const spaces = [await teamSpace(query, group), await directSpace(query)];
	return { db, store, query, spaces, first };
}
type World = Awaited<ReturnType<typeof personWithSpace>>;

/** The person accepts an "add a device" invitation on a new computer. */
async function joinSecondDevice({ store, first }: World) {
	const second = device("device-second");
	const reviewedIntent = {
		version: 1,
		journey: "add_device",
		targetIdentity: { identityId: PERSON, displayName: "Person" },
		projects: [],
		excludedProjects: [],
	};
	const invite = await store.createInvite({
		groupId: GROUP,
		policy: "auto_admit",
		expiresAt: "2099-01-01T00:00:00Z",
		inviteKind: "add_device",
		inviterDeviceId: first.signer.deviceId,
		targetIdentityId: PERSON,
		reviewedIntent,
		reviewedPreviewDigest: await recipientReviewedIntentDigest(reviewedIntent),
	});
	await store.consumeRecipientInvite({
		token: invite.token,
		inviteKind: "add_device",
		identityId: PERSON,
		...second.signer,
		recipientDisplayName: "Person",
		deviceDisplayName: "Second computer",
		now: "2026-10-06T00:00:00.000Z",
	});
	return second;
}

/** "Sign in with Google" on that computer: the coordinator ceremony the Viewer runs. */
async function signInWithGoogle({ db, store }: World, second: ReturnType<typeof device>) {
	const material = {
		state: randomBytes(32).toString("base64url"),
		nonce: randomBytes(32).toString("base64url"),
		pkceVerifier: randomBytes(32).toString("base64url"),
	};
	const backend = await store.readDeviceRebindBackend?.();
	if (!backend) throw new Error("This coordinator has no sign-in storage");
	const ceremony = createDeviceRebindCeremony({
		backend,
		config: config as unknown as CoordinatorAuthBrowserConfig,
		publicOrigin: ORIGIN,
		csrfKey: await importBrowserCsrfKey(new Uint8Array(32).fill(17)),
		limiter: { check: () => ({ allowed: true, retryAfterS: 0 }) },
		client: {
			createAuthorizationRequest: async () => ({
				authorizationUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test-client",
				material,
			}),
			verifyCallback: async () => ({
				ok: true,
				account: { issuer: config.issuer, subject: SUBJECT },
				profile: {},
			}),
		},
		now: () => NOW,
	});
	const code = randomBytes(32).toString("base64url");
	const started = await ceremony.start(
		{
			attemptId: ATTEMPT,
			signer: second.signer,
			currentIdentityId: PERSON,
			loopbackRedirect: "http://127.0.0.1:4567/codemem/auth/complete",
			browserStartHash: sha(Buffer.from(code, "base64url")),
			reviewDigest: "e".repeat(64),
		},
		"client",
	);
	expect(started).toMatchObject({ kind: "started" });
	const form = await browserForm(ATTEMPT, code);
	const claimed = await ceremony.claimBrowser(form.request(), "client");
	if (claimed?.kind !== "browser_claimed") throw new Error(`claim: ${JSON.stringify(claimed)}`);
	const cookie = claimed.setCookies[0]?.split(";")[0] ?? "";
	const callback = await ceremony.verifyCallback(
		new Request(`${config.redirectUri}?state=${material.state}&code=provider-code`, {
			headers: { cookie },
		}),
	);
	if (callback?.kind !== "verified") throw new Error(`callback: ${JSON.stringify(callback)}`);
	const confirmed = await ceremony.confirm(
		new Request(`${ORIGIN}/auth/rebind/confirm`, {
			method: "POST",
			headers: { origin: ORIGIN, cookie, "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf: callback.csrf, attempt_id: ATTEMPT }),
		}),
		"client",
		callback.confirmation.confirmationHash,
	);
	if (confirmed?.kind !== "confirmed") throw new Error(`confirm: ${JSON.stringify(confirmed)}`);
	const row = db
		.prepare("SELECT * FROM coordinator_device_rebind_attempts WHERE attempt_id = ?")
		.get(ATTEMPT) as Parameters<typeof deviceRebindFinalMessage>[0];
	return ceremony.finalize({
		attemptId: ATTEMPT,
		signer: second.signer,
		completionSecret: confirmed.completionSecret,
		signature: second.key.sign(deviceRebindFinalMessage(row, confirmed.completionSecret)),
	});
}

/** Who an event added to each Space, and whether the device still has access. */
const inSpaces = ({ query, spaces }: World) =>
	Promise.all(spaces.map((scopeId) => addedByEvent(query, scopeId)));

const inBoth = Array(2).fill([
	{ deviceId: "device-second", status: "active", event: "device_rebound" },
]);

/** The second device's membership in each Space. */
const statuses = ({ query }: World) =>
	query(
		"SELECT status FROM coordinator_scope_memberships WHERE device_id = 'device-second'",
	) as Promise<{ status: string }[]>;
const ENDED = [{ status: "revoked" }, { status: "revoked" }];

async function signedInSecondDevice(kind: Backend) {
	const world = await personWithSpace(kind);
	const second = await joinSecondDevice(world);
	await signInWithGoogle(world, second);
	expect(await inSpaces(world)).toEqual(inBoth);
	return { world, second };
}

describe.each(["SQLite", "D1"] as const)("%s a person's second device", (kind) => {
	it("gets the Team's Space and the direct share when it signs in, and nothing before that", async () => {
		const world = await personWithSpace(kind);
		const second = await joinSecondDevice(world);
		expect(await inSpaces(world)).toEqual([[], []]);

		const finished = await signInWithGoogle(world, second);

		expect(finished).toMatchObject({ kind: "finalized", receipt: { targetIdentityId: PERSON } });
		expect(await inSpaces(world)).toEqual(inBoth);
	});

	it("loses that access when it is removed from the group right after", async () => {
		const { world, second } = await signedInSecondDevice(kind);

		expect(await world.store.removeDevice(GROUP, second.signer.deviceId)).toBe(true);

		expect(await statuses(world)).toEqual(ENDED);
	});

	it("loses that access when it is blocked right after", async () => {
		const { world, second } = await signedInSecondDevice(kind);

		const blocked = await world.store.createDeviceRevocation({
			...second.signer,
			actorId: "operator",
		});

		expect(blocked).toMatchObject({ kind: "revoked" });
		expect(await statuses(world)).toEqual(ENDED);
	});
});
