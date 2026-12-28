/* A reviewed Project record change can also name the access revision of each affected Space. Any
 * access change saved since the review then refuses the write. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	BetterSqliteCoordinatorStore,
	connectCoordinator,
} from "./better-sqlite-coordinator-store.js";
import { sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import {
	CoordinatorProjectSpaceError,
	type CoordinatorSetProjectSpaceInput,
	PROJECT_SPACE_RECORDS_FEATURE,
	type ReviewedSpaceRevision,
} from "./coordinator-project-space-store.js";
import type { AudienceEdit } from "./coordinator-space-audience-plan.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

const GROUP = "group-a";
const COORDINATOR = "coordinator";
const CHANGED = "project_space_audience_changed";

let dir: string;
let closers: Array<() => void | Promise<void>>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-access-"));
	closers = [];
});

afterEach(async () => {
	for (const close of closers) await close();
	rmSync(dir, { recursive: true, force: true });
});

interface Opened {
	store: CoordinatorStore;
	db: InstanceType<typeof Database>;
}

const stores: Array<[string, () => Opened]> = [
	[
		"SQLite",
		() => {
			const store = new BetterSqliteCoordinatorStore(join(dir, "coordinator.sqlite"));
			closers.push(() => store.close());
			return { store, db: store.db };
		},
	],
	[
		"D1",
		() => {
			const db = connectCoordinator(join(dir, "d1.sqlite"));
			closers.push(() => db.close());
			return { store: new D1CoordinatorStore(sqliteD1(db)), db };
		},
	],
];

const admin = deviceKey("admin");
const off = deviceKey("off");

/**
 * An adopted group. Its Space `new` has the admin's entry at revision 2, and `old` has it at
 * revision 1. `legacy` has no managed access. The Team `team` has one person, who has no device,
 * and the device `off` is turned off.
 */
async function adopted({ store, db }: Opened) {
	await store.createGroup(GROUP);
	for (const device of [admin, off]) await store.enrollDevice(GROUP, device);
	await store.upsertPresence({
		groupId: GROUP,
		deviceId: admin.deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});
	db.prepare("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = ?").run(off.deviceId);
	for (const scopeId of ["new", "old", "legacy"])
		await store.createScope({
			scopeId,
			label: scopeId,
			groupId: GROUP,
			coordinatorId: COORDINATOR,
		});
	await closeGroup(async (sql, ...values) => db.prepare(sql).run(...values), GROUP, "adopted");
	db.exec(`DELETE FROM coordinator_managed_scopes;
		INSERT INTO coordinator_managed_scopes VALUES ('new', '${COORDINATOR}', '${GROUP}', 1);
		INSERT INTO coordinator_managed_scopes VALUES ('old', '${COORDINATOR}', '${GROUP}', 1);
		INSERT INTO coordinator_team_group_bindings (team_id, group_id, bound_at, source)
			VALUES ('team', '${GROUP}', 'then', 'admin');
		INSERT INTO coordinator_teams (team_id, revision, device_mode, adopted_by_device_id, adopted_at)
			VALUES ('team', 1, 'person_all_devices', 'admin', '2026-01-01T00:00:00.000Z');
		INSERT INTO coordinator_team_members VALUES ('team', 'newcomer');
		INSERT INTO coordinator_device_ownership_bindings (device_id, key_id, identity_id,
			coordinator_id, binding_id, provenance, source_ref, bound_at)
			VALUES ('gone', '${"a".repeat(64)}', 'newcomer', '${COORDINATOR}', 'b', 'owner_enrollment', 'r', 'then')`);
	const adminEntry = {
		kind: "device" as const,
		deviceId: admin.deviceId,
		keyFingerprint: admin.fingerprint,
		ownershipBindingId: null,
	};
	const offEntry = { ...adminEntry, deviceId: off.deviceId, keyFingerprint: off.fingerprint };
	await edit(store, "new", [adminEntry]);
	return { adminEntry, offEntry };
}

/** Saves the Space's access as another admin would. */
async function edit(store: CoordinatorStore, scopeId: string, entries: AudienceEdit["entries"]) {
	const audiences = store.spaceAudiences;
	if (!audiences) throw new Error("no audiences");
	const target = { groupId: GROUP, scopeId };
	const read = await audiences.read(target);
	if (read.kind !== "audience") throw new Error(read.reason);
	const request = { ...target, revision: read.revision, entries };
	const plan = await audiences.preview(request);
	if (plan.kind !== "plan") throw new Error(plan.reason);
	const saved = await audiences.commit({
		...request,
		digest: plan.digest,
		adminDevicesUpgraded: true,
		signedBy: { deviceId: admin.deviceId, publicKey: admin.publicKey },
	});
	if (saved.kind !== "committed") throw new Error(saved.reason);
	return saved;
}

const MEMBER: ReviewedSpaceMember = {
	scope_id: "new",
	device_id: admin.deviceId,
	public_key: admin.publicKey,
	identity_id: null,
	receives: true,
};
const REVIEWED: ReviewedSpaceRevision[] = [{ scope_id: "new", revision: 2 }];

let effects = 0;
const change = (
	reviewedAccessRevisions: ReviewedSpaceRevision[] | undefined,
	extra: Partial<CoordinatorSetProjectSpaceInput> = {},
): CoordinatorSetProjectSpaceInput => {
	effects += 1;
	return {
		groupId: GROUP,
		projectName: "garden",
		scopeId: "new",
		approvedRemotes: [],
		effectId: `effect-${effects}`,
		expectedRevision: null,
		reviewedAudience: [MEMBER],
		reviewedLastChange: null,
		reviewedAccessRevisions,
		...extra,
	};
};

