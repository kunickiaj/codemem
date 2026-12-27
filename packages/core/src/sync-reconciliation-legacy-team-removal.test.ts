import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { copyRemovedHere, recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { backfillScopeIds, ensureScopeBackfillScopes } from "./scope-backfill.js";
import { isScopeDeviceAdmissionRefused } from "./scope-device-admission.js";
import {
	getCachedScopeAuthorization,
	getEffectiveCachedScopeAuthorization,
} from "./scope-membership-cache-read.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "./scope-membership-cache-test-fixtures.js";
import { syncPassPreflight } from "./sync-pass.js";
import {
	applyReplicationOps,
	diagnoseStalePeerReceivedRows,
	filterReplicationOpsForSyncWithStatus,
	type ReconcileStalePeerReceivedRowsOptions,
	reconcileStalePeerReceivedRows,
} from "./sync-replication.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { initTestSchemaWithPeers, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/*
 * This device's person is removed from a Team. New sharing stops at once. The legacy review is a
 * list on this device of copies shared before Spaces, so a Team Project in it doesn't show that
 * the Team shared any of those copies, and the removal alone is no reason to delete them.
 */

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const LOCAL = "device-local";
const PEER = "device-peer";
const REVIEW = "legacy-shared-review";
const TEAM_SPACE = "team-space";
const COORDINATOR = "https://coord.example.test";
const TEAM_PROJECT = "https://git.example.invalid/team/project.git";
const OTHER_PROJECT = "https://git.example.invalid/person/own.git";

type CleanupOptions = Omit<ReconcileStalePeerReceivedRowsOptions, "localDeviceId">;
type Fields = Record<string, string | number | null>;

const NARROWED: CleanupOptions = { peerDeviceId: PEER, onlyDeletableScopes: true };
const PASSES: Array<{ pass: string; options: CleanupOptions }> = [
	{ pass: "a full pass", options: {} },
	{ pass: "a pass over one peer", options: { peerDeviceId: PEER } },
	{ pass: "the narrowed pass that sync runs", options: NARROWED },
];

let db: InstanceType<typeof Database>;
let team: string;

function insert(table: string, values: Fields): number {
	const columns = Object.keys(values);
	const sql = `INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
	return Number(db.prepare(sql).run(...Object.values(values)).lastInsertRowid);
}

const times = { created_at: NOW, updated_at: NOW };

function addTeamMember(identityId: string, deviceId: string) {
	const policy = { status: "active", provenance: "test", revision: "r1" };
	const managed = { ...policy, migration_state: "user_managed", ...times };
	insert("actors", {
		actor_id: identityId,
		display_name: identityId,
		is_local: deviceId === LOCAL ? 1 : 0,
		status: "active",
		...times,
	});
	insert("identity_devices", {
		device_id: deviceId,
		identity_id: identityId,
		display_name: deviceId,
		idempotency_key: `binding-${deviceId}`,
		...managed,
	});
	insert("policy_team_memberships", {
		team_id: team,
		identity_id: identityId,
		role: "member",
		idempotency_key: `membership-${identityId}`,
		...managed,
	});
}

function addSpace(scopeId: string, devices: string[]) {
	const authority = { coordinator_id: COORDINATOR, group_id: "group-a" };
	insert("replication_scopes", {
		scope_id: scopeId,
		label: scopeId,
		kind: "team",
		authority_type: "coordinator",
		membership_epoch: 0,
		status: "active",
		...authority,
		...times,
	});
	for (const device of devices) addMembership(scopeId, device, "active", authority);
}

function addMembership(scopeId: string, deviceId: string, status: string, fields: Fields = {}) {
	insert("scope_memberships", {
		scope_id: scopeId,
		device_id: deviceId,
		role: "member",
		status,
		membership_epoch: 0,
		updated_at: NOW,
		...fields,
	});
}

function mapProject(project: string, scopeId: string) {
	const source = { priority: 0, source: "user", ...times };
	insert("project_scope_mappings", {
		workspace_identity: project,
		project_pattern: project,
		scope_id: scopeId,
		...source,
	});
}

/** A copy received from the peer, whose title and import key are its label. */
function receive(label: string, scopeId: string | null, project: string, fields: Fields = {}) {
	const session_id = insert("sessions", { started_at: NOW, cwd: "", project });
	return insert("memory_items", {
		session_id,
		kind: "discovery",
		title: label,
		body_text: "Body",
		metadata_json: "{}",
		visibility: "shared",
		import_key: label,
		origin_device_id: PEER,
		scope_id: scopeId,
		project,
		rev: 1,
		active: 1,
		...times,
		...fields,
	});
}

const receivePair = (scopeId: string | null) => [
	receive("team", scopeId, TEAM_PROJECT),
	receive("unrelated", scopeId, OTHER_PROJECT),
];

function removeFromTeam() {
	const removal = {
		group_id: "group-a",
		team_id: team,
		identity_id: "identity-local",
		removal_seq: 1,
		removed_at: NOW,
		removed_by_device_id: null,
	};
	const input = { coordinatorId: COORDINATOR, groupId: "group-a", removals: [removal], now: NOW };
	expect(applyTeamMemberRemovals(db, input).revoked).toHaveLength(1);
}

const labels = () =>
	db.prepare("SELECT title FROM memory_items WHERE active = 1 ORDER BY id").pluck().all();
const stored = () =>
	["memory_items", "replication_ops", "scope_memberships", "recipient_policy_deny_overlays"].map(
		(table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);
const refused = (scopeId: string) =>
	isScopeDeviceAdmissionRefused(db, { scopeId, deviceId: LOCAL });
const proven = (scopeId: string, deviceId: string) =>
	getEffectiveCachedScopeAuthorization(db, {
		scopeId,
		deviceId,
		expectedPublicKey: CANONICAL_PUBLIC_KEY,
	}).authorized;

/** Cleans up. The preview just before has to predict the result without changing anything. */
function cleanUp(options: CleanupOptions = {}) {
	const input = { localDeviceId: LOCAL, ...options };
	const before = stored();
	const preview = diagnoseStalePeerReceivedRows(db, input);
	expect(stored()).toEqual(before);
	const { deleted, deleted_memory_ids, ...rest } = reconcileStalePeerReceivedRows(db, input);
	expect(preview).toEqual({
		...rest,
		would_delete: deleted,
		would_delete_memory_ids: deleted_memory_ids,
	});
	return { deleted, ...rest };
}

/** How often one cleanup reads whether a policy refuses a scope to a device. */
function policyReads(options: CleanupOptions): number {
	const prepare = vi.spyOn(db, "prepare");
	reconcileStalePeerReceivedRows(db, { localDeviceId: LOCAL, ...options });
	const reads = prepare.mock.calls.filter(([sql]) =>
		/FROM recipient_policy_deny_overlays/.test(sql),
	).length;
	prepare.mockRestore();
	expect(reads).toBeGreaterThan(0);
	return reads;
}

const REFUSE_REVIEW = `INSERT INTO recipient_policy_deny_overlays(canonical_project_identity, scope_id,
	device_id, generation, reason_code, created_at, updated_at)
	VALUES ('${TEAM_PROJECT}', '${REVIEW}', '${LOCAL}', 1, 'pending_revoke', '${NOW}', '${NOW}')`;
const changeReview = (assignment: string) =>
	`UPDATE replication_scopes SET ${assignment} WHERE scope_id = '${REVIEW}'`;
const ARCHIVE_REVIEW = changeReview("status = 'archived'");
const MANAGE_REVIEW = changeReview("authority_type = 'coordinator'");

beforeEach(async () => {
	db = new Database(":memory:");
	initTestSchemaWithPeers(db, [PEER]);
	recordTestLocalIdentity(db, LOCAL);
	team = linkTeamToCoordinatorGroup(db, {
		candidateId: "candidate-a",
		coordinatorId: COORDINATOR,
		groupId: "group-a",
	});
	insert("policy_teams", {
		team_id: team,
		display_name: "Team",
		status: "active",
		provenance: "test",
		revision: "r1",
		migration_state: "user_managed",
		idempotency_key: "team",
		...times,
	});
	addTeamMember("identity-local", LOCAL);
	addTeamMember("identity-peer", PEER);
	insert("project_recipients", {
		canonical_project_identity: TEAM_PROJECT,
		recipient_kind: "team",
		recipient_id: team,
		status: "active",
		provenance: "test",
		policy_revision: "r1",
		migration_state: "completed",
		idempotency_key: "recipient-team",
		...times,
	});
	addSpace(TEAM_SPACE, [LOCAL, PEER]);
	mapProject(TEAM_PROJECT, TEAM_SPACE);
	await refreshTestScopeRows(db);
	ensureScopeBackfillScopes(db, NOW);
});

afterEach(() => db.close());

describe.each(PASSES)("after a Team removal, $pass", ({ options }) => {
	it.each([
		{ placement: "filed in the review", first: REVIEW, second: REVIEW },
		{ placement: "not sorted yet", first: null, second: null },
		{ placement: "only partly sorted", first: REVIEW, second: null },
	])("keeps copies $placement, and keeps them once sorted", ({ first, second }) => {
		receive("team", first, TEAM_PROJECT);
		receive("unrelated", second, OTHER_PROJECT);
		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		removeFromTeam();
		const before = stored();

		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		expect(stored()).toEqual(before);

		backfillScopeIds(db);
		expect(db.prepare("SELECT DISTINCT scope_id FROM memory_items").pluck().all()).toEqual([
			REVIEW,
		]);
		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		expect(labels()).toEqual(["team", "unrelated"]);
	});

	it("keeps copies when only a mapping places the Team's Project in the review", () => {
		mapProject(TEAM_PROJECT, REVIEW);
		receive("unrelated", REVIEW, OTHER_PROJECT);
		receive("unsorted", null, OTHER_PROJECT);
		removeFromTeam();
		expect(refused(REVIEW)).toBe(true);

		expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });
		expect(labels()).toEqual(["unrelated", "unsorted"]);
	});

	it("still deletes the copies that other evidence covers", () => {
		addSpace("space-not-a-member", [PEER]);
		receivePair(REVIEW);
		receive("local only", "local-default", OTHER_PROJECT);
		receive("private", null, OTHER_PROJECT, { visibility: "private" });
		receive("private in review", REVIEW, TEAM_PROJECT, { visibility: "private" });
		receive("not a member", "space-not-a-member", OTHER_PROJECT);
		removeFromTeam();

		expect(cleanUp(options)).toMatchObject({ deleted: 4, ambiguous: [] });
		expect(labels()).toEqual(["team", "unrelated"]);
	});

	it.each([
		{ reason: "a policy refuses it to this device", change: REFUSE_REVIEW },
		{ reason: "it was archived", change: ARCHIVE_REVIEW },
		{ reason: "a coordinator manages it", change: MANAGE_REVIEW },
	])("deletes copies in or for the review when $reason too", ({ change }) => {
		receivePair(REVIEW);
		receive("unsorted", null, OTHER_PROJECT);
		removeFromTeam();
		db.exec(change);

		expect(cleanUp(options)).toMatchObject({ deleted: 3, ambiguous: [] });
		expect(labels()).toEqual([]);
	});

	it.each([
		{ recorded: "a pending membership", status: "pending" },
		{ recorded: "an active membership", status: "active" },
		{ recorded: "an inactive membership", status: "inactive" },
		{ recorded: "a revoked membership", status: "revoked" },
		{ recorded: "an outdated one", status: "active", change: changeReview("membership_epoch = 2") },
		{ recorded: "one, and it was archived", status: "active", change: ARCHIVE_REVIEW },
		{ recorded: "one, and a coordinator manages it", status: "revoked", change: MANAGE_REVIEW },
		{ recorded: "one, and a policy refuses it", status: "revoked", change: REFUSE_REVIEW },
	])("only reports copies when the review has $recorded", ({ status, change }) => {
		const [filed] = receivePair(REVIEW);
		const unsorted = receive("unsorted", null, OTHER_PROJECT);
		removeFromTeam();
		addMembership(REVIEW, LOCAL, status);
		if (change) db.exec(change);
		const before = stored();

		const { deleted, ambiguous } = cleanUp(options);

		expect(deleted).toBe(0);
		const report = { origin_device_id: PEER, reason: "authorization_unknown" };
		expect(ambiguous).toEqual([
			{ memory_id: filed, import_key: "team", scope_id: REVIEW, ...report },
			{ memory_id: Number(filed) + 1, import_key: "unrelated", scope_id: REVIEW, ...report },
			{ memory_id: unsorted, import_key: "unsorted", scope_id: null, ...report },
		]);
		expect(stored()).toEqual(before);
	});

	it.each([
		{ membership: "no", status: null, deleted: 1, reported: 0 },
		{ membership: "an active", status: "active", deleted: 0, reported: 1 },
		{ membership: "a revoked", status: "revoked", deleted: 0, reported: 1 },
	])("decides a Team Space with $membership membership as before", (expected) => {
		db.prepare("DELETE FROM scope_memberships WHERE device_id = ?").run(LOCAL);
		if (expected.status) addMembership(TEAM_SPACE, LOCAL, expected.status);
		receive("in the Team's Space", TEAM_SPACE, TEAM_PROJECT);
		removeFromTeam();

		const { deleted, ambiguous } = cleanUp(options);

		expect(deleted).toBe(expected.deleted);
		expect(ambiguous).toHaveLength(expected.reported);
	});

	it("decides about the review once, however many copies wait there", () => {
		receivePair(REVIEW);
		removeFromTeam();
		const few = policyReads(options);
		for (let copy = 0; copy < 40; copy += 1) receive(`copy ${copy}`, REVIEW, TEAM_PROJECT);

		expect(policyReads(options)).toBe(few);
		expect(labels()).toHaveLength(42);
	});
});

describe("the row limit after a Team removal", () => {
	beforeEach(() => {
		receivePair(REVIEW);
		receive("unsorted", null, TEAM_PROJECT);
		removeFromTeam();
	});

	it("isn't used up by kept copies in the narrowed pass", () => {
		addSpace("space-not-a-member", [PEER]);
		receive("not a member", "space-not-a-member", OTHER_PROJECT);

		const result = cleanUp({ ...NARROWED, maxRows: 1 });

		expect(result).toMatchObject({ checked: 1, deleted: 1, retained: 0 });
		expect(labels()).toEqual(["team", "unrelated", "unsorted"]);
	});

	it("still reaches a copy the narrowed pass has to report", () => {
		const keyless = receive("keyless", REVIEW, OTHER_PROJECT, { import_key: null });

		expect(cleanUp({ ...NARROWED, maxRows: 1 })).toMatchObject({
			checked: 1,
			deleted: 0,
			ambiguous: [{ memory_id: keyless, reason: "missing_import_key" }],
		});
	});

	it("counts kept copies as checked and retained in a full pass", () => {
		expect(cleanUp({ maxRows: 2 })).toMatchObject({ checked: 2, deleted: 0, retained: 2 });
		expect(cleanUp()).toMatchObject({ checked: 3, deleted: 0, retained: 3 });
	});
});

function applyChecked(ops: ReplicationOp[]) {
	return applyReplicationOps(db, ops, LOCAL, undefined, {
		...pairedSender(db, PEER),
		inboundScopeValidation: { peerDeviceId: PEER, enabled: true },
	});
}

const fromPeer = { active: 1, origin_device_id: PEER, ...times };

describe("keeping a copy after a Team removal", () => {
	function op(opType: string, fields: Partial<ReplicationOp>): ReplicationOp {
		return {
			op_id: `${opType}-${fields.scope_id}`,
			entity_type: "memory_item",
			entity_id: "team",
			op_type: opType,
			payload_json: null,
			clock_rev: 2,
			clock_updated_at: LATER,
			clock_device_id: PEER,
			device_id: PEER,
			created_at: LATER,
			scope_id: REVIEW,
			...fields,
		};
	}

	const upsert = (label: string, scopeId: string, project: string) =>
		op("upsert", {
			op_id: label,
			entity_id: label,
			scope_id: scopeId,
			payload_json: JSON.stringify({
				...{ kind: "discovery", title: label, body_text: "Body", ...fromPeer },
				...{ visibility: "shared", scope_id: scopeId, project, import_key: label },
			}),
		});

	it("leaves the Team's access refused from the moment of the removal", () => {
		receivePair(REVIEW);
		expect([proven(TEAM_SPACE, LOCAL), proven(TEAM_SPACE, PEER)]).toEqual([true, true]);
		removeFromTeam();

		for (const _pass of ["before cleanup", "after cleanup"]) {
			expect([proven(TEAM_SPACE, LOCAL), proven(TEAM_SPACE, PEER)]).toEqual([false, true]);
			expect([refused(TEAM_SPACE), refused(REVIEW)]).toEqual([true, true]);
			expect(getCachedScopeAuthorization(db, { scopeId: REVIEW, deviceId: LOCAL })).toMatchObject({
				authorized: false,
				state: "policy_denied",
				membership: null,
			});
			cleanUp(NARROWED);
		}
		expect(labels()).toEqual(["team", "unrelated"]);
	});

	it("accepts nothing new and offers the kept copies to no one", () => {
		receivePair(REVIEW);
		const earlier = upsert("earlier", TEAM_SPACE, TEAM_PROJECT);
		expect(applyChecked([earlier])).toMatchObject({ applied: 1, rejected: 0 });
		removeFromTeam();
		cleanUp(NARROWED);

		for (const [scopeId, project, reason] of [
			[TEAM_SPACE, TEAM_PROJECT, "receiver_not_member"],
			[REVIEW, TEAM_PROJECT, "missing_scope"],
			[REVIEW, OTHER_PROJECT, "missing_scope"],
		] as const)
			expect(applyChecked([upsert(`new-${scopeId}`, scopeId, project)])).toMatchObject({
				applied: 0,
				rejections: [{ reason }],
			});
		expect(labels()).toEqual(["team", "unrelated", "earlier"]);

		syncPassPreflight(db, { maxRuntimeMs: 60_000 });
		const kept = db
			.prepare("SELECT * FROM replication_ops WHERE scope_id = ?")
			.all(REVIEW) as ReplicationOp[];
		expect(kept.map((row) => row.entity_id)).toEqual(["team", "unrelated"]);
		const [offered] = filterReplicationOpsForSyncWithStatus(db, kept, PEER, {
			localDeviceId: LOCAL,
			supportsReassignScope: true,
		});
		expect(offered).toEqual([]);
	});

	it.each(["absent", "revoked"])(
		"applies an internal delete without inbound validation when membership is %s",
		(membership) => {
			receivePair(REVIEW);
			removeFromTeam();
			if (membership === "revoked") addMembership(REVIEW, LOCAL, membership);
			cleanUp(NARROWED);

			expect(applyReplicationOps(db, [op("delete", {})], LOCAL)).toMatchObject({ applied: 1 });
			expect(labels()).toEqual(["unrelated"]);
		},
	);

	it("rejects an ordinary inbound delete but applies validated cleanup to that copy only", () => {
		receivePair(REVIEW);
		removeFromTeam();
		cleanUp(NARROWED);

		expect(applyChecked([op("delete", {})])).toMatchObject({
			applied: 0,
			rejections: [{ reason: "missing_scope" }],
		});
		expect(labels()).toEqual(["team", "unrelated"]);

		const cleanup = op("access_cleanup", {
			scope_id: "local-default",
			payload_json: JSON.stringify({ cleanup_scope_id: REVIEW, reason: "revoked" }),
		});
		expect(applyChecked([cleanup])).toMatchObject({ applied: 1, rejected: 0 });
		expect(labels()).toEqual(["unrelated"]);
	});

	it.each(["before", "after"])(
		"leaves a copy removed here %s the Team removal as it is",
		(order) => {
			const [id] = receivePair(REVIEW) as [number, number];
			const removeHere = db.transaction(() => {
				db.prepare("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?").run(
					LATER,
					id,
				);
				recordCopyRemovedHere(db, id);
			});
			if (order === "after") removeFromTeam();
			removeHere();
			if (order === "before") removeFromTeam();

			for (const { options } of PASSES)
				expect(cleanUp(options)).toMatchObject({ deleted: 0, ambiguous: [] });

			expect(copyRemovedHere(db, id)).toBe(true);
			expect(labels()).toEqual(["unrelated"]);
		},
	);
});
