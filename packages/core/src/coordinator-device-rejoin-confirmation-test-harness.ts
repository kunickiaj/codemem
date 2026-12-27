import { expect, it } from "vitest";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	confirmDeviceRejoinAttempt,
	type DeviceRejoinConfirmationScope,
	readDeviceRejoinConfirmation,
} from "./coordinator-device-rejoin-confirmation.js";
import {
	type RejoinEvidenceFixture,
	seedGenesis,
} from "./coordinator-device-rejoin-link-evidence-test-harness.js";
import { pinVerifiedDeviceRejoinAccount } from "./coordinator-device-rejoin-oidc-pins.js";

export type RejoinConfirmationFixture = RejoinEvidenceFixture & {
	changed(s: AuthLinkStatement): Promise<number>;
};
type Fixture = RejoinConfirmationFixture;
const now = 1_791_028_800_020;
export const confirmationScope: DeviceRejoinConfirmationScope = {
	coordinatorId: "coordinator-a",
	attemptId: "rejoin-a",
	origin: "https://coordinator.example.test",
	issuer: "https://accounts.example.test",
	authConfigRevision: "a".repeat(64),
	redirectUri: "https://coordinator.example.test/auth/callback",
	transactionHash: "c".repeat(64),
	binderHash: "d".repeat(64),
	now,
};
const pin = confirmationScope;
const keyId = "f".repeat(64);
const completeHash = "b".repeat(64);
const acceptedCallback = {
	...pin,
	claimToken: "claim-rejoin",
	account: { issuer: pin.issuer, subject: "private-subject" },
};

interface ConfirmationOptions {
	generation?: number;
	key?: { publicKey: string; keyId: string; fingerprint?: string };
	alias?: true;
	/** Adds a removal from group-b, where the same key is turned off under another device ID. */
	turnedOffGroup?: true;
	leaveBrowserClaimed?: true;
	browserStartHash?: string;
	scope?: DeviceRejoinConfirmationScope;
}

export async function prepareConfirmation(db: Fixture, options: ConfirmationOptions = {}) {
	const pin = options.scope ?? confirmationScope;
	const key = options.key ?? { publicKey: "fixture-key", keyId };
	const { fingerprint = "fingerprint" } = options.key ?? {};
	const removed = [key.publicKey, fingerprint, key.keyId];
	await seedGenesis(db);
	await db.run(
		`INSERT INTO coordinator_device_ownership_bindings
	(device_id,key_id,coordinator_id,identity_id,binding_id,provenance,source_ref,bound_at)
	VALUES ('removed',?,'coordinator-a','identity-a','binding','owner_enrollment','fixture','then')`,
		key.keyId,
	);
	await db.run("INSERT INTO groups (group_id,created_at) VALUES ('group-a','then')");
	if (options.turnedOffGroup) await seedTurnedOffGroup(db, key);
	await db.run(
		`INSERT INTO coordinator_device_removals
	(removal_seq,removal_id,group_id,device_id,public_key,fingerprint,key_id,identity_id,removed_at)
	VALUES (1,'removal','group-a','removed',?,?,?,'identity-a','then')`,
		...removed,
	);
	if (options.alias)
		await db.run(
			`INSERT INTO coordinator_device_removals
		(removal_seq,removal_id,group_id,device_id,public_key,fingerprint,key_id,identity_id,removed_at)
		VALUES (2,'alias-removal','group-a','alias',?,?,?,'identity-a','then')`,
			...removed,
		);
	await db.run(
		`INSERT INTO coordinator_device_rejoin_attempts
	(coordinator_id,attempt_id,origin,device_id,public_key,key_id,fingerprint,identity_id,binding_id,
	issuer,auth_config_revision,removal_digest,own_tombstones_json,alias_removal_seqs_json,
	browser_start_hash,loopback_redirect,created_at_ms,expires_at_ms)
	VALUES (?,?,?,'removed',?,?,?,'identity-a','binding',?,?,'digest',
	?,?,?,'http://127.0.0.1:1234/codemem/auth/complete',?,?)`,
		pin.coordinatorId,
		pin.attemptId,
		pin.origin,
		key.publicKey,
		key.keyId,
		fingerprint,
		pin.issuer,
		pin.authConfigRevision,
		JSON.stringify([
			[1, "group-a", key.publicKey, fingerprint],
			...(options.turnedOffGroup ? [[3, "group-b", key.publicKey, fingerprint]] : []),
		]),
		options.alias ? "[2]" : "[]",
		options.browserStartHash ?? "e".repeat(64),
		now - 20,
		now - 20 + 600_000,
	);
	if (options.browserStartHash) return;
	await seedConsumedBrowser(db);
	if (options.leaveBrowserClaimed) return;
	if (options.generation === undefined) {
		expect(await pinAccount(db, acceptedCallback)).toBe(true);
		return;
	}
	await db.run(
		`UPDATE coordinator_device_rejoin_attempts SET state='oidc_verified',link_id='link-a',
	link_authority_kind='controller_attestation',link_generation=?`,
		options.generation,
	);
}

