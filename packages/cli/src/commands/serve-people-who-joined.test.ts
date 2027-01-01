import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "../../../core/src/adopted-coordinator-test-fixture.js";
import { rememberAdoptedCoordinatorGroup } from "../../../core/src/coordinator-adopted-groups.js";
import { refreshProjectSpacesForSync } from "../../../core/src/project-space-sync-refresh.js";
import { refreshConfiguredScopeMembershipCache } from "../../../core/src/scope-membership-cache.js";
import {
	filterReplicationOpsForSyncWithStatus,
	loadReplicationOpsSince,
} from "../../../core/src/sync-replication.js";
import { linkTeamToCoordinatorGroup } from "../../../core/src/team-member-removal-test-fixtures.js";
import * as server from "../../../viewer-server/src/index.js";
import { syncRoutes } from "../../../viewer-server/src/routes/sync.js";
import { teamAccessRoutes } from "../../../viewer-server/src/routes/team-access.js";
import { teamMemberRemovalRoutes } from "../../../viewer-server/src/routes/team-member-removal.js";
import { buildCoordinatorCommand } from "./coordinator.js";
import {
	createServeCoordinatorMaintenanceDependencies,
	runServeCoordinatorMaintenance,
} from "./serve.js";

vi.mock("@clack/prompts", async (original) => ({
	...(await original<typeof import("@clack/prompts")>()),
	confirm: async () => true,
}));

/* What an admin device knows about somebody who joined a Team by email, after the service's turns. */

const GROUP = "group-a";
const PROJECT = "/work/api";
const PERSON = `identity-invited-${"5e".repeat(16)}`;

let directory: string;
let coordinator: AdoptedCoordinator;
let store: MemoryStore;
let team: string;
let otherTeam: string;

const run = (sql: string, ...values: unknown[]) => coordinator.db.prepare(sql).run(...values);

/** The Team at the coordinator and on this device, which created it. */
function addTeam(name: string): string {
	const { remoteUrl } = coordinator.target;
	const group = { coordinatorId: remoteUrl, groupId: GROUP };
	const teamId = linkTeamToCoordinatorGroup(store.db, { candidateId: `team-${name}`, ...group });
	store.db
		.prepare(
			`INSERT INTO policy_teams(team_id, display_name, status, provenance, revision,
			 migration_state, idempotency_key, device_eligibility_mode, created_at, updated_at)
			 VALUES (?, ?, 'active', 'test', 'r', 'user_managed', ?, 'person_all_devices', 'then', 'then')`,
		)
		.run(teamId, name, `key-${name}`);
	run("INSERT INTO coordinator_team_group_bindings VALUES (?, ?, 'then', 'admin')", teamId, GROUP);
	return teamId;
}

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-people-who-joined-"));
	for (const name of Object.keys(process.env).filter((key) => key.startsWith("CODEMEM_")))
		vi.stubEnv(name, undefined);
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	coordinator = await adoptedCoordinator({
		directory,
		groupId: GROUP,
		deviceIds: ["phone", "stranger"],
		spaces: { work: ["phone"], family: [] },
	});
	const { remoteUrl, adminSecret, device } = coordinator.target;
	vi.stubEnv("CODEMEM_KEYS_DIR", device.keysDir);
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			actor_id: "me",
			actor_display_name: "Me",
			sync_enabled: true,
			sync_coordinator_url: remoteUrl,
			sync_coordinator_groups: [GROUP],
			sync_coordinator_admin_secret: adminSecret,
		}),
	);
	store = new MemoryStore(device.dbPath, { keysDir: device.keysDir });
	store.db.exec(
		"INSERT INTO actors VALUES ('me', 'Me', 1, 'active', NULL, '2026-01-01', '2026-01-01')",
	);
	rememberAdoptedCoordinatorGroup(store.db, { coordinatorUrl: remoteUrl, groupId: GROUP });
	// This device has the Space itself, so it has something to send.
	const columns = coordinator.db
		.prepare("SELECT name FROM pragma_table_info('coordinator_scope_memberships')")
		.pluck()
		.all() as string[];
	const values = columns.map((name) => (name === "device_id" ? "?" : name)).join(", ");
	run(
		`INSERT INTO coordinator_scope_memberships(${columns.join(", ")})
		 SELECT ${values} FROM coordinator_scope_memberships WHERE device_id = 'phone'`,
		device.deviceId,
	);
	giveOwner(coordinator, device.deviceId, "me");
	giveOwner(coordinator, "phone", PERSON);
	run("UPDATE enrolled_devices SET display_name = 'Ada’s phone' WHERE device_id = 'phone'");
	team = addTeam("Core");
	otherTeam = addTeam("Other");
	await storeRoster(coordinator, { groupId: GROUP, teamId: team }, { people: [PERSON] });
	await storeRoster(coordinator, { groupId: GROUP, teamId: otherTeam }, { people: [] });
});

