import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AdoptedCoordinator,
	adoptedCoordinator,
	giveOwner,
	storeRoster,
} from "./adopted-coordinator-test-fixture.js";
import { checkAdoptedRefusedAccess, refusedAccessLine } from "./adopted-refused-access.js";
import { readRefusedAccessReport, refreshRefusedAccess } from "./adopted-refused-access-report.js";
import {
	isAdoptedCoordinatorGroup,
	rememberAdoptedCoordinatorGroup,
} from "./coordinator-adopted-groups.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { connect, type Database } from "./db.js";
import { scopeDeviceRefusals } from "./scope-device-admission.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { reviewSpaceAccess, saveSpaceAccess } from "./space-access-edit.js";
import { parseSyncScopeRequest } from "./sync-scope-protocol.js";
import { applyTeamMemberRemovals } from "./team-member-removal-policy.js";
import { linkTeamToCoordinatorGroup } from "./team-member-removal-test-fixtures.js";
import { bindDevice, insertActor } from "./team-recovery-test-fixtures.js";

const GROUP = "group-a";
const HELD = "space-held";
const OTHER = "space-other";
const PROJECT = "https://git.example.invalid/team/project.git";
const URL = "https://coordinator.invalid";
const THEN = "2026-01-01T00:00:00.000Z";
const dates = { created_at: THEN, updated_at: THEN };

let directory: string;
let coordinator: AdoptedCoordinator;
let teamId: string;
/** Three admin devices. Only the first records that the Team has the Project. */
let admins: Database[];

