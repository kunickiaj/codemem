import { expect, it } from "vitest";
import type { Store } from "./coordinator-auth-store-test-fixtures.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { PROJECT_INVENTORY_MAX_ITEMS } from "./coordinator-project-inventory.js";
import { ProjectMoveOperations } from "./coordinator-project-move-commit.js";
import {
	type CommitProjectMoveInput,
	PROJECT_MOVE_SYNC_FEATURE,
} from "./coordinator-project-moves.js";
import { managedProjectScopeId } from "./managed-project-scope.js";

/** A store, its raw atomic batch, and a prefix no other test uses, so tests can share one database. */
export type ProjectMoveFixture = {
	store: Store;
	backend: DeviceRemovalBackend;
	prefix: string;
	exec: (sql: string, ...params: unknown[]) => Promise<void>;
	query: (sql: string, ...params: unknown[]) => Promise<Record<string, unknown>[]>;
};

export function projectMoveHarness(
	fixture: (use: (f: ProjectMoveFixture) => Promise<void>) => Promise<void>,
) {
	return it.extend<{ fixture: ProjectMoveFixture }>({
		fixture: async ({ task: _task }, use) => fixture(use),
	});
}
type ProjectMoveTest = ReturnType<typeof projectMoveHarness>;

export const PROJECT_MOVE_CLOCK_MS = Date.UTC(2026, 10, 29, 12, 0, 0);
let boundaries = 0;
const boundaryId = () => `managed-project:${(++boundaries).toString(16).padStart(64, "a")}`;

function worldIds(prefix: string) {
	return {
		group: `${prefix}-group`,
		source: `${prefix}-source`,
		other: `${prefix}-other`,
		managed: boundaryId(),
		boundary: boundaryId(),
		second: boundaryId(),
		owner: `${prefix}-owner`,
		member: `${prefix}-member`,
		admin: `${prefix}-admin`,
	};
}

/** The writes a test arranges its world with. */
function writers(f: ProjectMoveFixture, ids: ReturnType<typeof worldIds>) {
	const { store } = f;
	return {
		scope: (scopeId: string, kind: string) =>
			store.createScope({
				scopeId,
				label: scopeId,
				kind,
				groupId: ids.group,
				authorityType: "coordinator",
				membershipEpoch: 1,
			}),
		grant: (scopeId: string, deviceId: string, role = "member") =>
			store.grantScopeMembership({
				scopeId,
				deviceId,
				role,
				effectId: `grant:${scopeId}:${deviceId}`,
				membershipEpoch: 1,
			}),
		presence: (deviceId: string, features: string[] = [PROJECT_MOVE_SYNC_FEATURE]) =>
			store.upsertPresence({
				groupId: ids.group,
				deviceId,
				addresses: [],
				ttlS: 180,
				capabilities: { sync_features: features },
			}),
		/** The enrollment as a key that isn't SSH Ed25519 leaves it: an empty key ID. */
		withoutEd25519Key: (deviceId: string) =>
			f.exec(
				"UPDATE enrolled_devices SET public_key = ?, key_id = '' WHERE device_id = ?",
				"ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ fixture",
				deviceId,
			),
		removeFromTeam: (identityId: string) =>
			store.recordTeamMemberRemoval({ groupId: ids.group, teamId: "team-x", identityId }),
		revoke: (subjectKind: "device_id" | "ed25519_key", value: string) =>
			f.exec(
				`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
				evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
				VALUES (?, ?, ?, ?, ?, ?, 'fixture', 'now')`,
				subjectKind,
				value,
				crypto.randomUUID(),
				ids.group,
				ids.admin,
				CANONICAL_PUBLIC_KEY,
			),
	};
}

/** The move a test asks for, and the reads it asserts with. */
function readers(f: ProjectMoveFixture, ids: ReturnType<typeof worldIds>) {
	const input = (overrides: Partial<CommitProjectMoveInput> = {}): CommitProjectMoveInput => ({
		groupId: ids.group,
		sourceScopeId: ids.source,
		boundaryScopeId: ids.boundary,
		deviceId: ids.admin,
		excludedDeviceIds: [],
		teamRemovalSeq: 0,
		...overrides,
	});
	return {
		input,
		move: (overrides: Partial<CommitProjectMoveInput> = {}) =>
			f.store.commitProjectMove(input(overrides)),
		members: (scopeId = ids.boundary) =>
			f.query(
				"SELECT device_id, role, status FROM coordinator_scope_memberships WHERE scope_id = ? ORDER BY device_id",
				scopeId,
			),
		scopeRows: (scopeId = ids.boundary) =>
			f.query("SELECT kind, status FROM coordinator_scopes WHERE scope_id = ?", scopeId),
		logged: () => f.query("SELECT * FROM coordinator_project_moves WHERE group_id = ?", ids.group),
	};
}

