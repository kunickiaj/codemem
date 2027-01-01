/**
 * The writes that finish a first-time Team invitation, on both coordinator stores, from an attempt
 * that a browser confirmed. Each case runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { AUTH_LINK_PURPOSE } from "./coordinator-auth-link-contract.js";
import { hashCoordinatorAuthProofBytes32 } from "./coordinator-auth-proof.js";
import { writeGuarded } from "./coordinator-auth-read-set.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { grantAccessAfterEvent } from "./coordinator-event-grants.js";
import {
	confirming,
	verified,
	webFor,
} from "./coordinator-first-time-invitation-browser-test-harness.js";
import { completionStatements } from "./coordinator-first-time-invitation-completion-writes.js";
import {
	approvedAfter,
	PLANS,
} from "./coordinator-first-time-invitation-join-page-test-harness.js";
import type { Context } from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	everythingElse,
	listed,
	previewed,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	currentFirstTimeReview,
	firstTimeSignInStorage,
	readFirstTimeClaim,
} from "./coordinator-first-time-invitation-start.js";
import {
	ATTEMPTS,
	attempts,
	enroll,
	ordinaryCreate,
	REVIEWS,
	type Run,
	type Session,
	STORE_CONFIG,
	session,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { newDevice } from "./coordinator-person-invitation-sign-in-test-harness.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

const hashOf = async (value: string) =>
	hashCoordinatorAuthProofBytes32(
		new Uint8Array(Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64")),
	);

interface Request {
	readonly attemptId: string;
	readonly runtimeVerifier: string;
	readonly completionSecret: string;
}

/** Writes what one confirmed attempt gives, from the claim and review that are stored now. */
export function completionFor(s: Session, backend: AuthLinkBackend = s.backend) {
	const storage = firstTimeSignInStorage(backend, ...s.storage);
	const complete = async (request: Request) => {
		const { attemptId } = request;
		const claim = await readFirstTimeClaim(storage, "p.invitation_id", s.context.id);
		const review = claim && (await currentFirstTimeReview(storage, claim, STORE_CONFIG));
		const keyId = claim && (await ed25519KeyId(claim.publicKey));
		if (!claim || review?.kind !== "current" || !keyId) throw new Error("not confirmed");
		const enrolled = await s.context.sql(`SELECT 1 FROM enrolled_devices
		 WHERE group_id = 'adopted' AND device_id = '${claim.deviceId}'`);
		const statements = await completionStatements(backend, {
			...{ config: STORE_CONFIG, claim, keyId, review, attemptId },
			runtimeVerifierHash: await hashOf(request.runtimeVerifier),
			completionSecretHash: await hashOf(request.completionSecret),
			fingerprint: fingerprintPublicKey(claim.publicKey),
			enrolled: enrolled.length === 1,
			now: Date.now(),
		});
		return writeGuarded(backend, review.guards, statements);
	};
	return { complete };
}

export interface Confirmed extends Session {
	readonly request: Request;
	readonly complete: ReturnType<typeof completionFor>["complete"];
}

/** Takes a new sign-in through the browser, up to the secret that it hands to the device. */
export async function confirmed(s: Session): Promise<Confirmed> {
	const web = await webFor(s);
	const { client, started, pending, csrf } = await verified(s, web);
	const { response, outcome } = await confirming(web, pending, csrf);
	expect(outcome).toBe("link_confirmed");
	const completionSecret = /[?&;]completion=([A-Za-z0-9_-]{43})/u.exec(await response.text())?.[1];
	const request = {
		attemptId: started.attemptId,
		runtimeVerifier: client.runtimeVerifier,
		completionSecret: String(completionSecret),
	};
	return { ...s, request, ...completionFor(s) };
}

export const finishing = (run: Run, use: (c: Confirmed) => Promise<void>) =>
	session(run, async (s) => use(await confirmed(s)));

/** Every row of every table. */
export const database = async (context: Context) => ({
	...(await everythingElse(context)),
	reviews: await context.sql(`SELECT * FROM ${REVIEWS}`),
	names: await context.sql("SELECT * FROM coordinator_invitation_team_names"),
});
type Tables = Record<string, Record<string, unknown>[]>;

const identityOf = async (context: Context) =>
	String((await context.sql(`SELECT identity_id FROM ${REVIEWS}`))[0]?.identity_id);