function row(db: Database, table: string, values: Record<string, unknown>) {
	const columns = Object.keys(values);
	db.prepare(
		`INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	).run(...Object.values(values));
}

/** A Team that an admin made, or one from the Team setup, which reviewed Ada's laptop. */
type TeamKind = "made by an admin" | "from the Team setup";
const TEAM_KINDS: TeamKind[] = ["made by an admin", "from the Team setup"];

/** What the Team setup writes about Ada and her laptop. */
function includeLaptop(db: Database) {
	db.prepare(
		`UPDATE policy_teams SET provenance = 'reviewed_team_candidate',
		 device_eligibility_mode = 'reviewed_allowlist' WHERE team_id = ?`,
	).run(teamId);
	const setup = { team_id: teamId, provenance: "reviewed_team_setup", revision: "r", ...dates };
	row(db, "policy_team_memberships", {
		identity_id: "ada",
		role: "member",
		status: "reviewed_active",
		migration_state: "completed",
		idempotency_key: "ada",
		...setup,
	});
	const version = "SELECT assignment_version FROM identity_devices WHERE device_id = 'laptop'";
	row(db, "policy_team_device_decisions", {
		device_id: "laptop",
		decision: "included",
		assignment_version: db.prepare(version).pluck().get(),
		...setup,
	});
}

function adminDevice(source: Database, index: number, kind: TeamKind): Database {
	const path = join(directory, `admin-${index}.sqlite`);
	source.prepare("VACUUM INTO ?").run(path);
	const db = connect(path);
	const link = { candidateId: "team-a", coordinatorId: URL, groupId: GROUP };
	teamId = linkTeamToCoordinatorGroup(db, link);
	insertActor(db, "ada");
	bindDevice(db, "laptop", "ada");
	const named = { provenance: "test", idempotency_key: "k", migration_state: "user_managed" };
	row(db, "policy_teams", {
		team_id: teamId,
		display_name: "Team",
		status: "active",
		revision: "r",
		...named,
		...dates,
	});
	if (kind === "from the Team setup") includeLaptop(db);
	if (index === 0)
		row(db, "project_recipients", {
			canonical_project_identity: PROJECT,
			recipient_kind: "team",
			recipient_id: teamId,
			status: "active",
			policy_revision: "r",
			...named,
			...dates,
		});
	row(db, "project_scope_mappings", {
		workspace_identity: PROJECT,
		project_pattern: PROJECT,
		scope_id: HELD,
		priority: 0,
		source: "user",
		...dates,
	});
	rememberAdoptedCoordinatorGroup(db, { coordinatorUrl: URL, groupId: GROUP });
	return db;
}

/** The laptop is Ada's. The coordinator has no owner for the spare. */
async function open(spaces: Record<string, string[]>, kind: TeamKind = "made by an admin") {
	directory = mkdtempSync(join(tmpdir(), "codemem-removed-people-"));
	const deviceIds = ["laptop", "spare", "desktop"];
	coordinator = await adoptedCoordinator({ directory, groupId: GROUP, deviceIds, spaces });
	giveOwner(coordinator, "laptop", "ada");
	giveOwner(coordinator, "desktop", "bob");
	vi.stubEnv("CODEMEM_KEYS_DIR", coordinator.target.device.keysDir);
	const source = connect(coordinator.target.device.dbPath);
	admins = [0, 1, 2].map((index) => adminDevice(source, index, kind));
	source.close();
}

function close() {
	for (const db of admins.splice(0)) db.close();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(directory, { recursive: true, force: true });
}

/** Later than what was granted before, and earlier than what is granted next. */
async function removeAda() {
	const pause = () => new Promise((resolve) => setTimeout(resolve, 2));
	await pause();
	coordinator.db
		.prepare(
			`INSERT OR IGNORE INTO coordinator_team_member_removals(group_id, team_id, identity_id, removed_at)
			 VALUES (?, ?, 'ada', ?)`,
		)
		.run(GROUP, teamId, new Date().toISOString());
	await pause();
}

/** Takes over the removals and the member lists, as every sync turn does. */
async function syncTurn(db: Database, { groupId = GROUP as string | null } = {}) {
	const removals = coordinator.db.prepare("SELECT * FROM coordinator_team_member_removals").all();
	applyTeamMemberRemovals(db, {
		coordinatorId: URL,
		groupId: GROUP,
		removals: removals as never[],
		now: THEN,
	});
	db.exec("DELETE FROM scope_memberships; DELETE FROM replication_scopes");
	const group = { coordinator_id: groupId ? URL : null, group_id: groupId };
	const authority_type = groupId ? "coordinator" : "local";
	const rest = { status: "active", membership_epoch: 0, ...group };
	for (const scope_id of [HELD, OTHER]) {
		row(db, "replication_scopes", {
			scope_id,
			label: scope_id,
			kind: "team",
			authority_type,
			...rest,
			...dates,
		});
		for (const device_id of ["admin", ...coordinator.membersOf(scope_id)])
			row(db, "scope_memberships", {
				scope_id,
				device_id,
				role: "member",
				updated_at: THEN,
				...rest,
			});
	}
	await refreshTestScopeRows(db);
}

const syncsWith = (db: Database, scopeId: string, peerDeviceId: string) =>
	parseSyncScopeRequest(scopeId, true, {
		db,
		localDeviceId: "admin",
		localSigningPublicKey: CANONICAL_PUBLIC_KEY,
		authenticatedPeerSigningKey: CANONICAL_PUBLIC_KEY,
		peerDeviceId,
	}).ok;

const check = (db: Database) =>
	checkAdoptedRefusedAccess(db, {
		syncCoordinatorUrl: URL,
		syncCoordinatorAdminSecret: coordinator.target.adminSecret,
	});
const listed = async (db: Database) => {
	const { entries, uncheckedGroups } = await check(db);
	expect(uncheckedGroups).toEqual([]);
	return entries.map(({ scopeId, deviceId }) => `${deviceId} in ${scopeId}`);
};

async function edit(scopeId: string, change: { add?: string[]; remove?: string[] }) {
	const { add = [], remove = [] } = change;
	const context = { target: coordinator.target, db: admins[0] as Database };
	const wanted = { groupId: GROUP, scopeId, addDeviceIds: add, removeDeviceIds: remove };
	const review = await reviewSpaceAccess(context, [wanted]);
	const [outcome] = await saveSpaceAccess(context, review, { adminDevicesUpgraded: true });
	expect(outcome?.state).toBe("saved");
}

beforeEach(() => vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file"));
afterEach(() => vi.unstubAllEnvs());

/** Bob's Team. The desktop is Bob's. */
const TEAM = { groupId: GROUP, teamId: "team-b" };
const list = (kind: "team" | "identity", id: string) =>
	coordinator.db
		.prepare("INSERT INTO coordinator_space_audience_entries VALUES (?, ?, ?, NULL, NULL)")
		.run(HELD, kind, id);
async function shareWithTeam({ choice = "included" as "included" | null } = {}) {
	coordinator.db
		.prepare("INSERT INTO coordinator_team_group_bindings VALUES ('team-b', ?, 'then', 'admin')")
		.run(GROUP);
	await storeRoster(coordinator, TEAM, {
		deviceMode: "reviewed_allowlist",
		people: ["bob"],
		choices: choice ? { desktop: choice } : {},
	});
	list("team", "team-b");
}
const dropOwnEntry = () =>
	coordinator.db.exec(
		"DELETE FROM coordinator_space_audience_entries WHERE kind = 'device' AND subject_id = 'desktop'",
	);
/** A removal that this device never sent, so it refuses the desktop. */
const refuseDesktop = (db: Database) =>
	row(db, "recipient_policy_deny_overlays", {
		canonical_project_identity: PROJECT,
		scope_id: HELD,
		device_id: "desktop",
		generation: 1,
		reason_code: "pending_revoke",
		...dates,
	});
const desktopEntry = async (db: Database) =>
	(await check(db)).entries.find(({ deviceId }) => deviceId === "desktop");

describe("access that a Team or a person gives too", () => {
	beforeEach(() => open({ [HELD]: ["laptop", "desktop"] }));
	afterEach(close);

	it.each([
		["next to its own entry", () => {}],
		["alone", dropOwnEntry],
	])("names the Team that gives access %s, and excluding the device from it", async (_how, act) => {
		const [first] = admins as [Database];
		refuseDesktop(first);
		await shareWithTeam();
		act();
		row(first, "policy_teams", {
			team_id: "team-b",
			display_name: "Platform",
			status: "active",
			revision: "r",
			provenance: "test",
			idempotency_key: "b",
			migration_state: "user_managed",
			...dates,
		});
		list("identity", "bob");

		expect(await desktopEntry(first)).toMatchObject({
			through: expect.stringContaining('It has access through Team "Platform" (team-b).'),
			command: "codemem coordinator team exclude team-b desktop",
			instead: null,
		});
	});

	it("keeps the command for direct access when the Space's Team doesn't admit the device", async () => {
		const [first] = admins as [Database];
		refuseDesktop(first);
		await shareWithTeam({ choice: null });

		expect(await desktopEntry(first)).toMatchObject({
			command: `codemem coordinator domain access ${GROUP} ${HELD} --remove-device desktop`,
		});
	});

	it.each([
		["also has its own entry", " --remove-device desktop", () => {}],
		["has no entry of its own", "", dropOwnEntry],
	])(
		"names the person whom the Space is shared with when the device %s",
		async (_has, own, act) => {
			const [first] = admins as [Database];
			refuseDesktop(first);
			list("identity", "bob");
			act();

			const entry = await desktopEntry(first);

			expect(entry?.command).toBe(
				`codemem coordinator domain access ${GROUP} ${HELD} --remove-person bob${own}`,
			);
			expect(entry && refusedAccessLine(entry)).toContain(
				"because the Space is shared with its owner, bob. The command stops sharing the Space with this person, which also ends access for their other devices. To keep one, add --add-device <device-id>. To end the access: codemem",
			);
		},
	);
});

describe.each(TEAM_KINDS)("after a person was removed from a Team %s", (kind) => {
	beforeEach(() => open({ [HELD]: ["laptop", "spare", "desktop"], [OTHER]: ["laptop"] }, kind));
	afterEach(close);

	it("lets every admin device follow the member list, and lists the same access on each", async () => {
		await removeAda();
		for (const db of admins) await syncTurn(db);

		for (const db of admins) {
			expect(syncsWith(db, HELD, "laptop")).toBe(true);
			expect(await listed(db)).toEqual([`laptop in ${HELD}`, `laptop in ${OTHER}`]);
		}
		const [entry] = (await check(admins[2] as Database)).entries;
		expect(entry && refusedAccessLine(entry)).toBe(
			`laptop still has access to "${HELD}" after its person was removed from a Team. To end the access: codemem coordinator domain access ${GROUP} ${HELD} --remove-device laptop`,
		);
	});

	it("lists the same on an admin device that has no Team and never saw the adoption", async () => {
		const bare = connect(coordinator.target.device.dbPath);
		admins.push(bare);
		expect(bare.prepare("SELECT * FROM policy_teams").all()).toEqual([]);
		await removeAda();
		const source = {
			db: bare,
			dbPath: join(directory, "bare.sqlite"),
			config: {
				sync_coordinator_url: URL,
				sync_coordinator_admin_secret: coordinator.target.adminSecret,
				sync_coordinator_group: GROUP,
			},
		};

		await refreshRefusedAccess(source);

		expect(isAdoptedCoordinatorGroup(bare, { coordinatorUrl: URL, groupId: GROUP })).toBe(true);
		const { entries } = await check(admins[0] as Database);
		expect(entries).toHaveLength(2);
		expect(readRefusedAccessReport(source)).toMatchObject({
			state: "checked",
			entries,
			uncheckedGroups: [],
		});
	});

	it("also lists a device that only this device's records give to the person", async () => {
		const [first] = admins as [Database];
		bindDevice(first, "spare", "ada");
		await removeAda();
		await syncTurn(first);

		expect(await listed(first)).toContain(`spare in ${HELD}`);

		// It is somebody else's now, as for the check in a group that isn't adopted.
		insertActor(first, "bob");
		first.exec("UPDATE identity_devices SET identity_id = 'bob' WHERE device_id = 'spare'");
		expect(await listed(first)).not.toContain(`spare in ${HELD}`);
	});

	it("leaves out access that comes from the Space's list of people and Teams", async () => {
		coordinator.db.exec("DELETE FROM coordinator_space_audience_entries WHERE kind = 'device'");
		await removeAda();

		expect(await listed(admins[1] as Database)).toEqual([]);
	});

	/** The coordinator gives this answer to the reads whose address has this part. */
	function answerTo(part: string, body: string, status: number) {
		const answer = coordinator.fetch.getMockImplementation();
		coordinator.fetch.mockImplementation(async (url, init) =>
			url.split("?")[0]?.endsWith(part) ? new Response(body, { status }) : answer?.(url, init),
		);
	}

	it("lists it when the Space's list can't be read, but says that it isn't sure", async () => {
		await removeAda();
		answerTo("/audience", "{}", 503);

		const { entries, uncheckedGroups } = await check(admins[1] as Database);

		// It can also be access through a person or a Team, which another admin device leaves out.
		expect(uncheckedGroups).toEqual([GROUP]);

		expect(entries.map(({ deviceId, command }) => [deviceId, command])).toEqual([
			["laptop", null],
			["laptop", null],
		]);
	});

	it("names the group as unchecked when a membership doesn't say when it was given", async () => {
		await removeAda();
		for (const updated_at of [undefined, null, "soon"]) {
			const member = { scope_id: HELD, device_id: "laptop", status: "active", membership_epoch: 0 };
			answerTo(`${HELD}/members`, JSON.stringify({ items: [{ ...member, updated_at }] }), 200);

			expect((await check(admins[1] as Database)).uncheckedGroups).toEqual([GROUP]);
		}
	});

	it.each([
		["the removals", "/team-member-removals", "{}", 503],
		["the removals as a list", "/team-member-removals", "{}", 200],
		["the Spaces as a list", "/scopes", "<html></html>", 200],
		["a Space's members as a list", "/members", "<html></html>", 200],
	])("names the group as unchecked when it can't read %s", async (_what, part, body, status) => {
		await removeAda();
		answerTo(part, body, status);

		expect(await check(admins[1] as Database)).toMatchObject({
			entries: [],
			uncheckedGroups: [GROUP],
		});
	});

	it.each([
		["a group that isn't seen as adopted", "DELETE FROM adopted_coordinator_groups", GROUP],
		["another group than the adopted one", "", "group-b"],
		["no coordinator", "", null],
	])("keeps refusing the device in a Space of %s", async (_name, change, groupId) => {
		const [first] = admins as [Database];
		first.exec(change);
		await removeAda();

		await syncTurn(first, { groupId });

		const laptop = { scopeId: HELD, deviceId: "laptop" };
		const removal = { reason: "person_removed", teamId };
		const setup = kind === "from the Team setup" ? [{ reason: "no_other_access", teamId }] : [];
		expect([...scopeDeviceRefusals(first, laptop)]).toEqual([...setup, removal]);
		expect(syncsWith(first, HELD, "laptop")).toBe(false);
	});
});

const STEPS = [
	"remove Ada",
	`give ${OTHER}`,
	`take out ${HELD}`,
	`take out ${OTHER}`,
	"take out Bob's",
] as const;

/** When the laptop got the access that it has. Access that was taken out can't be given again. */
interface Expected {
	isRemoved: boolean;
	readonly given: Map<string, "before" | "after">;
	readonly gone: Set<string>;
}

async function act(step: (typeof STEPS)[number], now: Expected) {
	if (step === "remove Ada") {
		await removeAda();
		now.isRemoved = true;
		return;
	}
	if (step === "take out Bob's") {
		// An edit about another device doesn't count as giving the laptop its access again.
		if (coordinator.membersOf(HELD).includes("desktop")) await edit(HELD, { remove: ["desktop"] });
		return;
	}
	const scopeId = step.endsWith(HELD) ? HELD : OTHER;
	if (step.startsWith("take out")) {
		if (!now.given.delete(scopeId)) return;
		now.gone.add(scopeId);
		return edit(scopeId, { remove: ["laptop"] });
	}
	if (now.given.has(scopeId) || now.gone.has(scopeId)) return;
	now.given.set(scopeId, now.isRemoved ? "after" : "before");
	return edit(scopeId, { add: ["laptop"] });
}

propTest(
	"admin devices agree and list exactly the access from before the removal, in any order",
	{ seed: 165, maxRuns: 20, failureDir: ".tmp/tear-failures", timeout: 60_000, slowCaseMs: null },
	property(
		gen.constantFrom(...TEAM_KINDS),
		gen.array(gen.constantFrom(...STEPS), { maxLength: 5 }),
		async (kind, steps) => {
			await open({ [HELD]: ["laptop", "desktop"], [OTHER]: ["desktop"] }, kind);
			const now: Expected = {
				isRemoved: false,
				given: new Map([[HELD, "before"]]),
				gone: new Set(),
			};
			try {
				for (const step of steps) {
					await act(step, now);
					const left = [HELD, OTHER].filter(
						(id) => now.isRemoved && now.given.get(id) === "before",
					);
					for (const db of admins) {
						await syncTurn(db);
						for (const id of [HELD, OTHER])
							expect(syncsWith(db, id, "laptop")).toBe(now.given.has(id));
						expect(await listed(db)).toEqual(left.map((id) => `laptop in ${id}`));
					}
				}
			} finally {
				close();
			}
		},
	),
);
