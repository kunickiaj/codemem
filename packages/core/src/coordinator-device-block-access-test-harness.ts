import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	audienceRun,
	choose,
	deny,
	identity,
	removePerson,
	setEnrollment,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { DeviceRevocationOperations } from "./coordinator-device-revocation.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { commitSpaceAudience } from "./coordinator-space-audience-commit.js";
import {
	AUDIT,
	type Editor,
	editorRun,
	refused,
	reviewed,
	storedEndings,
} from "./coordinator-space-audience-commit-test-harness.js";
import {
	adoptSpace,
	denySpace,
	storeEntry,
} from "./coordinator-space-audience-plan-test-harness.js";
import { activeIn } from "./coordinator-team-member-removal-access-test-harness.js";
import { join, managedSpace } from "./coordinator-team-roster-plan-test-harness.js";

type Device = Awaited<ReturnType<Editor["device"]>>;
type DeviceOptions = Parameters<Editor["device"]>[1];
type Run = (test: (editor: Editor) => Promise<void>) => Promise<void>;
type WithFixture = (use: (db: AudienceFixture) => Promise<void>) => Promise<void>;

export function blockOperations(db: Pick<AudienceFixture, "batch">) {
	const batch = (statements: { sql: string; values: (string | null)[]; read?: boolean }[]) =>
		db.batch(
			statements.map((statement) => ({ ...statement, values: statement.values as string[] })),
		);
	return new DeviceRevocationOperations({
		batch,
		all: async (statement) => (await batch([statement]))[0],
	});
}

export const blockOf = ({ groupId, deviceId, publicKey, entry }: Device) => ({
	groupId,
	deviceId,
	publicKey,
	fingerprint: entry.keyFingerprint,
	actorId: "operator",
});
export const block = (db: Pick<AudienceFixture, "batch">, device: Device) =>
	blockOperations(db).createDeviceRevocation(blockOf(device));

const blocksOf = ({ db }: AudienceContext, { deviceId }: Device) =>
	db.query(
		`SELECT subject_kind AS kind FROM coordinator_device_revocations
		 WHERE evidence_device_id = ? ORDER BY 1`,
		deviceId,
	);
const BOTH_BLOCKS = [{ kind: "device_id" }, { kind: "ed25519_key" }];
const commitsOf = (db: AudienceFixture, groupId: string) =>
	db.query(
		`SELECT kind, event, subject_id, revision, plan_digest, signed_by_device_id
		 FROM coordinator_access_commits WHERE group_id = ?`,
		groupId,
	);
const blockedEvent = ({ deviceId }: Device) => ({
	kind: "event",
	event: "device_blocked",
	subject_id: deviceId,
	revision: null,
	plan_digest: null,
	signed_by_device_id: null,
});

/** What the stored ending says, with the reasons in a fixed order. */
async function endingsIn(space: Pick<Editor, "db" | "scope">) {
	return (await storedEndings(space)).map(({ commitId: _commitId, reasons, ...rest }) => ({
		...rest,
		reasons: (reasons as string[][]).map((reason) => reason.join(" ")).sort(),
	}));
}

type Tie = [
	name: string,
	/** Returns the entries that name the device, as `[kind, ID]`. */
	tie: (editor: Editor, target: Device) => Promise<string[][]>,
	options?: DeviceOptions,
];

const byDevice = async (editor: Editor, { entry, deviceId }: Device, change: object = {}) => {
	await storeEntry(editor, { ...entry, ...change });
	return ["device", deviceId];
};
const byTeam = async (editor: Editor, target: Device, mode?: Parameters<Editor["team"]>[1]) => {
	const teamId = await editor.team(target, mode);
	await storeEntry(editor, team(teamId));
	return ["team", teamId];
};
const teamId = (entry: string[]) => entry[1] as string;