/** Exactly what a completion adds to each table. An unlisted table stays as it was. */
const ADDED: Record<string, number> = {
	enrolled_devices: 1,
	coordinator_auth_device_claims: 1,
	coordinator_auth_account_links: 1,
	coordinator_auth_link_audit_log: 1,
	coordinator_device_ownership_bindings: 1,
	coordinator_device_rebind_audit_log: 1,
	coordinator_team_members: 1,
	coordinator_access_commits: 1,
	coordinator_scope_memberships: 1,
	coordinator_scope_membership_effect_receipts: 1,
	coordinator_scope_membership_audit_log: 1,
	// Its trigger from migration 0068 deletes the first sign-in when an invitation ends.
	coordinator_person_invitation_sign_ins: -1,
	reviews: -1,
	names: -1,
};
/** Their rows change in place: the attempt, its account details, the roster and the invitation. */
const CHANGED = [
	ATTEMPTS,
	"coordinator_auth_link_profiles",
	"coordinator_teams",
	"coordinator_person_invitations",
];
const DELETED = Object.keys(ADDED).filter((table) => Number(ADDED[table]) < 0);

function growth(before: Tables, after: Tables) {
	const counts = Object.keys(after).map((table) => [
		table,
		(after[table]?.length ?? 0) - (before[table]?.length ?? 0),
	]);
	return Object.fromEntries(counts.filter(([, count]) => count !== 0));
}

/** Rows that were there before and are gone or different now. */
const touched = (before: Tables, after: Tables) =>
	Object.keys(before).filter((table) => {
		const now = new Set(after[table]?.map((row) => JSON.stringify(row)));
		return before[table]?.some((row) => !now.has(JSON.stringify(row)));
	});

async function expectJoined({ context, request }: Confirmed, identityId: string) {
	const { claimant } = context;
	const keyId = await ed25519KeyId(claimant.publicKey);
	const [link] = await context.sql(`SELECT * FROM coordinator_auth_account_links
	 WHERE identity_id = '${identityId}'`);
	const device = { group_id: "adopted", device_id: claimant.id, public_key: claimant.publicKey };
	expect(link).toMatchObject({ subject: "subject-new", attempt_id: request.attemptId });
	expect(link?.device_claim_id).toBe(link?.link_id);
	expect(await context.sql("SELECT * FROM coordinator_auth_device_claims")).toMatchObject([
		{ ...device, claim_id: link?.link_id, identity_id: identityId, key_id: keyId },
	]);
	const enrolled = `SELECT * FROM enrolled_devices WHERE device_id = '${claimant.id}'`;
	expect(await context.sql(enrolled)).toMatchObject([
		{ ...device, identity_id: identityId, key_id: keyId, enabled: 1 },
	]);
	const owned = `SELECT * FROM coordinator_device_ownership_bindings
	 WHERE device_id = '${claimant.id}'`;
	expect(await context.sql(owned)).toMatchObject([
		{ identity_id: identityId, key_id: keyId, source_ref: `device_claim:${link?.link_id}` },
	]);
	const [invitation] = await context.sql("SELECT * FROM coordinator_person_invitations");
	expect(invitation).toMatchObject({
		state: "approved",
		approved_identity_id: identityId,
		intended_email: null,
		claim_email: null,
		claim_subject: null,
		claim_public_key: null,
		claim_device_display_name: null,
	});
	expect(
		await context.sql(`SELECT * FROM coordinator_access_commits
		 WHERE commit_id = '${invitation?.approval_commit_id}'`),
	).toMatchObject([{ signed_by_device_id: "device-admin", kind: "team_edit" }]);
	expect(await attempts(context)).toMatchObject([{ state: "finalized" }]);
	expect(
		await context.sql(`SELECT link_id FROM coordinator_auth_link_profiles
		 WHERE attempt_id = '${request.attemptId}'`),
	).toEqual([{ link_id: link?.link_id }]);
}

const withoutKeyId = async (context: Context) => {
	await enroll(context, context.claimant);
	const [trigger] = await context.sql(
		"SELECT sql FROM sqlite_schema WHERE name = 'enrolled_devices_removal_update'",
	);
	await context.sql("DROP TRIGGER enrolled_devices_removal_update");
	await context.sql(
		`UPDATE enrolled_devices SET key_id = NULL WHERE device_id = '${context.claimant.id}'`,
	);
	await context.sql(String(trigger?.sql));
};

