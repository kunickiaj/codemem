import { join } from "node:path";
import { type Mock, vi } from "vitest";
import {
	coordinatorCommitTeamRosterWithProjectsAction,
	coordinatorPreviewTeamRosterAction,
	coordinatorReadTeamRosterAction,
} from "./coordinator-access-edit-client.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import { connect, type Database } from "./db.js";
import { verifySignature } from "./sync-auth.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const SECRET = "fixture-admin";
const COORDINATOR = "coordinator";

interface AdoptedGroup {
	readonly directory: string;
	readonly groupId: string;
	readonly deviceIds: readonly string[];
	/** The devices with access to each Space, which also have their own entry in it. */
	readonly spaces: Readonly<Record<string, readonly string[]>>;
}

export interface AdoptedCoordinator {
	readonly target: AccessAdminTarget;
	readonly db: Database;
	readonly fetch: Mock<(url: string, init: RequestInit) => Promise<Response>>;
	/** The devices with access to the Space. */
	readonly membersOf: (scopeId: string) => string[];
}

type Fixture = ReturnType<typeof setupStore>;
type Run = (sql: string, ...values: unknown[]) => Promise<unknown>;

/** Makes `fetch` ask the coordinator. */
function answerFetch({ store }: Fixture) {
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	const fetch = vi.fn(async (url: string, init: RequestInit) => app.request(url, init));
	vi.stubGlobal("fetch", fetch);
	return fetch;
}

function createAdminDevice(directory: string) {
	const paths = { dbPath: join(directory, "admin.sqlite"), keysDir: join(directory, "keys") };
	const db = connect(paths.dbPath);
	try {
		initTestSchema(db);
		const [deviceId, fingerprint] = ensureDeviceIdentity(db, { keysDir: paths.keysDir });
		const publicKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
		return { device: { deviceId, ...paths }, enrollment: { deviceId, publicKey, fingerprint } };
	} finally {
		db.close();
	}
}

async function grantAccess({ store }: Fixture, { groupId, spaces }: AdoptedGroup) {
	for (const [scopeId, members] of Object.entries(spaces)) {
		await store.createScope({ scopeId, label: scopeId, groupId, coordinatorId: COORDINATOR });
		for (const deviceId of members)
			await store.grantScopeMembership({ scopeId, deviceId, effectId: `${scopeId}-${deviceId}` });
	}
}

async function storeAudiences(
	run: Run,
	{ groupId, spaces }: AdoptedGroup,
	fingerprints: ReadonlyMap<string, string>,
) {
	for (const [scopeId, members] of Object.entries(spaces)) {
		await run(
			"INSERT INTO coordinator_managed_scopes VALUES (?, ?, ?, 1)",
			scopeId,
			COORDINATOR,
			groupId,
		);
		for (const deviceId of members)
			await run(
				"INSERT INTO coordinator_space_audience_entries VALUES (?, 'device', ?, ?, NULL)",
				scopeId,
				deviceId,
				fingerprints.get(deviceId),
			);
	}
}

/**
 * A coordinator with an adopted group, which answers `fetch`, and an admin device that signs. Set
 * `CODEMEM_SYNC_KEY_STORE` to `file` first, and undo the stubs of globals and mocks afterwards.
 */
export async function adoptedCoordinator(group: AdoptedGroup): Promise<AdoptedCoordinator> {
	const fixture = setupStore("SQLite");
	const { db } = fixture;
	const fetch = answerFetch(fixture);
	const { device, enrollment } = createAdminDevice(group.directory);
	await fixture.store.createGroup(group.groupId);
	const keys = group.deviceIds.map((deviceId) => deviceKey(deviceId));
	for (const key of [enrollment, ...keys]) await fixture.store.enrollDevice(group.groupId, key);
	await grantAccess(fixture, group);
	const run: Run = async (sql, ...values) => db.prepare(sql).run(...values);
	await closeGroup(run, group.groupId, "adopted");
	const fingerprints = new Map(keys.map((key) => [key.deviceId, key.fingerprint]));
	await storeAudiences(run, group, fingerprints);
	return {
		target: { remoteUrl: "https://coordinator.invalid", adminSecret: SECRET, device },
		db,
		fetch,
		membersOf: (scopeId: string) =>
			db
				.prepare(
					`SELECT device_id FROM coordinator_scope_memberships
					 WHERE scope_id = ? AND status = 'active' ORDER BY device_id`,
				)
				.pluck()
				.all(scopeId) as string[],
	};
}

interface TeamDevice {
	readonly groupId: string;
	readonly teamId: string;
	readonly deviceId: string;
	/** Other devices of the same person, with the same decision. */
	readonly moreDeviceIds?: readonly string[];
	/** Spaces whose audience also names the Team. */
	readonly scopeIds: readonly string[];
}

/** Gives the device a person and an ownership record, and the Spaces a Team without a roster. */
export function addTeam({ db }: AdoptedCoordinator, { groupId, teamId, ...rest }: TeamDevice) {
	const { deviceId, moreDeviceIds = [], scopeIds } = rest;
	const person = `${deviceId}-person`;
	for (const id of [deviceId, ...moreDeviceIds]) {
		db.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?").run(person, id);
		db.prepare(
			`INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
			  coordinator_id, binding_id, provenance, source_ref, bound_at)
			 SELECT device_id, key_id, identity_id, ?, device_id || '-record', 'owner_enrollment', 's', 'then'
			 FROM enrolled_devices WHERE device_id = ?`,
		).run(COORDINATOR, id);
	}
	db.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')").run(
		teamId,
		groupId,
	);
	for (const scopeId of scopeIds)
		db.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
		).run(scopeId, teamId);
}

/** Stores what the Team says about the device. */
export async function decideInTeam(
	{ target }: AdoptedCoordinator,
	{ groupId, teamId, deviceId, moreDeviceIds = [] }: Omit<TeamDevice, "scopeIds">,
	decision?: "included" | "excluded",
) {
	const view = await coordinatorReadTeamRosterAction(target, { groupId, teamId });
	const people = new Set<string>();
	const choices = [deviceId, ...moreDeviceIds].map((id) => {
		const device = view.devices.find((row) => row.deviceId === id);
		if (!device?.identityId || !device.ownershipBindingId)
			throw new Error("device without a person");
		const { identityId, keyFingerprint, ownershipBindingId } = device;
		people.add(identityId);
		return { deviceId: id, keyFingerprint, ownershipBindingId };
	});
	const contents = {
		deviceMode: "person_all_devices" as const,
		memberIdentityIds: [...people],
		deviceChoices: decision ? choices.map((choice) => ({ ...choice, decision })) : [],
	};
	const edit = { groupId, teamId, revision: view.revision, contents };
	const { digest, projects } = await coordinatorPreviewTeamRosterAction(target, edit);
	await coordinatorCommitTeamRosterWithProjectsAction(target, {
		...edit,
		digest,
		adminDevicesUpgraded: true,
		reviewedProjects: projects ?? [],
	});
}
