import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	encodeCoordinatorAuthProof32,
	hashCoordinatorAuthProofBytes32,
} from "./coordinator-auth-proof.js";
import {
	confirmDeviceRejoinAttempt,
	readDeviceRejoinConfirmation,
} from "./coordinator-device-rejoin-confirmation.js";
import {
	prepareConfirmation,
	type RejoinConfirmationFixture,
	confirmationScope as scope,
} from "./coordinator-device-rejoin-confirmation-test-harness.js";
import { finalizeDeviceRejoin } from "./coordinator-device-rejoin-finalize.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { captureEnrollmentBatch } from "./coordinator-enrollment-receipt-test-fixtures.js";
import {
	addedByEvent,
	type Query,
	relinkAccount,
	teamSpace,
} from "./coordinator-event-grants-test-fixture.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import { planSpaceAudience } from "./coordinator-space-audience-plan.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Fixture = RejoinConfirmationFixture & { batch: AuthLinkBackend["batch"] };

export async function signedFinalize(
	db: RejoinConfirmationFixture,
	options: { turnedOffGroup?: true } = {},
) {
	const pair = generateKeyPairSync("ed25519");
	const raw = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	const wire = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), raw]);
	const publicKey = `ssh-ed25519 ${wire.toString("base64")}`;
	const keyId = await ed25519KeyId(publicKey);
	if (!keyId) throw new Error("Fixture key could not be parsed");
	const fingerprint = fingerprintPublicKey(publicKey);
	const key = { publicKey, keyId, fingerprint };
	await prepareConfirmation(db, { key, alias: true, ...options });
	const review = await readDeviceRejoinConfirmation(db, scope);
	if (!review) throw new Error("Fixture could not be reviewed");
	const token = new Uint8Array(32).fill(7);
	const completion = encodeCoordinatorAuthProof32(token);
	const completionSecretHash = await hashCoordinatorAuthProofBytes32(token);
	expect(
		await confirmDeviceRejoinAttempt(
			{ first: db.first, run: db.changed },
			{ ...scope, confirmation: review.confirmation, completionSecretHash },
		),
	).toBe(true);
	const deviceId = "removed";
	const proof = JSON.stringify([
		"codemem-device-rejoin-finalize-v1",
		scope.coordinatorId,
		scope.origin,
		scope.authConfigRevision,
		scope.attemptId,
		deviceId,
		publicKey,
		keyId,
		fingerprint,
		scope.issuer,
		"identity-a",
		"binding",
		"digest",
		review.confirmation,
		completion,
	]);
	return {
		attemptId: scope.attemptId,
		deviceId,
		completion,
		signature: sign(null, Buffer.from(proof), pair.privateKey).toString("base64url"),
	};
}

function effects(db: Fixture) {
	return db.first({
		sql: `SELECT
		(SELECT state FROM coordinator_device_rejoin_attempts) AS attempt,
		(SELECT count(*) FROM coordinator_device_removals WHERE lifted_at IS NOT NULL) AS lifted,
		(SELECT json_group_array(device_id) FROM enrolled_devices) AS devices,
		(SELECT count(*) FROM coordinator_device_rejoin_audit_log) AS audit`,
		values: [],
	});
}

function backend(db: Fixture): AuthLinkBackend {
	return { first: db.first, run: db.changed, batch: db.batch };
}

export function registerRejoinFinalizeTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	registerFinalizeSuccess(withFixture);
	registerFinalizeAccess(withFixture);
	registerFinalizeSkippedGroup(withFixture);
	registerFinalizeClosedGroup(withFixture);
	registerFinalizeRollback(withFixture);
	registerFinalizeLimitTest(withFixture);
	registerFinalizeRaceTests(withFixture);
	registerFinalizeReceiptTests(withFixture);
}