/**
 * A group with an older scope whose owner and member run 0.50, and an admin
 * device outside the scope that does not list the feature.
 */
async function world(f: ProjectMoveFixture) {
	const ids = worldIds(f.prefix);
	const write = writers(f, ids);
	await f.store.createGroup(ids.group);
	for (const scopeId of [ids.source, ids.other]) await write.scope(scopeId, "team");
	for (const deviceId of [ids.owner, ids.member, ids.admin])
		await f.store.enrollDevice(ids.group, {
			deviceId,
			publicKey: CANONICAL_PUBLIC_KEY,
			fingerprint: "fixture-fingerprint",
		});
	await write.grant(ids.source, ids.owner, "admin");
	await write.grant(ids.source, ids.member);
	await write.presence(ids.owner);
	await write.presence(ids.member);
	return { ...f, ids, ...write, ...readers(f, ids) };
}
type World = Awaited<ReturnType<typeof world>>;

function registerMoving(test: ProjectMoveTest) {
	test("creates the boundary with the source members and their roles, and logs the move", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		const result = await w.move();

		const move = {
			version: 1,
			group_id: w.ids.group,
			boundary_scope_id: w.ids.boundary,
			source_scope_id: w.ids.source,
			committed_by_device_id: w.ids.admin,
			granted_devices: [
				{ device_id: w.ids.member, role: "member" },
				{ device_id: w.ids.owner, role: "admin" },
			],
			excluded_devices: [],
			created_at: new Date(PROJECT_MOVE_CLOCK_MS).toISOString(),
		};
		expect(result).toEqual({ kind: "moved", repeated: false, move });
		expect(await w.scopeRows()).toEqual([{ kind: "managed_project", status: "active" }]);
		expect(await w.members()).toEqual([
			{ device_id: w.ids.member, role: "member", status: "active" },
			{ device_id: w.ids.owner, role: "admin", status: "active" },
		]);
		expect(
			await w.query(
				"SELECT device_id, actor_type, actor_id FROM coordinator_scope_membership_audit_log WHERE scope_id = ? ORDER BY device_id",
				w.ids.boundary,
			),
		).toEqual([
			{ device_id: w.ids.member, actor_type: "project_move", actor_id: w.ids.admin },
			{ device_id: w.ids.owner, actor_type: "project_move", actor_id: w.ids.admin },
		]);
		expect(await w.store.listProjectMoves(w.ids.group)).toEqual([move]);
	});

	test("returns the logged move for a repeated request and writes nothing", async ({ fixture }) => {
		const w = await world(fixture);
		const first = await w.move();
		const again = await w.move({ deviceId: w.ids.owner });

		expect(again).toEqual({ ...first, repeated: true });
		expect(await w.logged()).toHaveLength(1);
		expect(await w.members()).toHaveLength(2);
	});
}

type Arrange = (w: World) => unknown;
const nothing: Arrange = () => undefined;
const INSERT_MEMBERSHIP = `INSERT INTO coordinator_scope_memberships(scope_id, device_id, role, status,
	membership_epoch, updated_at) VALUES (?, ?, 'member', ?, 1, 'then')`;

type Refusal = [
	string,
	Arrange,
	(w: World) => Partial<CommitProjectMoveInput>,
	(w: World) => object,
	number,
];
const none = () => ({});