async function outcome(store: CoordinatorStore, input: CoordinatorSetProjectSpaceInput) {
	try {
		await store.setProjectSpace(input);
	} catch (error) {
		if (error instanceof CoordinatorProjectSpaceError) return error.code;
		throw error;
	}
	return "recorded";
}

type Entries = Awaited<ReturnType<typeof adopted>>;

describe.each(stores)("%s reviewed access revision", (_name, open) => {
	it("writes while the Space is at the reviewed revision", async () => {
		const opened = open();
		await adopted(opened);

		expect(await outcome(opened.store, change(REVIEWED))).toBe("recorded");
	});

	it.each<[string, (entries: Entries) => AudienceEdit["entries"]]>([
		[
			"a Team whose people have no device yet",
			({ adminEntry }) => [adminEntry, { kind: "team", teamId: "team" }],
		],
		[
			"a person with no device yet",
			({ adminEntry }) => [adminEntry, { kind: "identity", identityId: "newcomer" }],
		],
		["a device that is turned off", ({ adminEntry, offEntry }) => [adminEntry, offEntry]],
	])("refuses after a saved entry for %s", async (_label, entries) => {
		const opened = open();
		const seeded = await adopted(opened);
		const saved = await edit(opened.store, "new", entries(seeded));
		expect(saved).toMatchObject({ gains: [], loses: [] });

		expect(await outcome(opened.store, change(REVIEWED))).toBe(CHANGED);
		expect(await opened.store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("refuses after a saved entry was removed again", async () => {
		const opened = open();
		const { adminEntry, offEntry } = await adopted(opened);
		await edit(opened.store, "new", [adminEntry, offEntry]);
		await edit(opened.store, "new", [adminEntry]);

		expect(await outcome(opened.store, change(REVIEWED))).toBe(CHANGED);
	});

	it("still refuses changed members at an unchanged revision", async () => {
		const opened = open();
		await adopted(opened);

		const missing = change(REVIEWED, { reviewedAudience: [] });
		expect(await outcome(opened.store, missing)).toBe(CHANGED);
	});

	it("checks the old and source Spaces too", async () => {
		const opened = open();
		const { adminEntry } = await adopted(opened);
		await edit(opened.store, "old", [adminEntry]);
		// An adopted group takes a Space only from a write that checks access.
		await opened.store.setProjectSpace(
			change([{ scope_id: "old", revision: 2 }], {
				scopeId: "old",
				reviewedAudience: [{ ...MEMBER, scope_id: "old" }],
			}),
		);
		const moved = (revisions: ReviewedSpaceRevision[], extra = {}) =>
			change(revisions, {
				expectedRevision: 1,
				reviewedLastChange: 1,
				reviewedAudience: [MEMBER, { ...MEMBER, scope_id: "old" }],
				...extra,
			});
		const at = (old: number) => [...REVIEWED, { scope_id: "old", revision: old }];

		expect(await outcome(opened.store, moved(REVIEWED))).toBe(CHANGED);
		expect(await outcome(opened.store, moved(at(1)))).toBe(CHANGED);
		const sourced = moved(REVIEWED, { sourceScopeIds: ["old"] });
		expect(await outcome(opened.store, sourced)).toBe(CHANGED);
		expect(await outcome(opened.store, moved(at(2)))).toBe("recorded");
	});

	it.each<[string, ReviewedSpaceRevision[], string]>([
		["no revision for a Space that has one", [{ scope_id: "new", revision: null }], CHANGED],
		["no entry for an affected Space", [], CHANGED],
		[
			"another Space beside the affected one",
			[...REVIEWED, { scope_id: "x", revision: 7 }],
			"recorded",
		],
		["a Space twice", [...REVIEWED, ...REVIEWED], "invalid_project_space_input"],
		["a revision of zero", [{ scope_id: "new", revision: 0 }], "invalid_project_space_input"],
	])("with %s", async (_label, revisions, expected) => {
		const opened = open();
		await adopted(opened);

		expect(await outcome(opened.store, change(revisions))).toBe(expected);
	});

	it("takes a Space without managed access as reviewed with no revision", async () => {
		const opened = open();
		await adopted(opened);
		const legacy = (revision: number | null) =>
			change([{ scope_id: "legacy", revision }], { scopeId: "legacy", reviewedAudience: [] });

		expect(await outcome(opened.store, legacy(1))).toBe(CHANGED);
		expect(await outcome(opened.store, legacy(null))).toBe("recorded");
	});

	it("refuses when a Space got managed access after it was reviewed without", async () => {
		const opened = open();
		await adopted(opened);
		const reviewed = change([{ scope_id: "legacy", revision: null }], {
			scopeId: "legacy",
			reviewedAudience: [],
		});
		opened.db
			.prepare("INSERT INTO coordinator_managed_scopes VALUES ('legacy', ?, ?, 1)")
			.run(COORDINATOR, GROUP);

		expect(await outcome(opened.store, reviewed)).toBe(CHANGED);
		expect(await opened.store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("takes revisions only with the reviewed members", async () => {
		const opened = open();
		await adopted(opened);

		const unreviewed = change(REVIEWED, { reviewedAudience: undefined });
		expect(await outcome(opened.store, unreviewed)).toBe("invalid_project_space_input");
	});
});