function registerFinalizeSuccess(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("lifts exact tombstones and enrolls the signed device once", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const wrong = { ...input, signature: input.signature.slice(1) };
			expect(await finalizeDeviceRejoin(backend(db), scope, wrong)).toEqual({
				kind: "unavailable",
			});
			expect(
				await finalizeDeviceRejoin(backend(db), { ...scope, now: scope.now + 600_000 }, input),
			).toEqual({ kind: "unavailable" });
			expect(await effects(db)).toEqual({
				attempt: "confirmed",
				lifted: 0,
				devices: "[]",
				audit: 0,
			});
			const counts: number[] = [];
			const result = await finalizeDeviceRejoin(
				captureEnrollmentBatch(backend(db), counts),
				scope,
				input,
			);
			expect(counts).toEqual([1]);
			expect(result).toMatchObject({
				kind: "finalized",
				receipt: {
					device_id: "removed",
					lifted_removal_seqs: [1, 2],
					group_ids: ["group-a"],
				},
			});
			expect(await effects(db)).toEqual({
				attempt: "finalized",
				lifted: 2,
				devices: '["removed"]',
				audit: 1,
			});
			expect(await finalizeDeviceRejoin(backend(db), scope, input)).toMatchObject({
				...result,
				kind: "prior_commit",
			});
		}));
}

/** A Space in an adopted group. It names a Team that admits the device that rejoins. */
async function rejoinTeam(db: Fixture) {
	const readBatch = async <T>(statements: AuthLinkStatement[]) =>
		((await db.batch(statements)) as (T[] | { results: T[] })[]).map((result) =>
			Array.isArray(result) ? result : result.results,
		);
	const query: Query = async (sql, ...values) => {
		if (/^\s*SELECT/u.test(sql)) return (await readBatch([{ sql, values }]))[0] ?? [];
		await db.run(sql, ...values);
		return [];
	};
	const { coordinatorId } = scope;
	const group = { groupId: "group-a", coordinatorId, identityId: "identity-a" };
	return { readBatch, query, group, scopeId: await teamSpace(query, group) };
}

/** An admin adds the device that has rejoined back to the Space where its access had ended. */
async function addBack(store: Parameters<typeof commitSpaceAudience>[0]) {
	const entries = [{ kind: "team", teamId: "group-a-event-team" }] as const;
	const returning = ["removed"];
	const edit = { groupId: "group-a", scopeId: "ended", revision: 1, entries, returning };
	const planned = await planSpaceAudience(store, edit);
	if (!("plan" in planned)) throw new Error(planned.reason);
	expect(planned.plan).toMatchObject({
		returning: [{ deviceId: "removed", removal: { liftedAt: expect.any(String) } }],
	});
	const { publicKey } = planned.enrollments.find((row) => row.deviceId === "removed") ?? {};
	const signedBy = { deviceId: "removed", publicKey: publicKey ?? "" };
	const review = { digest: planned.plan.digest, adminDevicesUpgraded: true, signedBy };
	expect(await commitSpaceAudience(store, { ...edit, ...review })).toMatchObject({
		kind: "committed",
		gains: ["removed"],
	});
}