const TIES: Tie[] = [
	["has no entry", async () => []],
	["has its own entry", async (editor, target) => [await byDevice(editor, target)]],
	[
		"has its own entry for an earlier key",
		async (editor, target) => [await byDevice(editor, target, { keyFingerprint: "f".repeat(64) })],
	],
	[
		"has an entry for its person",
		async (editor, { identityId }) => {
			await storeEntry(editor, identity(identityId));
			return [["identity", identityId]];
		},
	],
	[
		"has its own entry and two Teams",
		async (editor, target) => [
			await byDevice(editor, target),
			await byTeam(editor, target),
			await byTeam(editor, target, "reviewed_allowlist"),
		],
	],
	[
		"is excluded by a Team",
		async (editor, target) => {
			const entry = await byTeam(editor, target);
			await choose(editor.db, teamId(entry), target.entry, "excluded");
			return [entry];
		},
	],
	[
		"is denied for a Team and for the Space",
		async (editor, target) => {
			const entry = await byTeam(editor, target);
			await deny(editor.db, editor.scope, teamId(entry), target);
			await denySpace(editor, target);
			return [entry];
		},
	],
	[
		"belongs to someone who was removed from the Team",
		async (editor, target) => {
			const entry = await byTeam(editor, target);
			await removePerson(editor.db, editor.scope.groupId, teamId(entry), target.identityId);
			return [];
		},
	],
	[
		"has a Team without a finished roster",
		async (editor, target) => {
			const entry = await byTeam(editor, target);
			await editor.db.query(
				"UPDATE coordinator_teams SET revision = 0 WHERE team_id = ?",
				teamId(entry),
			);
			return [];
		},
	],
	[
		"is off",
		async (editor, target) => {
			await turnOff(editor.db, target);
			return [await byDevice(editor, target)];
		},
	],
	[
		"has no ownership record",
		async (editor, target) => [await byDevice(editor, target), await byTeam(editor, target)],
		{ omitBinding: true },
	],
	[
		"has a key ID that belongs to another key",
		async (editor, target) => [await byDevice(editor, target)],
		{ keyIdOverride: "0".repeat(64) },
	],
	[
		"is only enrolled in another group",
		async (editor, target) => [await byDevice(editor, target)],
		{ otherGroup: true },
	],
	[
		"shares the Space with another person's entries",
		async (editor) => {
			const other = await editor.device("other");
			await byDevice(editor, other);
			await storeEntry(editor, identity(other.identityId));
			await byTeam(editor, other);
			return [];
		},
	],
];

function registerTies(run: Run) {
	it.each(TIES)("ends the access of a device that %s", (_name, tie, options) =>
		run(async (editor) => {
			const { db, scope } = editor;
			const target = await editor.device("target", { membership: true, ...options });
			const bystander = await editor.device("bystander", { membership: true });
			const named = await tie(editor, target);

			expect(await block(db, target)).toMatchObject({ kind: "revoked" });

			expect(await activeIn(editor)).toEqual([bystander.deviceId]);
			expect(await endingsIn(editor)).toEqual([
				{
					deviceId: target.deviceId,
					blockedDeviceId: target.deviceId,
					reasons: named.map((entry) => [...entry, "device_refused"].join(" ")).sort(),
				},
			]);
			expect(await commitsOf(db, scope.groupId)).toEqual([blockedEvent(target)]);
		}),
	);
}

/** Enrolls another device ID with the key of `target`. */
async function sameKey(editor: Editor, target: Device, options: DeviceOptions = {}) {
	const twin = await editor.device("twin", { membership: true, omitBinding: true, ...options });
	await setEnrollment(
		editor.db,
		twin.deviceId,
		"public_key = ?, key_id = ?",
		target.publicKey,
		target.keyId,
	);
	return twin;
}

function registerKeys(run: Run) {
	it.each([
		["the key's ID", "public_key = public_key || ' renamed'"],
		["the key's text", "key_id = ''"],
	])("ends the access of another device ID that has the blocked key, found by %s", (_n, change) =>
		run(async (editor) => {
			const target = await editor.device("target", { membership: true });
			const twin = await sameKey(editor, target);
			await changeWithId(editor, twin, target, change);
			await byDevice(editor, twin);
			await block(editor.db, target);
			expect(await activeIn(editor)).toEqual([]);
			expect(await endingsIn(editor)).toEqual([
				{ deviceId: target.deviceId, blockedDeviceId: target.deviceId, reasons: [] },
				{
					deviceId: twin.deviceId,
					blockedDeviceId: target.deviceId,
					reasons: [`device ${twin.deviceId} device_refused`],
				},
			]);
			expect(await commitsOf(editor.db, editor.scope.groupId)).toHaveLength(1);
		}),
	);

	it("leaves a device alone that has another key under the blocked key's ID", () =>
		run(async (editor) => {
			const target = await editor.device("target", { membership: true });
			const { keyId: keyIdOverride } = target;
			const options = { membership: true, omitBinding: true, keyIdOverride };
			const other = await editor.device("other", options);
			expect(await block(editor.db, target)).toMatchObject({ kind: "revoked" });
			expect(await activeIn(editor)).toEqual([other.deviceId]);
		}));

	it("leaves a device ID alone that has the blocked key in another group only", () =>
		run(async (editor) => {
			const target = await editor.device("target", { membership: true });
			const twin = await sameKey(editor, target, { otherGroup: true });
			await block(editor.db, target);
			expect(await activeIn(editor)).toEqual([twin.deviceId]);
		}));
}

