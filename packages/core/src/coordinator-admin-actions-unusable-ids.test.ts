import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	addTeam,
	adoptedCoordinator,
	openCoordinator,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import {
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
} from "./coordinator-access-edit-client.js";
import {
	coordinatorDisableDeviceAction,
	coordinatorListDevicesAction,
	coordinatorListScopeMembershipsAction,
	coordinatorReadProjectSpaceAction,
	coordinatorRemoveDeviceAction,
	coordinatorRenameDeviceAction,
	coordinatorSetProjectSpaceAction,
} from "./coordinator-actions.js";
import type { Backend } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import {
	coordinatorCommitGroupAdoptionAction,
	coordinatorPreviewGroupAdoptionAction,
} from "./coordinator-group-adoption-client.js";
import { PROJECT_SPACE_RECORDS_FEATURE } from "./coordinator-project-space-store.js";
import {
	coordinatorPreviewTeamMemberRemovalAction,
	coordinatorRecordTeamMemberRemovalAction,
} from "./coordinator-team-member-removal-admin-client.js";

const NOBODY = "no\0body";
const GROUP = "group-a";
const TEAM = "team-a";
const PERSON = "leaver-person";
const SPACES = { "space-1": ["kept", "leaver"], "space-2": ["kept", "leaver"] };
const team = { groupId: GROUP, teamId: TEAM };

let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-admin-actions-"));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** Stores an enrolled device with access to both Spaces, under an ID no device can sign in with. */
function storeNobody({ db }: AdoptedCoordinator) {
	const { publicKey, fingerprint } = deviceKey("nobody");
	const copyRow = (table: string, values: Record<string, unknown>) => {
		const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all();
		const selected = columns.map((name) => (String(name) in values ? "?" : name));
		const bound = columns.flatMap((name) => (String(name) in values ? [values[String(name)]] : []));
		db.prepare(
			`INSERT INTO ${table} (${columns.join(", ")})
			 SELECT ${selected.join(", ")} FROM ${table} WHERE device_id = 'kept'`,
		).run(...bound);
	};
	copyRow("enrolled_devices", { device_id: NOBODY, public_key: publicKey, fingerprint });
	copyRow("coordinator_scope_memberships", { device_id: NOBODY });
}

const nobodysRows = ({ db }: AdoptedCoordinator) =>
	["enrolled_devices", "coordinator_scope_memberships"].map((table) =>
		db.prepare(`SELECT * FROM ${table} WHERE device_id = ?`).all(NOBODY),
	);

/** The devices with access, without the entry that isn't a device. */
const access = (f: AdoptedCoordinator) =>
	Object.keys(SPACES).map((id) => f.membersOf(id).filter((deviceId) => deviceId !== NOBODY));

const group = (backend: Backend) => ({
	directory,
	groupId: GROUP,
	deviceIds: ["kept", "leaver"],
	spaces: SPACES,
	backend,
});

/** An adopted group where `leaver` has access only through the Team. */
async function adopted(backend: Backend) {
	const f = await adoptedCoordinator(group(backend));
	addTeam(f, { ...team, deviceId: "leaver", scopeIds: Object.keys(SPACES) });
	await storeRoster(f, team, { people: [PERSON] });
	f.db.prepare("DELETE FROM coordinator_space_audience_entries WHERE subject_id = 'leaver'").run();
	storeNobody(f);
	const before = nobodysRows(f);
	expect(before.map((rows) => rows.length)).toEqual([1, 2]);
	const remote = {
		groupId: GROUP,
		remoteUrl: f.target.remoteUrl,
		adminSecret: f.target.adminSecret,
	};
	return { f, before, remote };
}

async function saveSpace(f: AdoptedCoordinator, keep: (id: string | undefined) => boolean) {
	const space = { groupId: GROUP, scopeId: "space-1" };
	const { revision, entries } = await coordinatorReadSpaceAudienceAction(f.target, space);
	const edit = {
		...space,
		revision,
		entries: entries.filter((entry) => entry.kind === "device" && keep(entry.deviceId)),
	};
	const preview = await coordinatorPreviewSpaceAudienceAction(f.target, edit);
	await coordinatorCommitSpaceAudienceWithProjectsAction(f.target, {
		...edit,
		digest: preview.digest,
		adminDevicesUpgraded: true,
		reviewedProjects: preview.projects ?? [],
	});
	return preview;
}