function registerFinalizeAccess(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("adds the device to a Space of its Team, unless its access there has ended", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const { readBatch, query, group, scopeId } = await rejoinTeam(db);
			await query(
				`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
				 membership_epoch, created_at, updated_at)
				 SELECT 'ended', label, kind, group_id, coordinator_id, 2, 'then', 'then'
				 FROM coordinator_scopes WHERE scope_id = ?`,
				scopeId,
			);
			await query(
				"INSERT INTO coordinator_managed_scopes VALUES ('ended', ?, 'group-a', 1)",
				group.coordinatorId,
			);
			await query(`INSERT INTO coordinator_space_audience_entries
			 SELECT 'ended', kind, subject_id, NULL, NULL FROM coordinator_space_audience_entries`);
			await query(`INSERT INTO coordinator_scope_memberships
			 (scope_id, device_id, status, membership_epoch, updated_at)
			 VALUES ('ended', 'removed', 'revoked', 3, 'then')`);

			const result = await finalizeDeviceRejoin({ ...backend(db), readBatch }, scope, input);

			expect(result).toMatchObject({ kind: "finalized" });
			expect(await addedByEvent(query, scopeId)).toEqual([
				{ deviceId: "removed", status: "active", event: "device_rejoined" },
			]);
			expect(await addedByEvent(query, "ended")).toMatchObject([{ status: "revoked" }]);
			await addBack({ first: db.first, readBatch, batch: db.batch });
		}));

	it.each([
		["nothing when the person links another account", "second", []],
		[
			"the device when the person links the same account",
			"first",
			[{ deviceId: "removed", status: "active", event: "device_rejoined" }],
		],
	])("adds %s again right after the rejoin", (_name, account, added) =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const { readBatch: read, query, group, scopeId } = await rejoinTeam(db);
			let relinked = 0;
			const readBatch = async <T>(statements: AuthLinkStatement[]) => {
				if (relinked === 0) {
					relinked += 1;
					await query("UPDATE coordinator_auth_account_links SET subject = 'identity-a-first'");
					await relinkAccount(query, group, { account, link: "next" });
				}
				return read<T>(statements);
			};

			const result = await finalizeDeviceRejoin({ ...backend(db), readBatch }, scope, input);

			expect(result).toMatchObject({ kind: "finalized" });
			const subjects = (table: string) =>
				query(`SELECT subject FROM coordinator_auth_account_${table}`);
			expect(await subjects("links")).toEqual([{ subject: `identity-a-${account}` }]);
			expect(await subjects("connection_history")).toHaveLength(1);
			expect(await addedByEvent(query, scopeId)).toEqual(added);
		}),
	);
}

function registerFinalizeSkippedGroup(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	// A removal that is still active in any group refuses the key everywhere, so all are lifted.
	it("lifts the removal of a group with the key turned off, and leaves that group as it is", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db, { turnedOffGroup: true });

			const result = await finalizeDeviceRejoin(backend(db), scope, input);

			expect(result).toMatchObject({
				kind: "finalized",
				receipt: { lifted_removal_seqs: [1, 2, 3], group_ids: ["group-a"] },
			});
			const enrollments = await db.first({
				sql: `SELECT json_group_array(json_array(group_id, device_id, enabled)) AS rows
				FROM (SELECT * FROM enrolled_devices ORDER BY group_id)`,
				values: [],
			});
			expect(enrollments).toEqual({ rows: '[["group-a","removed",1],["group-b","twin",0]]' });
		}));
}

function registerFinalizeClosedGroup(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it.each(["before the request", "between the read and the batch"])(
		"refuses to bring back access in a group that is frozen %s",
		(when) =>
			withFixture(async (db) => {
				const input = await signedFinalize(db);
				await db.run(`INSERT INTO coordinator_scopes(scope_id, label, group_id, created_at, updated_at)
				 VALUES ('space', 'Space', 'group-a', 'then', 'then')`);
				await db.run(`INSERT INTO coordinator_scope_memberships(scope_id, device_id, updated_at)
				 VALUES ('space', 'removed', 'then')`);
				const freeze = () =>
					closeGroup(async (sql, ...v) => db.run(sql, ...v), "group-a", "frozen");
				const late = backend(db);
				late.batch = async (statements) => {
					await freeze();
					return db.batch(statements);
				};
				if (when === "before the request") await freeze();

				const refused = await finalizeDeviceRejoin(
					when === "before the request" ? backend(db) : late,
					scope,
					input,
				);

				expect(refused).toEqual({ kind: "refused", reason: "retry" });
				expect(await effects(db)).toMatchObject({ attempt: "confirmed", lifted: 0, devices: "[]" });
				await db.run("DELETE FROM coordinator_group_access");
				expect(await finalizeDeviceRejoin(backend(db), scope, input)).toMatchObject({
					kind: "finalized",
				});
			}),
	);
}