function registerLateKeys(run: Run) {
	it.each([
		["has another key", "public_key = 'other', key_id = ?"],
		["has the blocked key as other text", "public_key = public_key || ' renamed', key_id = ?"],
	])("ends nothing yet when an enrollment that %s gets the key ID after the check", (_n, change) =>
		run(async (editor) => {
			const { db } = editor;
			const target = await editor.device("target", { membership: true });
			const late = await sameKey(editor, target);
			await setEnrollment(db, late.deviceId, "key_id = ''");
			let changed = false;
			const batch: AudienceFixture["batch"] = async (statements) => {
				if (!changed && statements.length > 1) {
					changed = true;
					await setEnrollment(db, late.deviceId, change, target.keyId);
				}
				return db.batch(statements);
			};
			await expect(block({ batch }, target)).rejects.toThrow("device_revocation_incomplete");
			expect(await blocksOf(editor, target)).toEqual(BOTH_BLOCKS);
			expect(await activeIn(editor)).toHaveLength(2);

			expect(await block(db, target)).toMatchObject({ kind: "revoked" });
			expect(await activeIn(editor)).toEqual(change.includes("other") ? [late.deviceId] : []);
		}),
	);
}

/** Changing a key's text needs its ID to change too, so the ID is cleared first. */
async function changeWithId(editor: Editor, twin: Device, target: Device, change: string) {
	const { db } = editor;
	if (change.startsWith("key_id")) return setEnrollment(db, twin.deviceId, change);
	await setEnrollment(db, twin.deviceId, "key_id = ''");
	return setEnrollment(db, twin.deviceId, `${change}, key_id = ?`, target.keyId);
}

function registerRecords(run: Run) {
	it("writes a receipt and an audit row, and names the commit in the receipt", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const target = await editor.device("target", { membership: true });
			await block(db, target);
			expect(await db.query(AUDIT, scope.scopeId)).toEqual([
				{
					action: "revoke",
					device_id: target.deviceId,
					status: "revoked",
					membership_epoch: 3,
					previous_status: "active",
					previous_membership_epoch: 2,
					actor_type: "device_block",
					actor_id: "operator",
					outcome_applied: 1,
					receipt_status: "revoked",
				},
			]);
			const [ending] = await storedEndings(editor);
			expect(
				await db.query(
					"SELECT commit_id AS commitId FROM coordinator_access_commits WHERE group_id = ?",
					scope.groupId,
				),
			).toEqual([{ commitId: ending?.commitId }]);
		}));

	it("writes nothing more when repeated, and ends what has become active since", () =>
		run(async (editor) => {
			const { db } = editor;
			const target = await editor.device("target", { membership: true });
			const first = await block(db, target);
			const before = await snapshot(db);
			expect(await block(db, target)).toEqual(first);
			expect(await snapshot(db)).toEqual(before);

			const second = await managedSpace(editor, "second", target.entry);
			await join(second, target);
			expect(await block(db, target)).toEqual(first);
			expect(await activeIn(second)).toEqual([]);
		}));
}

function registerRequests(run: Run) {
	it("ends nothing for a request that names another key, even when the device is blocked", () =>
		run(async (editor) => {
			const { db } = editor;
			const target = await editor.device("target", { membership: true });
			await block(db, target);
			const second = await managedSpace(editor, "second", target.entry);
			await join(second, target);
			const before = await snapshot(db);
			const stale = { ...blockOf(target), fingerprint: "f".repeat(64) };
			expect(await blockOperations(db).createDeviceRevocation(stale)).toEqual({
				kind: "rejected",
				error: "enrollment_mismatch",
			});
			expect(await snapshot(db)).toEqual(before);
		}));

	it("blocks a removed device, and ends what its key still has", () =>
		run(async (editor) => {
			const { db } = editor;
			const target = await editor.device("target", { membership: true });
			const twin = await sameKey(editor, target);
			await db.query(
				`INSERT INTO coordinator_device_removals
				 (removal_id, group_id, device_id, public_key, fingerprint, key_id, removed_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'then')`,
				`${target.deviceId}-removal`,
				target.groupId,
				target.deviceId,
				target.publicKey,
				target.entry.keyFingerprint,
				target.keyId,
			);
			await db.query("DELETE FROM enrolled_devices WHERE device_id = ?", target.deviceId);
			const input = {
				...blockOf(target),
				evidenceKind: "removal_tombstone" as const,
				requiredRemovalId: `${target.deviceId}-removal`,
			};
			expect(await blockOperations(db).createDeviceRevocation(input)).toMatchObject({
				kind: "revoked",
			});
			expect(await activeIn(editor)).not.toContain(twin.deviceId);
			expect(await activeIn(editor)).toEqual([]);
		}));
}