afterEach(() => {
	store.close();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
});

/** One turn of the service's timer, late enough to ask about everything again. */
async function turn(): Promise<string | null> {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
	try {
		await runServeCoordinatorMaintenance(
			store,
			createServeCoordinatorMaintenanceDependencies(server),
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

/** Both turns: the first one records the person, and the second one their device. */
async function know() {
	await turn();
	expect(await turn()).toBeNull();
}

const people = () =>
	store.db
		.prepare("SELECT actor_id, display_name, is_local, status FROM actors WHERE actor_id <> 'me'")
		.raw()
		.all();
const ADA = [PERSON, "Ada’s phone (5e5e5e5e)", 0, "active"];

it("knows them after one turn, and has no error about their device after the next", async () => {
	expect(await turn()).toBe("coordinator enrollment reconciliation found 1 issue");
	expect(people()).toEqual([ADA]);

	expect(await turn()).toBeNull();

	expect(people()).toEqual([ADA]);
	const holder = "SELECT identity_id, provenance FROM identity_devices WHERE device_id = 'phone'";
	expect(store.db.prepare(holder).raw().all()).toEqual([[PERSON, "coordinator_enrollment"]]);
});

type Dump = Record<string, string>;

/** Every row of every table, apart from those that only keep requests and times. */
function dump(db: MemoryStore["db"] | AdoptedCoordinator["db"]): Dump {
	const names = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'")
		.pluck()
		.all() as string[];
	return Object.fromEntries(
		names.map((name) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).raw().all())]),
	);
}

const changed = (before: Dump, after: Dump) =>
	Object.keys(after)
		.filter((name) => before[name] !== after[name])
		.toSorted();

/** What this device would send to each device from each Space, as a sync decides it now. */
async function wouldSend() {
	const { keysDir, dbPath } = coordinator.target.device;
	await refreshProjectSpacesForSync(store.db, { keysDir, dbPath });
	await refreshConfiguredScopeMembershipCache(store.db, undefined, { keysDir, dbPath });
	const title = store.db.prepare("SELECT title FROM memory_items WHERE import_key = ?").pluck();
	const options = { localDeviceId: store.deviceId };
	return ["work", "family", "local-default"].flatMap((scopeId) => {
		const [ops] = loadReplicationOpsSince(store.db, null, 100, undefined, scopeId);
		return ["phone", "stranger"].flatMap((peer) =>
			filterReplicationOpsForSyncWithStatus(store.db, ops, peer, options)[0].map(
				({ entity_id }) => `${title.get(entity_id)} to ${peer} from ${scopeId}`,
			),
		);
	});
}

/**
 * Shares a Project with the Team in the Space `work`. This device has a memory in it, one outside
 * of it, and an older one that the phone made before anybody had it.
 */
function shareProject() {
	const now = new Date().toISOString();
	store.db
		.prepare(
			`INSERT INTO project_scope_mappings(workspace_identity, project_pattern, scope_id, priority,
			 source, created_at, updated_at) VALUES (?, ?, 'work', 1000, 'user', ?, ?)`,
		)
		.run(PROJECT, PROJECT, now, now);
	store.db
		.prepare(
			`INSERT INTO project_recipients(canonical_project_identity, recipient_kind, recipient_id,
			 status, provenance, policy_revision, migration_state, idempotency_key, created_at, updated_at)
			 VALUES (?, 'team', ?, 'active', 'test', 'r', 'user_managed', 'k', ?, ?)`,
		)
		.run(PROJECT, team, now, now);
	const { publicKey, fingerprint } = coordinator.db
		.prepare(
			"SELECT public_key AS publicKey, fingerprint FROM enrolled_devices WHERE device_id = 'phone'",
		)
		.get() as Record<string, string>;
	store.db
		.prepare(
			`INSERT INTO sync_peers(peer_device_id, name, pinned_fingerprint, public_key, created_at)
			 VALUES ('phone', 'Ada’s phone', ?, ?, ?)`,
		)
		.run(fingerprint, publicKey, now);
	const metadata = { project_name_source: "chosen" };
	for (const project of ["api", "diary", "older"]) {
		const session = store.startSession({ cwd: `/work/${project}`, project, metadata });
		store.remember(session, "discovery", project, `${project} body`, 0.5, [], {
			visibility: "shared",
		});
	}
	store.db.exec(
		"UPDATE memory_items SET origin_device_id = 'phone', actor_id = NULL WHERE title = 'older'",
	);
}