function registerFinish(run: Run) {
	it("writes the whole Team membership at once, and nothing else", () =>
		finishing(run, async (c) => {
			const { context, complete, request } = c;
			const identityId = await identityOf(context);
			const before = (await database(context)) as Tables;
			expect(await complete(request)).toBe("committed");
			await expectJoined(c, identityId);
			const after = (await database(context)) as Tables;
			expect(growth(before, after)).toEqual(ADDED);
			expect(touched(before, after).sort()).toEqual([...CHANGED, ...DELETED].sort());
			const [device] = await context.sql(`SELECT display_name FROM enrolled_devices
			 WHERE device_id = '${context.claimant.id}'`);
			expect(device).toEqual({ display_name: "Laptop" });
			expect(await listed(context)).toMatchObject({ state: "approved" });
		}));

	it.each([
		["", (context: Context) => enroll(context, context.claimant)],
		[" and without a key ID", withoutKeyId],
	])("takes over the device's enrollment without an owner%s", (_name, before) =>
		approvedAfter(run, before, async (s) => {
			const c = await confirmed(s);
			const identityId = await identityOf(c.context);
			const rows = (await database(c.context)) as Tables;
			expect(await c.complete(c.request)).toBe("committed");
			await expectJoined(c, identityId);
			const { enrolled_devices: _one, ...others } = ADDED;
			expect(growth(rows, (await database(c.context)) as Tables)).toEqual(others);
			// A later event works for this device, as for any linked person's.
			const granted = grantAccessAfterEvent(s.backend, {
				event: "device_claimed",
				deviceId: c.context.claimant.id,
			});
			await expect(granted).resolves.not.toThrow();
		}),
	);
}

/** The Spaces that the plan gives the device, and what is stored afterwards. */
function registerPlans(run: Run) {
	it.each(PLANS)("gives exactly the reviewed plan: %s", (_name, _text, change) =>
		approvedAfter(run, change, async (s) => {
			const c = await confirmed(s);
			const { plan } = await previewed(s.context);
			const members = async () =>
				(
					await s.context.sql(`SELECT scope_id, device_id FROM coordinator_scope_memberships
				 WHERE status = 'active' ORDER BY scope_id, device_id`)
				).map((row) => Object.values(row).join(" "));
			const before = await members();
			expect(await c.complete(c.request)).toBe("committed");
			const gained = plan.spaces.flatMap(({ scopeId, gains }) =>
				gains.map((deviceId) => `${scopeId} ${deviceId}`),
			);
			expect(await members()).toEqual([...before, ...gained].sort());
		}),
	);

	it("keeps the access that the device had without an owner, and adds only the plan", () => {
		const other = async (context: Context) => {
			await enroll(context, context.claimant);
			await context.sql(`INSERT INTO coordinator_scopes (scope_id, label, group_id, coordinator_id,
			 created_at, updated_at) SELECT 'space-own', 'Own', group_id, coordinator_id, created_at,
			 updated_at FROM coordinator_scopes WHERE scope_id = 'space-active'`);
			await context.sql(`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
			 SELECT 'space-own', '${context.claimant.id}', 'active', membership_epoch, coordinator_id,
			 group_id, updated_at FROM coordinator_scopes WHERE scope_id = 'space-own'`);
		};
		return approvedAfter(run, other, async (s) => {
			const c = await confirmed(s);
			const own = () =>
				s.context.sql("SELECT * FROM coordinator_scope_memberships WHERE scope_id = 'space-own'");
			const before = await own();
			expect(before).toHaveLength(1);
			expect(await c.complete(c.request)).toBe("committed");
			expect(await own()).toEqual(before);
		});
	});
}

/** Names what differs between two people, so that only the shape of the rows is left. */
function labelled(rows: Record<string, unknown>[], names: Record<string, unknown>) {
	const labels = Object.entries(names).map(([label, value]) => [String(value), `<${label}>`]);
	const text = (value: unknown) =>
		labels.reduce(
			(out, [value, label]) => out.replaceAll(String(value), String(label)),
			String(value),
		);
	return rows.map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([column, value]) => {
				if (value === null || column === "authority_kind") return [column, value];
				const time = /(_ms|_at)$/u.test(column);
				return [column, time ? "<time>" : text(value)];
			}),
		),
	);
}

const LINK_TABLES = [
	"coordinator_auth_device_claims",
	"coordinator_auth_account_links",
	"coordinator_auth_link_audit_log",
	"coordinator_device_ownership_bindings",
	"coordinator_device_rebind_audit_log",
];