const REFUSALS: Refusal[] = [
	[
		"a malformed boundary ID",
		nothing,
		() => ({ boundaryScopeId: "managed-project:x" }),
		() => ({ reason: "boundary_scope_invalid" }),
		0,
	],
	[
		"an asking device outside the group",
		nothing,
		() => ({ deviceId: "stranger" }),
		() => ({ reason: "device_not_enrolled" }),
		0,
	],
	[
		"a disabled asking device",
		(w) => w.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?", w.ids.admin),
		none,
		() => ({ reason: "device_not_enrolled" }),
		0,
	],
	[
		"a revoked asking device",
		(w) => w.revoke("device_id", w.ids.admin),
		none,
		() => ({ reason: "device_not_enrolled" }),
		0,
	],
	[
		"an asking device whose key is revoked",
		async (w) => {
			await w.exec(
				"UPDATE enrolled_devices SET key_id = ? WHERE device_id = ?",
				"b".repeat(64),
				w.ids.admin,
			);
			await w.revoke("ed25519_key", "b".repeat(64));
		},
		none,
		() => ({ reason: "device_not_enrolled" }),
		0,
	],
	[
		"an asking device without an Ed25519 key",
		(w) => w.withoutEd25519Key(w.ids.admin),
		none,
		() => ({ reason: "device_not_enrolled" }),
		0,
	],
	[
		"an asking device whose key ID was never filled in",
		(w) => w.exec("UPDATE enrolled_devices SET key_id = NULL WHERE device_id = ?", w.ids.admin),
		none,
		(w) => ({ reason: "device_keys_missing", deviceIds: [w.ids.admin] }),
		0,
	],
	[
		"a source scope that does not exist",
		nothing,
		() => ({ sourceScopeId: "missing" }),
		() => ({ reason: "source_scope_invalid" }),
		0,
	],
	[
		"a source scope that is itself a boundary",
		async (w) => {
			await w.scope(w.ids.managed, "managed_project");
			await w.grant(w.ids.managed, w.ids.owner);
		},
		(w) => ({ sourceScopeId: w.ids.managed }),
		() => ({ reason: "source_scope_invalid" }),
		0,
	],
	[
		"a source scope with no members",
		nothing,
		(w) => ({ sourceScopeId: w.ids.other }),
		() => ({ reason: "source_has_no_members" }),
		0,
	],
	[
		"a boundary scope that already exists",
		(w) => w.scope(w.ids.boundary, "managed_project"),
		none,
		() => ({ reason: "boundary_exists" }),
		0,
	],
	[
		"a revoked membership row for the boundary",
		(w) => w.exec(INSERT_MEMBERSHIP, w.ids.boundary, w.ids.owner, "revoked"),
		none,
		() => ({ reason: "boundary_exists" }),
		0,
	],
	[
		"a boundary already moved from another scope",
		async (w) => {
			await w.grant(w.ids.other, w.ids.owner);
			expect(await w.move({ sourceScopeId: w.ids.other })).toMatchObject({ kind: "moved" });
		},
		none,
		() => ({ reason: "boundary_exists" }),
		1,
	],
	[
		"a Team removal recorded after the admin device read the roster",
		(w) => w.removeFromTeam("person-removed"),
		none,
		() => ({ reason: "team_removals_changed" }),
		0,
	],
	[
		"a member whose key ID was never filled in, among members whose are",
		(w) => w.exec("UPDATE enrolled_devices SET key_id = NULL WHERE device_id = ?", w.ids.member),
		none,
		(w) => ({ reason: "device_keys_missing", deviceIds: [w.ids.member] }),
		0,
	],
	[
		"a member that does not list the feature",
		(w) => w.presence(w.ids.member, ["reassign_scope"]),
		none,
		(w) => ({ reason: "devices_not_updated", deviceIds: [w.ids.member] }),
		0,
	],
	[
		"a member with no presence",
		(w) => w.exec("DELETE FROM presence_records WHERE device_id = ?", w.ids.member),
		none,
		(w) => ({ reason: "devices_not_updated", deviceIds: [w.ids.member] }),
		0,
	],
];

function registerRefusals(test: ProjectMoveTest) {
	for (const [label, arrange, overrides, expected, logged] of REFUSALS)
		test(`refuses and writes nothing for ${label}`, async ({ fixture }) => {
			const w = await world(fixture);
			await arrange(w);
			const before = await w.members();

			const result = await w.move(overrides(w));

			expect(result).toEqual({ kind: "refused", deviceIds: [], ...expected(w) });
			expect(await w.members()).toEqual(before);
			expect(await w.logged()).toHaveLength(logged);
		});
}

/** Operations whose write batch first runs `change`, as a concurrent request would. */
function racing(w: World, change: () => unknown) {
	const backend: DeviceRemovalBackend = {
		all: (statement) => w.backend.all(statement),
		batch: async (statements) => {
			if (statements.some((statement) => statement.sql.includes("INSERT INTO coordinator_scopes")))
				await change();
			return w.backend.batch(statements);
		},
	};
	return new ProjectMoveOperations(backend, () => PROJECT_MOVE_CLOCK_MS);
}

