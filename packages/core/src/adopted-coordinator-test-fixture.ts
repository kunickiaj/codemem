import { join } from "node:path";
import { type Mock, vi } from "vitest";
import { WAITS_MS } from "./admin-work.js";
import {
	coordinatorCommitTeamRosterWithProjectsAction,
	coordinatorPreviewTeamRosterAction,
	coordinatorReadTeamRosterAction,
} from "./coordinator-access-edit-client.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type Backend, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import {
	PERSON_INVITATION_STORAGE_VERSION,
	PERSON_INVITATION_VERSION,
} from "./coordinator-person-invitation.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import { connect, type Database } from "./db.js";
import type { InMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { verifySignature } from "./sync-auth.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

const SECRET = "fixture-admin";
const COORDINATOR = "coordinator";
const REMOTE_URL = "https://coordinator.invalid";

interface AdoptedGroup {
	readonly directory: string;
	readonly groupId: string;
	readonly deviceIds: readonly string[];
	/** The devices with access to each Space, which also have their own entry in it. */
	readonly spaces: Readonly<Record<string, readonly string[]>>;
	/** Counts the requests against the coordinator's own limits. Without it, they don't add up. */
	readonly limiter?: InMemoryRequestRateLimiter;
	/** SQLite unless it is set. */
	readonly backend?: Backend;
}

/** The coordinator's limiter with a clock that only `pass` moves. */
export function limiterWithClock() {
	const windows = new Map<string, { start: number; count: number }>();
	let now = 0;
	const limiter: InMemoryRequestRateLimiter = {
		check: (key, limit) => {
			const last = windows.get(key);
			const window = last && now - last.start < 60_000 ? last : { start: now, count: 0 };
			windows.set(key, window);
			if (window.count >= limit) return { allowed: false, retryAfterS: Math.ceil(60 / limit) };
			window.count += 1;
			return { allowed: true, retryAfterS: 0 };
		},
	};
	return {
		limiter,
		pass: async (ms: number) => {
			now += ms;
		},
		waitedMs: () => now,
		/** The client's own waits end at once, and move the clock. Other timers stay as they are. */
		skipWaits: () => {
			const { setTimeout: real } = globalThis;
			vi.stubGlobal("setTimeout", (end: () => void, ms = 0) => {
				if (!WAITS_MS.includes(ms)) return real(end, ms);
				now += ms;
				return real(end, 0);
			});
		},
	};
}

export interface AdoptedCoordinator {
	readonly target: AccessAdminTarget;
	readonly db: Database;
	readonly fetch: Mock<(url: string, init: RequestInit) => Promise<Response>>;
	/** The devices with access to the Space. */
	readonly membersOf: (scopeId: string) => string[];
}

/** The coordinator's database and the admin device, without a way to change its answers. */
type Seeded = Pick<AdoptedCoordinator, "db" | "target">;
type Fixture = ReturnType<typeof setupStore>;
type Run = (sql: string, ...values: unknown[]) => Promise<unknown>;

/** Makes `fetch` ask the coordinator. */
function answerFetch(
	{ store }: Fixture,
	coordinatorId: string,
	limiter: InMemoryRequestRateLimiter = {
		check: () => ({ allowed: true, retryAfterS: 0 }),
	},
) {
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		spaceCoordinatorId: coordinatorId,
		requestRateLimit: { limiter },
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

async function grantAccess(
	{ store }: Fixture,
	{ groupId, spaces }: AdoptedGroup,
	coordinatorId: string,
) {
	for (const [scopeId, members] of Object.entries(spaces)) {
		await store.createScope({ scopeId, label: scopeId, groupId, coordinatorId });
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

async function seedGroup(group: AdoptedGroup, coordinatorId: string) {
	const fixture = setupStore(group.backend ?? "SQLite");
	const { db } = fixture;
	const fetch = answerFetch(fixture, coordinatorId, group.limiter);
	const { device, enrollment } = createAdminDevice(group.directory);
	await fixture.store.createGroup(group.groupId);
	const keys = group.deviceIds.map((deviceId) => deviceKey(deviceId));
	for (const key of [enrollment, ...keys]) await fixture.store.enrollDevice(group.groupId, key);
	await grantAccess(fixture, group, coordinatorId);
	const coordinator: AdoptedCoordinator = {
		target: { remoteUrl: REMOTE_URL, adminSecret: SECRET, device },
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
	return { coordinator, keys };
}

/** The same as `adoptedCoordinator`, but nobody has adopted the group yet. */
export async function openCoordinator(group: AdoptedGroup): Promise<AdoptedCoordinator> {
	return (await seedGroup(group, REMOTE_URL)).coordinator;
}

/**
 * A coordinator with an adopted group, which answers `fetch`, and an admin device that signs. Set
 * `CODEMEM_SYNC_KEY_STORE` to `file` first, and undo the stubs of globals and mocks afterwards.
 */
export async function adoptedCoordinator(group: AdoptedGroup): Promise<AdoptedCoordinator> {
	const { coordinator, keys } = await seedGroup(group, COORDINATOR);
	const run: Run = async (sql, ...values) => coordinator.db.prepare(sql).run(...values);
	await closeGroup(run, group.groupId, "adopted");
	const fingerprints = new Map(keys.map((key) => [key.deviceId, key.fingerprint]));
	await storeAudiences(run, group, fingerprints);
	return coordinator;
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

/** Gives the device a person and an ownership record. No access changes. */
export function giveOwner(
	{ db }: Pick<Seeded, "db">,
	deviceId: string,
	identityId: string,
	coordinatorId = COORDINATOR,
) {
	db.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = ?").run(
		identityId,
		deviceId,
	);
	db.prepare(
		`INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
		  coordinator_id, binding_id, provenance, source_ref, bound_at)
		 SELECT device_id, key_id, identity_id, ?, device_id || '-record', 'owner_enrollment', 's', 'then'
		 FROM enrolled_devices WHERE device_id = ?`,
	).run(coordinatorId, deviceId);
}

/** Gives the device a person and an ownership record, and the Spaces a Team without a roster. */
export function addTeam(coordinator: Pick<Seeded, "db">, { groupId, teamId, ...rest }: TeamDevice) {
	const { db } = coordinator;
	const { deviceId, moreDeviceIds = [], scopeIds } = rest;
	for (const id of [deviceId, ...moreDeviceIds]) giveOwner(coordinator, id, `${deviceId}-person`);
	db.prepare("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')").run(
		teamId,
		groupId,
	);
	for (const scopeId of scopeIds)
		db.prepare(
			"INSERT INTO coordinator_space_audience_entries VALUES (?, 'team', ?, NULL, NULL)",
		).run(scopeId, teamId);
}

interface Roster {
	readonly deviceMode?: "person_all_devices" | "reviewed_allowlist";
	readonly people: readonly string[];
	readonly choices?: Readonly<Record<string, "included" | "excluded">>;
}

/** Stores the Team's whole roster, as an admin's edit does. */
export async function storeRoster(
	{ target }: Seeded,
	team: { readonly groupId: string; readonly teamId: string },
	{ deviceMode = "person_all_devices", people, choices = {} }: Roster,
) {
	const view = await coordinatorReadTeamRosterAction(target, team);
	const deviceChoices = Object.entries(choices).map(([deviceId, decision]) => {
		const device = view.devices.find((row) => row.deviceId === deviceId);
		if (!device?.identityId || !device.ownershipBindingId)
			throw new Error("device without a person");
		const { keyFingerprint, ownershipBindingId } = device;
		return { deviceId, keyFingerprint, ownershipBindingId, decision };
	});
	const contents = { deviceMode, memberIdentityIds: people, deviceChoices };
	const edit = { ...team, revision: view.revision, contents };
	const { digest, projects } = await coordinatorPreviewTeamRosterAction(target, edit);
	await coordinatorCommitTeamRosterWithProjectsAction(target, {
		...edit,
		digest,
		adminDevicesUpgraded: true,
		reviewedProjects: projects ?? [],
	});
}

/** Stores what the Team says about the device. */
export function decideInTeam(
	coordinator: AdoptedCoordinator,
	{ groupId, teamId, deviceId, moreDeviceIds = [] }: Omit<TeamDevice, "scopeIds">,
	decision?: "included" | "excluded",
) {
	const devices = decision ? [deviceId, ...moreDeviceIds] : [];
	return storeRoster(
		coordinator,
		{ groupId, teamId },
		{
			people: [`${deviceId}-person`],
			choices: Object.fromEntries(devices.map((id) => [id, decision ?? "included"])),
		},
	);
}

/** An invitation by email that the person's account has claimed. Returns a way to read its state. */
export function claimedInvitation(
	{ db }: Pick<Seeded, "db">,
	{ groupId, identityId }: { readonly groupId: string; readonly identityId: string },
	{
		id = "invitation",
		kind = "team",
		destinationId = "destination",
	}: { id?: string; kind?: "team" | "space"; destinationId?: string } = {},
) {
	const table = "coordinator_person_invitations";
	const digest = Buffer.from(id).toString("hex").padEnd(64, "0");
	db.prepare(
		`INSERT INTO ${table} (invitation_id, version, group_id, destination_kind, destination_id,
		  coordinator_id, intended_email, token_digest, token_ciphertext, token_key_id, state,
		  issued_after_removal_seq, issued_after_membership_event_id, issued_destination_revision,
		  created_at, expires_at)
		 VALUES (?, ${PERSON_INVITATION_STORAGE_VERSION}, ?, ?, ?, ?, 'person@example.test', ?, 'text', 'key', 'invited',
		  0, 0, 1, '2026-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z')`,
	).run(id, groupId, kind, destinationId, COORDINATOR, digest);
	db.prepare(
		`UPDATE ${table} SET state = 'claimed', claimed_at = created_at, claim_issuer = 'issuer',
		  claim_subject = 'subject', claim_email = intended_email, claim_auth_config_revision = 'r',
		  claim_device_id = 'device', claim_public_key = 'key', claim_key_fingerprint = 'print',
		  claim_identity_id = ? WHERE invitation_id = ?`,
	).run(identityId, id);
	return () =>
		db.prepare(`SELECT state FROM ${table} WHERE invitation_id = ?`).pluck().get(id) as string;
}

/** Makes the coordinator answer as one that offers email invitations. Returns how often it was asked. */
export function offerEmailInvitations(coordinator: AdoptedCoordinator, status = 200): () => number {
	const send = coordinator.fetch.getMockImplementation();
	let asked = 0;
	coordinator.fetch.mockImplementation(async (url, init) => {
		if (!/\/person-invitations\/approvals$/u.test(url))
			return (await send?.(url, init)) as Response;
		asked += 1;
		if (status !== 200) return Response.json({ error: "unavailable" }, { status });
		const request_nonce = new Headers(init.headers).get("X-Opencode-Nonce");
		return Response.json({ version: PERSON_INVITATION_VERSION, items: [], request_nonce });
	});
	return () => asked;
}
