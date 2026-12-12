import { expect, it } from "vitest";
import type { Store } from "./coordinator-auth-store-test-fixtures.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { PROJECT_INVENTORY_MAX_ITEMS } from "./coordinator-project-inventory.js";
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

/** Writes the move log row that a 0.50.0 beta coordinator wrote when it took a move request. */
function moveLogWriter(f: ProjectMoveFixture, ids: ReturnType<typeof worldIds>) {
	return {
		logMove: (boundaryScopeId: string, createdAt = "2026-11-29T12:00:00.000Z") =>
			f.exec(
				`INSERT INTO coordinator_project_moves(boundary_scope_id, group_id, source_scope_id,
				committed_by_device_id, granted_devices_json, excluded_devices_json, created_at)
				VALUES (?, ?, ?, ?, ?, '[]', ?)`,
				boundaryScopeId,
				ids.group,
				ids.source,
				ids.admin,
				JSON.stringify([{ device_id: ids.owner, role: "admin" }]),
				createdAt,
			),
	};
}

/** A group with an older scope with an owner and a member, and an admin device outside it. */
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
	return { ...f, ids, ...write, ...moveLogWriter(f, ids) };
}

function registerMoveLog(test: ProjectMoveTest) {
	test("lists the group's logged moves oldest first", async ({ fixture }) => {
		const w = await world(fixture);
		await w.logMove(w.ids.second, "2026-11-29T13:00:00.000Z");
		await w.logMove(w.ids.boundary, "2026-11-29T12:00:00.000Z");

		expect(await w.store.listProjectMoves(w.ids.group)).toEqual(
			[w.ids.boundary, w.ids.second].map((boundary_scope_id, index) => ({
				version: 1,
				group_id: w.ids.group,
				boundary_scope_id,
				source_scope_id: w.ids.source,
				committed_by_device_id: w.ids.admin,
				granted_devices: [{ device_id: w.ids.owner, role: "admin" }],
				excluded_devices: [],
				created_at: `2026-11-29T1${2 + index}:00:00.000Z`,
			})),
		);
		expect(await w.store.listProjectMoves(`${w.ids.group}-other`)).toEqual([]);
	});
}

export function registerProjectMoveContract(test: ProjectMoveTest): void {
	registerProjectInventoryContract(test);
	registerInventoryWriteRaces(test);
	registerMoveLog(test);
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
		await w.logMove(managedProjectScopeId(input.groupId, entry.address));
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