const RACES: [string, Arrange, (w: World) => object][] = [
	[
		"a source member that does not list the feature appears",
		(w) => w.exec(INSERT_MEMBERSHIP, w.ids.source, w.ids.admin, "active"),
		(w) => ({ reason: "devices_not_updated", deviceIds: [w.ids.admin] }),
	],
	[
		"another admin device records a Team removal",
		(w) => w.removeFromTeam("person-removed"),
		() => ({ reason: "team_removals_changed", deviceIds: [] }),
	],
	[
		"a member's key ID is cleared",
		(w) => w.exec("UPDATE enrolled_devices SET key_id = NULL WHERE device_id = ?", w.ids.member),
		(w) => ({ reason: "device_keys_missing", deviceIds: [w.ids.member] }),
	],
	[
		"a member stops listing the feature",
		(w) => w.presence(w.ids.member, []),
		(w) => ({ reason: "devices_not_updated", deviceIds: [w.ids.member] }),
	],
	[
		"a membership row for the boundary appears",
		(w) => w.exec(INSERT_MEMBERSHIP, w.ids.boundary, w.ids.admin, "active"),
		() => ({ reason: "boundary_exists", deviceIds: [] }),
	],
	[
		"the asking device is revoked",
		(w) => w.revoke("device_id", w.ids.admin),
		() => ({ reason: "device_not_enrolled", deviceIds: [] }),
	],
	[
		"the asking device's key rotates",
		(w) =>
			w.exec(
				"UPDATE enrolled_devices SET public_key = ?, key_id = ? WHERE device_id = ?",
				`${CANONICAL_PUBLIC_KEY} rotated`,
				EXPECTED_KEY_ID.replace(/^./u, "f"),
				w.ids.admin,
			),
		() => ({ reason: "changed_during_commit", deviceIds: [] }),
	],
];

function registerRaces(test: ProjectMoveTest) {
	for (const [label, change, expected] of RACES)
		test(`reads again and refuses when ${label} before the write`, async ({ fixture }) => {
			const w = await world(fixture);

			const result = await racing(w, () => change(w)).commitProjectMove(w.input());

			expect(result).toEqual({ kind: "refused", ...expected(w) });
			expect(await w.scopeRows()).toEqual([]);
			expect(await w.logged()).toEqual([]);
		});

	test("returns the other move when another admin device moves the Project first", async ({
		fixture,
	}) => {
		const w = await world(fixture);

		const result = await racing(w, () => w.move({ deviceId: w.ids.owner })).commitProjectMove(
			w.input(),
		);

		expect(result).toMatchObject({
			kind: "moved",
			repeated: true,
			move: { committed_by_device_id: w.ids.owner },
		});
		expect(await w.logged()).toHaveLength(1);
	});
}

function registerAuthorizedOnly(test: ProjectMoveTest) {
	for (const [label, change] of [
		["a revoked device", (w: World) => w.revoke("device_id", w.ids.member)],
		[
			"a revoked key",
			async (w: World) => {
				await w.exec(
					"UPDATE enrolled_devices SET key_id = ? WHERE device_id = ?",
					"d".repeat(64),
					w.ids.member,
				);
				await w.revoke("ed25519_key", "d".repeat(64));
			},
		],
		[
			"a revoked membership",
			(w: World) =>
				w.exec(
					"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = ?",
					w.ids.member,
				),
		],
		[
			"a disabled enrollment",
			(w: World) =>
				w.exec("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?", w.ids.member),
		],
		[
			"a membership behind the scope's epoch",
			(w: World) =>
				w.exec(
					"UPDATE coordinator_scope_memberships SET membership_epoch = 0 WHERE device_id = ?",
					w.ids.member,
				),
		],
	] as const)
		test(`does not copy a member with ${label}`, async ({ fixture }) => {
			const w = await world(fixture);
			await change(w);

			expect(await w.move()).toMatchObject({ kind: "moved" });
			expect(await w.members()).toEqual([
				{ device_id: w.ids.owner, role: "admin", status: "active" },
			]);
		});
}

/*
 * A key that isn't SSH Ed25519 is stored with an empty key ID. No fill ever gives
 * it one, and the device can't sign a request, so the move must not wait for it.
 */