/** The enrollment comes first, because a removed key can't be enrolled again. */
async function seedTurnedOffGroup(
	db: Fixture,
	{ fingerprint = "fingerprint", ...key }: NonNullable<ConfirmationOptions["key"]>,
) {
	await db.run("INSERT INTO groups (group_id,created_at) VALUES ('group-b','then')");
	await db.run(
		`INSERT INTO enrolled_devices
	(group_id,device_id,public_key,fingerprint,enabled,created_at,key_id)
	VALUES ('group-b','twin',?,?,0,'then',?)`,
		key.publicKey,
		fingerprint,
		key.keyId,
	);
	await db.run(
		`INSERT INTO coordinator_device_removals
	(removal_seq,removal_id,group_id,device_id,public_key,fingerprint,key_id,identity_id,removed_at)
	VALUES (3,'removal-b','group-b','removed',?,?,?,'identity-a','then')`,
		key.publicKey,
		fingerprint,
		key.keyId,
	);
}

function pinAccount(db: Fixture, input: typeof acceptedCallback) {
	return pinVerifiedDeviceRejoinAccount({ first: db.first, run: db.changed }, input);
}

async function seedConsumedBrowser(db: Fixture) {
	await db.run(
		`INSERT INTO coordinator_auth_browser_transactions
	(coordinator_id,browser_transaction_hash,purpose,attempt_id,state_hash,binder_hash,issuer,
	auth_config_revision,redirect_uri,state,claim_token,created_at_ms,expires_at_ms,consumed_at_ms,start_order)
	VALUES (?,?,'owner_enroll',?,?,?,?,?,?,'consumed','claim-rejoin',?,?,?,1)`,
		pin.coordinatorId,
		pin.transactionHash,
		pin.attemptId,
		"1".repeat(64),
		pin.binderHash,
		pin.issuer,
		pin.authConfigRevision,
		pin.redirectUri,
		now - 19,
		now - 20 + 600_000,
		now - 18,
	);
	await db.run(
		`UPDATE coordinator_device_rejoin_attempts SET state='browser_claimed',
	browser_transaction_hash=?,browser_binder_hash=?`,
		pin.transactionHash,
		pin.binderHash,
	);
}

function attempt(db: Fixture) {
	return db.first({
		sql: `SELECT state,confirmation_hash,completion_secret_hash,
	destinations_json,non_destinations_json FROM coordinator_device_rejoin_attempts`,
		values: [],
	});
}

function confirm(db: Fixture, confirmation: string, run = db.changed) {
	return confirmDeviceRejoinAttempt(
		{ first: db.first, run },
		{
			...pin,
			confirmation,
			completionSecretHash: completeHash,
		},
	);
}

export function registerRejoinConfirmationTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	registerAccountPinTests(withFixture);

	it("confirms the exact browser review once", () =>
		withFixture(async (db) => {
			await prepareConfirmation(db);
			const review = await readDeviceRejoinConfirmation(db, pin);
			if (!review) throw new Error("Missing eligible review");
			expect(review.destinationsJson).toBe('[["group-a",null]]');
			expect(
				await readDeviceRejoinConfirmation(db, { ...pin, binderHash: "9".repeat(64) }),
			).toBeNull();
			expect(
				await readDeviceRejoinConfirmation(db, { ...pin, now: now - 20 + 600_000 }),
			).toBeNull();
			expect(await confirm(db, review.confirmation)).toBe(true);
			expect(await attempt(db)).toEqual({
				state: "confirmed",
				confirmation_hash: review.confirmation,
				completion_secret_hash: completeHash,
				destinations_json: review.destinationsJson,
				non_destinations_json: "[]",
			});
			expect(await confirm(db, review.confirmation)).toBe(false);
		}));

	it.each(["link revoked", "group archived"] as const)(
		"refuses when the %s after the read",
		(scenario) =>
			withFixture(async (db) => {
				await prepareConfirmation(db);
				const review = await readDeviceRejoinConfirmation(db, pin);
				if (!review) throw new Error("Missing eligible review");
				const before = await attempt(db);
				expect(
					await confirm(db, review.confirmation, async (statement) => {
						if (scenario === "link revoked")
							await db.run("UPDATE coordinator_auth_account_links SET revoked_at_ms=?", now);
						else await db.run("UPDATE groups SET archived_at='then'");
						return db.changed(statement);
					}),
				).toBe(false);
				expect(await attempt(db)).toEqual(before);
			}),
	);

	it("refuses an incorrect generation", () =>
		withFixture(async (db) => {
			await prepareConfirmation(db, { generation: 2 });
			expect(await readDeviceRejoinConfirmation(db, pin)).toBeNull();
			expect(await confirm(db, "1".repeat(64))).toBe(false);
			expect(await attempt(db)).toMatchObject({ state: "oidc_verified", confirmation_hash: null });
		}));
}

function registerAccountPinTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("pins only the account from the consumed rejoin callback", () =>
		withFixture(async (db) => {
			await prepareConfirmation(db, { leaveBrowserClaimed: true });
			const before = await attempt(db);
			for (const input of [
				{ ...acceptedCallback, claimToken: "other-claim" },
				{ ...acceptedCallback, transactionHash: "2".repeat(64) },
				{ ...acceptedCallback, account: { ...acceptedCallback.account, subject: "wrong-subject" } },
				{
					...acceptedCallback,
					account: { ...acceptedCallback.account, issuer: "https://other.example.test" },
				},
			])
				expect(await pinAccount(db, input)).toBe(false);
			expect(await attempt(db)).toEqual(before);
			expect(await pinAccount(db, acceptedCallback)).toBe(true);
			expect(await attempt(db)).toMatchObject({ state: "oidc_verified" });
			expect(await pinAccount(db, acceptedCallback)).toBe(false);
		}));
}