async function linkRows(context: Context, device: { id: string; publicKey: string }) {
	const [claim] = await context.sql(`SELECT * FROM coordinator_auth_device_claims
	 WHERE device_id = '${device.id}'`);
	const [binding] = await context.sql(`SELECT binding_id FROM coordinator_device_ownership_bindings
	 WHERE device_id = '${device.id}'`);
	const [audit] = await context.sql(`SELECT event_id FROM coordinator_device_rebind_audit_log
	 WHERE device_id = '${device.id}'`);
	const [link] = await context.sql(`SELECT subject, signin_floor
	 FROM coordinator_auth_account_links WHERE identity_id = '${claim?.identity_id}'`);
	const names = {
		attempt: claim?.attempt_id,
		link: claim?.claim_id,
		identity: claim?.identity_id,
		device: device.id,
		key: device.publicKey,
		fingerprint: fingerprintPublicKey(device.publicKey),
		keyId: claim?.key_id,
		binding: binding?.binding_id,
		event: audit?.event_id,
		subject: link?.subject,
	};
	const found: Record<string, unknown> = {};
	for (const table of LINK_TABLES) {
		const column = table.endsWith("_links") ? "identity_id" : "device_id";
		const value = table.endsWith("_links") ? claim?.identity_id : device.id;
		const rows = await context.sql(`SELECT * FROM ${table} WHERE ${column} = '${value}'`);
		// The floor only counts the sign-ins that the coordinator had seen by then.
		found[table] = labelled(rows, names).map((row) => ({ ...row, signin_floor: undefined }));
	}
	return found;
}

/** Finishes an ordinary first link through the store, from an attempt put into `confirmed`. */
async function ordinaryFinish(context: Context) {
	const device = newDevice("device-ordinary");
	await enroll(context, device);
	const { attemptId, outcome } = await ordinaryCreate(context, device, "identity-ordinary");
	expect(outcome).toBe("created");
	const [completion, transaction] = ["7", "8"].map((digit) => digit.repeat(64));
	await context.sql(`UPDATE ${ATTEMPTS} SET state = 'confirmed', account_subject = 'subject-ordinary',
	 browser_transaction_hash = '${transaction}', completion_secret_hash = '${completion}',
	 claimed_at_ms = created_at_ms, oidc_verified_at_ms = created_at_ms,
	 confirmed_at_ms = created_at_ms WHERE attempt_id = '${attemptId}'`);
	const [row] = await context.sql(`SELECT * FROM ${ATTEMPTS} WHERE attempt_id = '${attemptId}'`);
	const { id: deviceId, publicKey } = device;
	const fingerprint = fingerprintPublicKey(publicKey);
	const store = context.setup.storeFactory() as unknown as {
		finalizeAuthLinkAttempt(...args: unknown[]): Promise<unknown>;
		close(): Promise<void>;
	};
	const proofs = {
		runtimeVerifierHash: row?.runtime_verifier_hash,
		completionSecretHash: completion,
	};
	const attempt = { coordinatorId: "coordinator", attemptId, identityId: "identity-ordinary" };
	const signer = { groupId: "adopted", deviceId, publicKey, fingerprint };
	const input = { purpose: AUTH_LINK_PURPOSE, ...attempt, ...signer, ...proofs, signer };
	const { publicKey: _key, ...finalize } = input;
	expect(await store.finalizeAuthLinkAttempt(finalize, STORE_CONFIG)).toMatchObject({
		kind: "applied",
	});
	await store.close();
	return device;
}

function registerSameRecords(run: Run) {
	it("stores the link and ownership exactly as an ordinary first link does", () =>
		finishing(run, async ({ context, complete, request }) => {
			expect(await complete(request)).toBe("committed");
			const ordinary = await ordinaryFinish(context);
			const invited = await linkRows(context, context.claimant);
			expect(Object.values(invited).every((rows) => (rows as unknown[]).length === 1)).toBe(true);
			expect(invited).toEqual(await linkRows(context, ordinary));
		}));
}

const FORCED = { sql: "SELECT json_extract('{}', 'forced')", values: [] };

function registerFailures(run: Run) {
	// It repeats the whole completion once for each statement, about 50 times.
	it(
		"writes nothing when any statement fails, and the same request finishes later",
		{
			timeout: 60_000,
		},
		() =>
			finishing(run, async (c) => {
				const { context, backend } = c;
				const before = await database(context);
				let sent = 0;
				let at = 0;
				const failing = {
					...backend,
					batch: (statements: AuthLinkStatement[]) => {
						sent = statements.length;
						return backend.batch([...statements.slice(0, at), FORCED, ...statements.slice(at)]);
					},
				};
				for (; at <= Math.max(sent, 1); at += 1)
					await expect(completionFor(c, failing).complete(c.request)).rejects.toThrow();
				expect(at).toBeGreaterThan(40);
				expect(await database(context)).toEqual(before);
				expect(await attempts(context)).toMatchObject([{ state: "confirmed" }]);
				expect(await c.complete(c.request)).toBe("committed");
			}),
	);
}

export function registerFirstTimeInvitationCompletionTests(run: Run) {
	registerFinish(run);
	registerPlans(run);
	registerSameRecords(run);
	registerFailures(run);
}