function registerKeylessMembers(test: ProjectMoveTest) {
	test("leaves out a member without an Ed25519 key, logs it as excluded and doesn't wait for it", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		await w.withoutEd25519Key(w.ids.member);
		await w.exec("DELETE FROM presence_records WHERE device_id = ?", w.ids.member);

		const result = await w.move();

		expect(result).toMatchObject({ kind: "moved", move: { excluded_devices: [w.ids.member] } });
		expect(await w.members()).toEqual([
			{ device_id: w.ids.owner, role: "admin", status: "active" },
		]);
		expect(await w.logged()).toMatchObject([
			{ excluded_devices_json: JSON.stringify([w.ids.member]) },
		]);
	});

	test("logs a member without an Ed25519 key once when it is also excluded", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		await w.withoutEd25519Key(w.ids.member);

		const result = await w.move({ excludedDeviceIds: [w.ids.member] });

		expect(result).toMatchObject({ kind: "moved", move: { excluded_devices: [w.ids.member] } });
	});

	test("refuses when the only members have no Ed25519 key", async ({ fixture }) => {
		const w = await world(fixture);
		await w.withoutEd25519Key(w.ids.member);
		await w.withoutEd25519Key(w.ids.owner);

		expect(await w.move()).toMatchObject({ kind: "refused", reason: "source_has_no_members" });
		expect(await w.logged()).toHaveLength(0);
	});
}

function registerExclusions(test: ProjectMoveTest) {
	test("never copies an excluded member into any of the scope's boundaries", async ({
		fixture,
	}) => {
		// The member's person was removed from the Team, and its source row is still active.
		const w = await world(fixture);
		const excludedDeviceIds = [w.ids.member];

		for (const boundaryScopeId of [w.ids.boundary, w.ids.second])
			expect(await w.move({ boundaryScopeId, excludedDeviceIds })).toMatchObject({
				kind: "moved",
				move: {
					granted_devices: [{ device_id: w.ids.owner, role: "admin" }],
					excluded_devices: [w.ids.member],
				},
			});
		for (const scopeId of [w.ids.boundary, w.ids.second])
			expect(await w.members(scopeId)).toEqual([
				{ device_id: w.ids.owner, role: "admin", status: "active" },
			]);
	});

	test("returns the logged move unchanged for a repeat with other exclusions", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		const first = await w.move({ excludedDeviceIds: [w.ids.member] });
		const again = await w.move({ excludedDeviceIds: [] });

		expect(again).toEqual(first.kind === "moved" ? { ...first, repeated: true } : null);
		expect(await w.members()).toEqual([
			{ device_id: w.ids.owner, role: "admin", status: "active" },
		]);
	});

	test("ignores an excluded ID that is not a member, and does not gate an excluded member", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		await w.presence(w.ids.member, []);

		const result = await w.move({ excludedDeviceIds: [w.ids.member, "stranger", w.ids.member] });

		expect(result).toMatchObject({ kind: "moved", move: { excluded_devices: [w.ids.member] } });
	});

	test("moves once the request names the group's current Team removal sequence", async ({
		fixture,
	}) => {
		const w = await world(fixture);
		await w.removeFromTeam("person-removed");
		const [row] = await w.query(
			"SELECT MAX(removal_seq) AS seq FROM coordinator_team_member_removals WHERE group_id = ?",
			w.ids.group,
		);

		const result = await w.move({
			teamRemovalSeq: Number(row?.seq),
			excludedDeviceIds: [w.ids.member],
		});

		expect(result).toMatchObject({ kind: "moved", move: { excluded_devices: [w.ids.member] } });
	});

	test("refuses when every member is excluded", async ({ fixture }) => {
		const w = await world(fixture);

		expect(await w.move({ excludedDeviceIds: [w.ids.member, w.ids.owner] })).toEqual({
			kind: "refused",
			reason: "source_has_no_members",
			deviceIds: [],
		});
		expect(await w.scopeRows()).toEqual([]);
	});
}

export function registerProjectMoveContract(test: ProjectMoveTest): void {
	registerProjectInventoryContract(test);
	registerInventoryWriteRaces(test);
	registerMoving(test);
	registerAuthorizedOnly(test);
	registerExclusions(test);
	registerKeylessMembers(test);
	registerRefusals(test);
	registerRaces(test);
}