/** A managed Space of the other group, which is then in this state. */
async function otherGroupSpace(editor: Editor, state?: "frozen" | "adopted") {
	const { db, scope } = editor;
	const space = await managedSpace(editor, "elsewhere");
	await db.query("DELETE FROM coordinator_managed_scopes WHERE scope_id = ?", space.scope.scopeId);
	await db.query(
		"UPDATE coordinator_scopes SET group_id = ? WHERE scope_id = ?",
		scope.otherGroup,
		space.scope.scopeId,
	);
	if (state)
		await closeGroup(
			(sql, ...values) => db.query(sql, ...values),
			scope.otherGroup,
			state,
			scope.coordinatorId,
		);
	return space;
}

function registerScope(run: Run) {
	it("ends the access in every adopted group, with a commit for each", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const target = await editor.device("target", { membership: true });
			const second = await managedSpace(editor, "second", target.entry);
			const elsewhere = await otherGroupSpace(editor, "adopted");
			for (const space of [second, elsewhere]) await join(space, target);
			await block(db, target);
			for (const space of [editor, second, elsewhere]) expect(await activeIn(space)).toEqual([]);
			for (const groupId of [scope.groupId, scope.otherGroup])
				expect(await commitsOf(db, groupId)).toEqual([blockedEvent(target)]);
		}));

	it.each([undefined, "frozen"] as const)(
		"leaves the memberships of another group alone that is %s",
		(state) =>
			run(async (editor) => {
				const target = await editor.device("target", { membership: true });
				const elsewhere = await otherGroupSpace(editor, state);
				await join(elsewhere, target);
				await block(editor.db, target);
				expect(await activeIn(editor)).toEqual([]);
				expect(await activeIn(elsewhere)).toEqual([target.deviceId]);
			}),
	);

	it.each([
		["is archived", "status = 'archived'"],
		["names another coordinator", "coordinator_id = 'elsewhere'"],
		["has local authority", "authority_type = 'local'"],
	])("leaves the memberships of a Space alone that %s", (_name, assignment) =>
		run(async (editor) => {
			const { db, scope } = editor;
			const target = await editor.device("target", { membership: true });
			await db.query(
				`UPDATE coordinator_scopes SET ${assignment} WHERE scope_id = ?`,
				scope.scopeId,
			);
			expect(await block(db, target)).toMatchObject({ kind: "revoked" });
			expect(await activeIn(editor)).toEqual([target.deviceId]);
			expect(await commitsOf(db, scope.groupId)).toEqual([]);
		}),
	);
}

function registerLarge(run: Run) {
	it("ends more memberships in one request than an edit can change", () =>
		run(async (editor) => {
			const { db, scope } = editor;
			const target = await editor.device("target", { membership: true });
			const numbers =
				"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)";
			const id = `'${db.prefix}-many-' || i`;
			await db.query(
				`INSERT INTO coordinator_scopes (scope_id, label, kind, authority_type, coordinator_id,
				  group_id, membership_epoch, status, created_at, updated_at) ${numbers}
				 SELECT ${id}, label, kind, authority_type, coordinator_id, group_id, membership_epoch,
				  status, created_at, updated_at FROM n JOIN coordinator_scopes WHERE scope_id = ?`,
				scope.scopeId,
			);
			await db.query(
				`INSERT INTO coordinator_scope_memberships
				 (scope_id, device_id, membership_epoch, updated_at) ${numbers}
				 SELECT ${id}, ?, 2, 'then' FROM n`,
				target.deviceId,
			);
			expect(await block(db, target)).toMatchObject({ kind: "revoked" });
			expect(
				await db.query(
					`SELECT status, count(*) AS count FROM coordinator_scope_memberships
					 WHERE device_id = ? GROUP BY status`,
					target.deviceId,
				),
			).toEqual([{ status: "revoked", count: 2_501 }]);
		}));
}