function registerFinalizeRollback(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("rolls back the finalized attempt and tombstone lifts if enrollment writes no row", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			await db.run(`CREATE TRIGGER fixture_skip_rejoin BEFORE INSERT ON enrolled_devices
		WHEN NEW.device_id = 'removed' BEGIN SELECT RAISE(IGNORE); END`);
			expect(await finalizeDeviceRejoin(backend(db), scope, input)).toEqual({
				kind: "refused",
				reason: "retry",
			});
			expect(await effects(db)).toEqual({
				attempt: "confirmed",
				lifted: 0,
				devices: "[]",
				audit: 0,
			});
		}));
}

function registerFinalizeLimitTest(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("checks the Identity's daily limit inside the commit", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const b = backend(db);
			b.batch = async (statements) => {
				await db.run(
					`INSERT INTO coordinator_device_rejoin_audit_log
			(coordinator_id,event_id,attempt_id,identity_id,device_id,binding_id,group_count,finalized_at_ms)
			SELECT 'coordinator-a',value,value,'identity-a','earlier','other-binding',1,?
			FROM json_each('["old-a","old-b","old-c"]')`,
					scope.now - 1,
				);
				return db.batch(statements);
			};
			expect(await finalizeDeviceRejoin(b, scope, input)).toEqual({
				kind: "refused",
				reason: "daily_limit",
			});
			expect(await effects(db)).toEqual({
				attempt: "confirmed",
				lifted: 0,
				devices: "[]",
				audit: 3,
			});
		}));
}

function registerFinalizeReceiptTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it("replays only a verified receipt without writing, even after a later removal", () =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const b = backend(db);
			const result = await finalizeDeviceRejoin(b, scope, input);
			if (result.kind !== "finalized") throw new Error("Expected verified finalize");
			await db.run(`INSERT INTO coordinator_device_removals
			 (removal_id,group_id,device_id,public_key,fingerprint,key_id,identity_id,removed_at)
			 SELECT 'later',group_id,device_id,public_key,fingerprint,key_id,identity_id,'later'
			 FROM enrolled_devices WHERE device_id='removed'`);
			await db.run("DELETE FROM enrolled_devices WHERE device_id='removed'");
			b.batch = async () => {
				throw new Error("Receipt read attempted a write");
			};
			const late = { ...scope, now: scope.now + 600_000 };
			expect(await finalizeDeviceRejoin(b, late, input)).toEqual({
				kind: "prior_commit",
				receipt: result.receipt,
			});
			expect(
				await finalizeDeviceRejoin(b, late, { ...input, signature: input.signature.slice(1) }),
			).toEqual({ kind: "unavailable" });
			expect(
				await finalizeDeviceRejoin(b, { ...late, authConfigRevision: "f".repeat(64) }, input),
			).toEqual({ kind: "unavailable" });
			expect(await effects(db)).toEqual({
				attempt: "finalized",
				lifted: 2,
				devices: "[]",
				audit: 1,
			});
		}));
}

function registerFinalizeRaceTests(
	withFixture: (use: (db: Fixture) => Promise<void>) => Promise<void>,
) {
	it.each([
		["link revoked", "account_not_linked"],
		["group archived", "no_destination"],
		["grant added", "removal_changed"],
	] as const)("refuses when the %s just before the batch", (scenario, reason) =>
		withFixture(async (db) => {
			const input = await signedFinalize(db);
			const b = backend(db);
			b.batch = async (statements) => {
				if (scenario === "link revoked")
					await db.run("UPDATE coordinator_auth_account_links SET revoked_at_ms=?", scope.now);
				else if (scenario === "group archived")
					await db.run("UPDATE groups SET archived_at='then'");
				else
					await db.run(`INSERT INTO coordinator_identity_group_grants
				(coordinator_id,identity_id,group_id,status,revision,source_kind,source_receipt_id,created_at)
				VALUES ('coordinator-a','identity-a','group-a','active',1,'controller_attestation','grant','then')`);
				return db.batch(statements);
			};
			expect(await finalizeDeviceRejoin(b, scope, input)).toEqual({ kind: "refused", reason });
			expect(await effects(db)).toEqual({
				attempt: "confirmed",
				lifted: 0,
				devices: "[]",
				audit: 0,
			});
		}),
	);
}