async function inventory(fixture: ProjectMoveFixture) {
	const w = await world(fixture);
	const enrollment = await w.store.getEnrollment(w.ids.group, w.ids.owner);
	if (!enrollment) throw new Error("Missing inventory reporter");
	const entry = {
		source_scope_id: w.ids.source,
		style: "url" as const,
		address: "https://git.example/org/api.git",
	};
	const input = {
		groupId: w.ids.group,
		deviceId: w.ids.owner,
		publicKey: enrollment.public_key,
		enrollmentCreatedAt: enrollment.created_at,
	};
	return { w, entry, input };
}

function registerInventoryWriteRaces(test: ProjectMoveTest) {
	test("refuses to store a Git address with a token-like path", async ({ fixture }) => {
		const { w, entry, input } = await inventory(fixture);
		const projects = [
			{ ...entry, address: "https://git.example/org/Q7zTy19xW4vKpR82nL6sBcE3.git" },
		];
		expect(await w.store.putProjectInventory({ ...input, projects })).toBe("refused");
		expect(await w.store.listProjectInventory(input.groupId)).toEqual([]);
	});
	test("drops a boundary logged between reading the move log and replacing the inventory", async ({
		fixture,
	}) => {
		const { w, entry, input } = await inventory(fixture);
		const other = { ...entry, address: "https://git.example/org/other.git" };
		const stale = { ...input, projects: [entry, other] };
		expect(await w.store.listProjectMoves(input.groupId)).toEqual([]);
		expect(
			await w.move({ boundaryScopeId: managedProjectScopeId(input.groupId, entry.address) }),
		).toMatchObject({ kind: "moved" });
		expect(await w.store.putProjectInventory(stale)).toBe("stored");
		const rows = await w.query(
			"SELECT projects_json FROM coordinator_project_inventory WHERE group_id = ?",
			input.groupId,
		);
		const visible = JSON.parse(String(rows[0]?.projects_json));
		expect(visible).toEqual([expect.objectContaining(other)]);
	});
}

function registerProjectInventoryContract(test: ProjectMoveTest) {
	test("ignores a revoked reporter on read and refuses its next replacement", async ({
		fixture,
	}) => {
		const { w, entry, input } = await inventory(fixture);
		expect(await w.store.putProjectInventory({ ...input, projects: [entry] })).toBe("stored");
		expect(await w.store.listProjectInventory(input.groupId)).toEqual([
			{ ...entry, device_id: input.deviceId },
		]);
		await w.revoke("device_id", input.deviceId);
		expect(await w.store.listProjectInventory(input.groupId)).toEqual([]);
		expect(await w.store.putProjectInventory({ ...input, projects: [] })).toBe("refused");
	});

	test("ignores a report from a still-enrolled device that lost the reported scope", async ({
		fixture,
	}) => {
		const { w, entry, input } = await inventory(fixture);
		expect(await w.store.putProjectInventory({ ...input, projects: [entry] })).toBe("stored");
		expect(
			await w.store.revokeScopeMembership({
				scopeId: entry.source_scope_id,
				deviceId: input.deviceId,
				effectId: `${w.prefix}-withdrawn`,
			}),
		).toBe(true);
		expect(await w.store.getEnrollment(input.groupId, input.deviceId)).not.toBeNull();
		expect(await w.store.listProjectInventory(input.groupId)).toEqual([]);
	});

	test("validates source and limits without replacing the prior list", async ({ fixture }) => {
		const { w, entry, input } = await inventory(fixture);
		const write = (projects: (typeof entry)[]) =>
			w.store.putProjectInventory({ ...input, projects });
		expect(await write([entry])).toBe("stored");
		expect(await write([{ ...entry, source_scope_id: w.ids.other }])).toBe("refused");
		expect(await write(Array.from({ length: PROJECT_INVENTORY_MAX_ITEMS + 1 }, () => entry))).toBe(
			"refused",
		);
		expect(
			await write(
				Array.from({ length: PROJECT_INVENTORY_MAX_ITEMS }, () => ({
					...entry,
					address: `https://git.example/${"a".repeat(95)}/${"b".repeat(95)}.git`,
					display_name: "Example repository",
				})),
			),
		).toBe("refused");
		expect(
			await write([
				{ ...entry, address: "https://fixture-user:fixture-token@git.example/org/api.git" },
			]),
		).toBe("refused");
		expect(await w.store.listProjectInventory(input.groupId)).toHaveLength(1);
		expect(await write([])).toBe("stored");
		expect(await w.store.listProjectInventory(input.groupId)).toEqual([]);
	});
}