function registerRaces(run: Run) {
	it("ends what an edit gave just before the block, and the next edit has nothing to end", () =>
		run(async (editor) => {
			const target = await editor.device("target");
			expect(await editor.edit([target.entry])).toMatchObject({ gains: [target.deviceId] });
			await block(editor.db, target);
			expect(await activeIn(editor)).toEqual([]);
			expect(await editor.edit([target.entry])).toMatchObject({ gains: [], loses: [] });
		}));

	it.each(["before the commit", "while it is being written"])(
		"stops an edit when the device is blocked %s",
		(when) =>
			run(async (editor) => {
				const target = await editor.device("target");
				const request = await reviewed(editor, [target.entry]);
				if (when === "before the commit") await block(editor.db, target);
				const batch = async (statements: AuthLinkStatement[]) => {
					await block(editor.db, target);
					return editor.backend.batch(statements);
				};
				expect(await commitSpaceAudience({ ...editor.backend, batch }, request)).toEqual(
					refused("audience_plan_changed"),
				);
				expect(await activeIn(editor)).toEqual([]);
			}),
	);
}

function registerLostAnswer(run: Run) {
	it("reports a failure, not a refusal, when the answer is lost and the key then changes", () =>
		run(async (editor) => {
			const { db } = editor;
			const target = await editor.device("target", { membership: true });
			let lost = false;
			const batch: AudienceFixture["batch"] = async (statements) => {
				const results = await db.batch(statements);
				if (lost || statements.length === 1) return results;
				lost = true;
				await setEnrollment(db, target.deviceId, "fingerprint = 'changed'");
				throw new Error("connection lost");
			};
			await expect(block({ batch }, target)).rejects.toThrow("device_revocation_incomplete");
			expect(lost).toBe(true);
			expect(await blocksOf(editor, target)).toEqual(BOTH_BLOCKS);
			expect(await activeIn(editor)).toEqual([]);
		}));
}

const LOST_TRIGGER = "coordinator_space_device_denial_no_delete";

function registerDamage(run: Run) {
	it.each(["before the request", "after the check"])(
		"records the block when the audience tables are damaged %s, and ends the access later",
		(when) =>
			run(async (editor) => {
				const { db } = editor;
				const target = await editor.device("target", { membership: true });
				const [trigger] = (await db.query(
					"SELECT sql FROM sqlite_schema WHERE name = ?",
					LOST_TRIGGER,
				)) as { sql: string }[];
				let damaged = false;
				const damage = async () => {
					damaged = true;
					await db.query(`DROP TRIGGER ${LOST_TRIGGER}`);
				};
				const batch: AudienceFixture["batch"] = async (statements) => {
					if (!damaged && statements.length > 1) await damage();
					return db.batch(statements);
				};
				try {
					if (when === "before the request") await damage();
					await expect(block({ batch }, target)).rejects.toThrow("device_revocation_incomplete");
					expect(damaged).toBe(true);
					expect(await blocksOf(editor, target)).toEqual(BOTH_BLOCKS);
					expect(await activeIn(editor)).toEqual([target.deviceId]);
				} finally {
					if (trigger) await db.query(trigger.sql);
				}
				expect(await block(db, target)).toMatchObject({ kind: "revoked" });
				expect(await activeIn(editor)).toEqual([]);
			}),
	);
}

/** What a block writes in a group whose Spaces aren't managed here: its own record and no more. */
function registerOtherGroups(withFixture: WithFixture) {
	const run = audienceRun(withFixture, 210_000);
	it.each(["open", "frozen"] as const)("only records the block in a group that is %s", (state) =>
		run(async (context) => {
			const { db } = context;
			const target = await context.device("target", { membership: true });
			if (state === "frozen") {
				await adoptSpace(context, state);
				await storeEntry(context, target.entry);
			}
			const before = await snapshot(db);
			const result = await block(db, target);
			const after = await snapshot(db);
			const changed = after.records.filter(
				(rows, index) => JSON.stringify(rows) !== JSON.stringify(before.records[index]),
			);
			const records = "records" in result ? result.records : [];
			expect(records).toHaveLength(2);
			expect(changed).toEqual([expect.arrayContaining([...records])]);
		}),
	);
}

/** The rules that both stores share. */
export function registerBlockAccessTests(withFixture: WithFixture) {
	const run = editorRun(audienceRun(withFixture, 200_000));
	describe("entries", () => registerTies(run));
	describe("keys", () => {
		registerKeys(run);
		registerLateKeys(run);
	});
	describe("records", () => {
		registerRecords(run);
		registerRequests(run);
	});
	describe("Spaces", () => {
		registerScope(run);
		registerLarge(run);
	});
	describe("edits at the same time", () => registerRaces(run));
	describe("failures", () => {
		registerLostAnswer(run);
		registerDamage(run);
	});
	describe("other groups", () => registerOtherGroups(withFixture));
}