it("sends nothing more, and changes nothing at the coordinator, because of the record", async () => {
	run("INSERT INTO coordinator_project_spaces VALUES (?, 'api', 'work', '[]', 3, 'then')", GROUP);
	await wouldSend();
	shareProject();
	const before = { sends: await wouldSend(), there: dump(coordinator.db), here: dump(store.db) };
	expect(before.sends).toEqual(["api to phone from work"]);

	await know();

	expect(people()).toEqual([ADA]);
	expect(changed(before.there, dump(coordinator.db))).toEqual(["request_nonces"]);
	// None of them is a memory, a pairing, a Space, or whom a Project is shared with.
	expect(changed(before.here, dump(store.db))).toEqual([
		"actors",
		"coordinator_enrollment_reconciliation_issues",
		"identity_devices",
		"maintenance_jobs",
		"policy_team_coordinator_links",
		"policy_team_memberships",
		"recipient_policy_authority_states",
		"sync_peer_removal_check_state",
	]);
	expect(await wouldSend()).toEqual(before.sends);
});

const ROUTES: Record<string, (getStore: () => MemoryStore) => ReturnType<typeof teamAccessRoutes>> =
	{
		actors: syncRoutes,
		"team-access": teamAccessRoutes,
		"recipient-policy": teamMemberRemovalRoutes,
	};

/** Asks the Viewer, and expects it to do it. */
async function viewer(path: string, body: object): Promise<Record<string, unknown>> {
	const routes = ROUTES[path.split("/")[0] ?? ""];
	if (!routes) throw new Error(`no routes for ${path}`);
	const response = await routes(() => store).request(`/api/sync/${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const answer = (await response.json()) as Record<string, unknown>;
	expect({ status: response.status, answer }).toMatchObject({ status: 200 });
	return answer;
}

/** After a removal, with two more turns that read the Team again. */
async function expectRemoved() {
	expect(coordinator.membersOf("work")).not.toContain("phone");
	await turn();
	await turn();
	const members = "SELECT identity_id, status FROM policy_team_memberships WHERE team_id = ?";
	expect(store.db.prepare(members).raw().all(team)).toEqual([[PERSON, "revoked"]]);
	expect(people()).toEqual([ADA]);
}

it("can remove them from the Team in the Viewer", async () => {
	await know();
	const removals = `recipient-policy/v1/teams/${team}/member-removals`;
	const preview = await viewer(`${removals}/preview`, { identityId: PERSON });
	expect(preview).toMatchObject({
		displayName: "Ada’s phone (5e5e5e5e)",
		devices: [{ deviceId: "phone" }],
	});

	const { expectedDigest } = preview;
	const ownEntryDecisions = [{ scopeId: "work", deviceId: "phone", decision: "take_out" }];
	const commit = {
		identityId: PERSON,
		expectedDigest,
		revokeInvitationIds: [],
		ownEntryDecisions,
	};
	expect(await viewer(`${removals}/commit`, commit)).toMatchObject({ state: "removed" });

	await expectRemoved();
});

it("can remove them from the Team in the terminal", async () => {
	await know();
	const said: string[] = [];
	vi.spyOn(console, "log").mockImplementation((line) => void said.push(String(line)));
	vi.spyOn(p.log, "success").mockImplementation((line) => void said.push(String(line)));
	vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: true } as typeof process.stdin);
	for (const stream of [process.stdout, process.stderr])
		Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
	const { dbPath, keysDir = "" } = coordinator.target.device;

	await buildCoordinatorCommand().parseAsync(
		["team", "remove-person", team, PERSON, "--db-path", dbPath, "--keys-dir", keysDir],
		{ from: "user" },
	);

	for (const stream of [process.stdout, process.stderr]) Reflect.deleteProperty(stream, "isTTY");
	expect(said.join("\n")).toMatch(/Ada’s phone \(5e5e5e5e\) is removed\./u);
	await expectRemoved();
});

it("can add them to another Team under the name that an admin gave them", async () => {
	await know();
	await viewer("actors/rename", { actor_id: PERSON, display_name: "Ada Lovelace" });
	run("UPDATE enrolled_devices SET display_name = 'Other name' WHERE device_id = 'phone'");
	await know();
	expect(people()).toEqual([[PERSON, "Ada Lovelace", 0, "active"]]);

	const change = { choices: [], addIdentityId: PERSON };
	const preview = await viewer(`team-access/${otherTeam}/preview`, change);
	expect(preview).toMatchObject({ person: { name: "Ada Lovelace" } });
	const { digest } = preview;
	await viewer(`team-access/${otherTeam}/commit`, { ...change, digest });

	const members = "SELECT identity_id FROM policy_team_memberships WHERE team_id = ?";
	expect(store.db.prepare(members).pluck().all(otherTeam)).toEqual([PERSON]);
});