describe.each(["SQLite", "D1"] as const)("an ID with a null character on %s", (backend) => {
	it("doesn't stop the adoption of the group", async () => {
		const f = await openCoordinator(group(backend));
		storeNobody(f);
		const before = nobodysRows(f);
		const exports = [
			{
				version: 1 as const,
				coordinatorId: f.target.remoteUrl,
				groupId: GROUP,
				deviceId: f.target.device.deviceId,
				exportedAt: "2026-10-01T00:00:00.000Z",
				spaces: [
					{
						scopeId: "space-1",
						refusals: [{ deviceId: "leaver", reason: "excluded", teamId: TEAM }],
					},
					{ scopeId: "space-2", refusals: [] },
				],
				teams: [
					{
						teamId: TEAM,
						state: "active" as const,
						group: "this_group" as const,
						deviceMode: "reviewed_allowlist" as const,
						memberIdentityIds: [],
						removedIdentityIds: [],
						choices: [],
						permanentRefusals: [],
					},
				],
			},
		];
		const request = { groupId: GROUP, exports } as Parameters<
			typeof coordinatorPreviewGroupAdoptionAction
		>[1];
		const { digest } = await coordinatorPreviewGroupAdoptionAction(f.target, request);
		await coordinatorCommitGroupAdoptionAction(f.target, { ...request, digest });
		expect(access(f)).toEqual([["kept"], ["kept", "leaver"]]);
		expect(nobodysRows(f)).toEqual(before);
	});

	it("doesn't stop a Space from being saved", async () => {
		const { f, before } = await adopted(backend);
		const preview = await saveSpace(f, (deviceId) => deviceId === "kept");
		expect(preview.loses).toEqual(["leaver"]);
		expect(access(f)).toEqual([["kept"], ["kept", "leaver"]]);
		expect(nobodysRows(f)).toEqual(before);
	});

	it("doesn't stop a Team's people from being saved", async () => {
		const { f, before } = await adopted(backend);
		await storeRoster(f, team, { people: [PERSON], choices: { leaver: "excluded" } });
		expect(access(f)).toEqual([["kept"], ["kept"]]);
		expect(nobodysRows(f)).toEqual(before);
	});
});

describe.each(["SQLite", "D1"] as const)("other admin work with such an ID on %s", (backend) => {
	it.each([
		["nobody", null],
		["the person", PERSON],
	])("doesn't stop a person from being removed when it belongs to %s", async (_owner, owner) => {
		const { f, before, remote } = await adopted(backend);
		f.db
			.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?")
			.run(owner, NOBODY);
		const person = { ...team, identityId: PERSON };
		const preview = await coordinatorPreviewTeamMemberRemovalAction(remote, person);
		await coordinatorRecordTeamMemberRemovalAction(remote, {
			...person,
			removedByDeviceId: f.target.device.deviceId,
			digest: preview.digest ?? undefined,
		});
		expect(access(f)).toEqual([["kept"], ["kept"]]);
		const [, memberships = []] = nobodysRows(f);
		if (owner === null) expect(memberships).toEqual(before[1]);
		else expect(memberships).toMatchObject([{ status: "revoked" }, { status: "revoked" }]);
	});

	it("doesn't stop a device from being renamed, turned off or removed", async () => {
		const { f, before, remote } = await adopted(backend);
		const renamed = { ...remote, deviceId: "kept", displayName: "Desk" };
		expect(await coordinatorRenameDeviceAction(renamed)).toMatchObject({ display_name: "Desk" });
		expect(await coordinatorDisableDeviceAction({ ...remote, deviceId: "kept" })).toBe(true);
		expect(await coordinatorRemoveDeviceAction({ ...remote, deviceId: "leaver" })).toBe(true);
		expect(f.db.prepare("SELECT 1 FROM enrolled_devices WHERE device_id = 'leaver'").all()).toEqual(
			[],
		);
		expect(nobodysRows(f)).toEqual(before);
	});

	it("doesn't stop a Project from moving to another Space", async () => {
		const { f, before, remote } = await adopted(backend);
		const projectName = "garden-api";
		for (const deviceId of ["kept", "leaver"])
			f.db
				.prepare("INSERT INTO presence_records VALUES (?, ?, '[]', 'then', '2999-01-01', ?)")
				.run(GROUP, deviceId, JSON.stringify({ sync_features: [PROJECT_SPACE_RECORDS_FEATURE] }));
		/** Reads what an admin reviews, and files the Project with exactly that. */
		const move = async (scopeId: string) => {
			const read = await coordinatorReadProjectSpaceAction({ ...remote, projectName });
			const current = read.records.find((record) => record.project_name === projectName);
			const scopeIds = current ? [current.scope_id, scopeId] : [scopeId];
			const devices = await coordinatorListDevicesAction({ ...remote, includeDisabled: true });
			const lists = await Promise.all(
				scopeIds.map((id) => coordinatorListScopeMembershipsAction({ ...remote, scopeId: id })),
			);
			const reviewedAudience = lists.flat().map(({ scope_id, device_id }) => {
				const device = devices.find((row) => row.device_id === device_id);
				if (!device) throw new Error("member without a device");
				const { public_key, identity_id = null } = device;
				return { scope_id, device_id, public_key, identity_id, receives: device.enabled === 1 };
			});
			return coordinatorSetProjectSpaceAction({
				...remote,
				projectName,
				scopeId,
				approvedRemotes: [],
				effectId: `file-in-${scopeId}`,
				expectedRevision: current?.revision ?? null,
				reviewedAudience,
				reviewedLastChange: read.lastChange,
				reviewedAccessRevisions: scopeIds.map((id) => ({
					scope_id: id,
					revision: read.accessRevisions?.get(id) ?? null,
				})),
			});
		};
		expect(await move("space-1")).toBe("recorded");
		expect(await move("space-2")).toBe("recorded");
		expect(f.db.prepare("SELECT scope_id FROM coordinator_project_spaces").pluck().all()).toEqual([
			"space-2",
		]);
		expect(nobodysRows(f)).toEqual(before);
	});
});
