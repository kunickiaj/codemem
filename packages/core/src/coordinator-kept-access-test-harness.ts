import { describe, expect, it } from "vitest";
import {
	type AudienceContext,
	type AudienceFixture,
	audienceRun,
	choose,
	identity,
	setEnrollment,
	setMembership,
	snapshot,
	team,
	turnOff,
} from "./coordinator-audience-derivation-test-harness.js";
import type { KeepAccessRequest } from "./coordinator-kept-access.js";
import type { AudienceEdit } from "./coordinator-space-audience-plan.js";
import { adoptSpace, storeEntry } from "./coordinator-space-audience-plan-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

/** Whatever already has the name of the table when 0071 is applied. */
export const KEPT_ACCESS_COLLISIONS = [
	"CREATE TABLE coordinator_kept_access (scope_id TEXT)",
	"CREATE VIEW coordinator_kept_access AS SELECT 1 AS scope_id",
	"CREATE TABLE Coordinator_Kept_Access (scope_id TEXT)",
];

type Device = Awaited<ReturnType<AudienceContext["device"]>>;
type Entries = AudienceEdit["entries"];

type WithStore = (
	use: (db: AudienceFixture, store: CoordinatorStore) => Promise<void>,
) => Promise<void>;

/** A device of one's own in a Space, whose person an admin then removes from Teams. */
export interface KeptAccessContext extends AudienceContext {
	readonly store: CoordinatorStore;
	readonly admin: Device;
	readonly laptop: Device;
	/** Removes the laptop's person from this Team, and returns the number of the removal. */
	removeFrom(teamId: string, identityId?: string): Promise<number>;
	/** What the admin's device reads before they decide. */
	review(): Promise<Pick<KeepAccessRequest, "reviewedRemoval" | "entries">>;
	/** Sends "keep", and returns the devices for which it was stored. */
	keep(request: Partial<KeepAccessRequest> & { removalSeq: number }): Promise<string[]>;
	/** The devices whose entry counts as kept. */
	kept(): Promise<string[]>;
	/** How many rows are stored, whether or not they count. */
	rows(): Promise<number>;
	/** `returning` names the devices that lost the Space and get it back. */
	save(entries: Entries, returning?: readonly string[]): Promise<void>;
}

const required = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error("The store has no such operations.");
	return value;
};

async function seed(context: AudienceContext, store: CoordinatorStore): Promise<KeptAccessContext> {
	const { db, scope } = context;
	const { groupId, scopeId } = scope;
	await adoptSpace(context);
	const admin = await context.device("z-admin");
	const laptop = await context.device("laptop", { membership: true });
	await storeEntry(context, laptop.entry);
	const operations = required(store.keptAccess);
	const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
	const view = async () => {
		const read = await operations.read(groupId);
		if (read.kind === "refused") throw new Error(read.reason);
		return read;
	};
	const review = async () => {
		const { removals, entries } = await view();
		const mine = removals.find((row) => row.identityId === laptop.identityId);
		return {
			reviewedRemoval: mine?.number ?? 0,
			entries: entries.map(({ keptFor: _keptFor, ...entry }) => entry),
		};
	};
	return {
		...context,
		store,
		admin,
		laptop,
		review,
		removeFrom: async (teamId, identityId = laptop.identityId) => {
			const removedByDeviceId = admin.deviceId;
			const input = { groupId, teamId: `${db.prefix}-${teamId}`, identityId, removedByDeviceId };
			return (await store.recordTeamMemberRemoval?.(input))?.removal.removal_seq ?? 0;
		},
		keep: async (request) => {
			const reviewed = { ...(await review()), groupId, identityId: laptop.identityId, signedBy };
			const result = await operations.keep({ ...reviewed, ...request });
			if (result.kind === "refused") throw new Error(result.reason);
			return result.stored.map(({ deviceId }) => deviceId);
		},
		kept: async () =>
			(await view()).entries.flatMap(({ deviceId, keptFor }) => (keptFor ? [deviceId] : [])),
		rows: async () => (await db.query("SELECT * FROM coordinator_kept_access")).length,
		save: async (entries, returning) => {
			const audiences = required(store.spaceAudiences);
			const now = await audiences.read(scope);
			const revision = now.kind === "audience" ? now.revision : 0;
			const plan = await audiences.preview({ groupId, scopeId, revision, entries, returning });
			if (plan.kind === "refused") throw new Error(plan.reason);
			const reviewed = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
			const edit = { groupId, scopeId, revision, entries, returning };
			const saved = await audiences.commit({ ...edit, ...reviewed });
			if (saved.kind === "refused") throw new Error(saved.reason);
		},
	};
}

export type KeptAccessRun = (test: (context: KeptAccessContext) => Promise<void>) => Promise<void>;

/** The laptop's entry is kept after one removal. */
async function keepLaptop({ review, removeFrom, keep, laptop }: KeptAccessContext) {
	const reviewed = await review();
	expect(await keep({ ...reviewed, removalSeq: await removeFrom("first") })).toEqual([
		laptop.deviceId,
	]);
}

function registerKeeping(run: KeptAccessRun) {
	it("remembers a kept entry, and changes nothing else", () =>
		run(async (context) => {
			const { db, laptop, removeFrom, review, keep, kept } = context;
			const reviewed = await review();
			const removalSeq = await removeFrom("first");
			expect(await kept()).toEqual([]);
			const before = await snapshot(db);

			expect(await keep({ ...reviewed, removalSeq })).toEqual([laptop.deviceId]);

			expect(await kept()).toEqual([laptop.deviceId]);
			expect(await snapshot(db)).toEqual(before);
		}));

	it("stores it for a person who was removed before the review", () =>
		run(async ({ laptop, removeFrom, keep, kept }) => {
			const removalSeq = await removeFrom("first");
			expect(await keep({ removalSeq })).toEqual([laptop.deviceId]);
			expect(await kept()).toEqual([laptop.deviceId]);
		}));

	it("asks again after a removal from another Team, and takes the new answer", () =>
		run(async (context) => {
			const { laptop, removeFrom, keep, kept } = context;
			await keepLaptop(context);

			const removalSeq = await removeFrom("second");
			expect(await kept()).toEqual([]);

			expect(await keep({ removalSeq })).toEqual([laptop.deviceId]);
			expect(await kept()).toEqual([laptop.deviceId]);
		}));
}

function registerOtherRemovals(run: KeptAccessRun) {
	it.each([
		["before", ["other", "mine"]],
		["after", ["mine", "other"]],
	])("stores nothing when another removal lands %s the admin's own", (_when, order) =>
		run(async ({ removeFrom, review, keep, rows }) => {
			const reviewed = await review();
			const numbers = new Map<string, number>();
			for (const teamId of order) numbers.set(teamId, await removeFrom(teamId));

			expect(await keep({ ...reviewed, removalSeq: numbers.get("mine") ?? 0 })).toEqual([]);
			expect(await rows()).toBe(0);
		}),
	);

	it("stores nothing for a removal that isn't on record for this person", () =>
		run(async ({ admin, removeFrom, keep, rows }) => {
			const removalSeq = await removeFrom("first", admin.identityId);
			for (const number of [removalSeq, removalSeq + 1])
				expect(await keep({ removalSeq: number })).toEqual([]);
			await removeFrom("first");
			for (const number of [removalSeq, 0]) expect(await keep({ removalSeq: number })).toEqual([]);
			expect(await rows()).toBe(0);
		}));
}

function registerReviewedEntry(run: KeptAccessRun) {
	it("stores nothing for an entry that was replaced after the review while the access went on", () =>
		run(async ({ laptop, save, review, removeFrom, keep, rows }) => {
			await save([laptop.entry, identity(laptop.identityId)]);
			const reviewed = await review();
			const removalSeq = await removeFrom("first");
			await save([identity(laptop.identityId)]);
			await save([laptop.entry, identity(laptop.identityId)]);

			const [now] = (await review()).entries;
			const [before] = reviewed.entries;
			expect(now).toEqual({ ...before, audienceRevision: (before?.audienceRevision ?? 0) + 2 });
			expect(await keep({ ...reviewed, removalSeq })).toEqual([]);
			expect(await rows()).toBe(0);
		}));

	it.each<[string, Partial<KeepAccessRequest["entries"][number]>]>([
		["key", { keyFingerprint: "f".repeat(64) }],
		["ownership record", { ownershipBindingId: null }],
		["membership", { membershipEpoch: 1 }],
		["revision of the Space", { audienceRevision: 2 }],
		["Space", { scopeId: "elsewhere" }],
		["device", { deviceId: "somebody" }],
	])("stores nothing when the %s isn't the reviewed one", (_what, change) =>
		run(async ({ removeFrom, review, keep, rows }) => {
			const { reviewedRemoval, entries } = await review();
			const changed = entries.map((entry) => ({ ...entry, ...change }));
			const removalSeq = await removeFrom("first");
			expect(await keep({ reviewedRemoval, entries: changed, removalSeq })).toEqual([]);
			expect(await rows()).toBe(0);
		}),
	);
}

function registerSigner(run: KeptAccessRun) {
	it.each<[string, (context: KeptAccessContext) => Promise<unknown>]>([
		["is off", ({ db, admin }) => turnOff(db, admin)],
		[
			"has another key",
			({ db, admin }) =>
				setEnrollment(db, admin.deviceId, "public_key = 'another', key_id = 'another'"),
		],
	])("stores nothing when the admin device %s", (_what, change) =>
		run(async (context) => {
			const { removeFrom, keep, rows } = context;
			const removalSeq = await removeFrom("first");
			await change(context);
			expect(await keep({ removalSeq })).toEqual([]);
			expect(await rows()).toBe(0);
		}),
	);

	it("stores nothing when the admin device has no key ID that a block could name", () =>
		run(async ({ db, admin, removeFrom, keep, rows }) => {
			const removalSeq = await removeFrom("first");
			await setEnrollment(db, admin.deviceId, "key_id = NULL");
			expect(await keep({ removalSeq })).toEqual([]);
			// Without it, no device could be removed from this database.
			await setEnrollment(db, admin.deviceId, `key_id = '${admin.keyId}'`);
			expect(await rows()).toBe(0);
		}));

	it("stores nothing when the admin device is blocked by its ID or its key", () =>
		run(async ({ db, admin, removeFrom, keep, rows }) => {
			const removalSeq = await removeFrom("first");
			for (const [kind, value] of [
				["device_id", admin.deviceId],
				["ed25519_key", admin.keyId],
			] as const) {
				await db.query("DELETE FROM coordinator_device_revocations");
				await db.query(
					`INSERT INTO coordinator_device_revocations
					 VALUES (?, ?, 'block', 'group', 'device', 'key', 'print', NULL, 'then')`,
					kind,
					value,
				);
				expect(await keep({ removalSeq })).toEqual([]);
			}
			await db.query("DELETE FROM coordinator_device_revocations");
			expect(await rows()).toBe(0);
		}));
}

function registerScope(run: KeptAccessRun) {
	it("lists no entry of an archived Space or another group", () =>
		run(async (context) => {
			const { db, scope, store, kept, review } = context;
			await keepLaptop(context);
			expect(await store.keptAccess?.read(scope.otherGroup)).toEqual({
				kind: "view",
				removals: [],
				entries: [],
			});
			await db.query(
				"UPDATE coordinator_scopes SET status = 'archived' WHERE scope_id = ?",
				scope.scopeId,
			);
			expect((await review()).entries).toEqual([]);
			expect(await kept()).toEqual([]);
		}));
}

function registerWithoutAccess(run: KeptAccessRun) {
	it("neither lists nor stores an entry while its device is off, and keeps the answer", () =>
		run(async (context) => {
			const { db, laptop, removeFrom, review, keep, kept, rows } = context;
			const reviewed = await review();
			const removalSeq = await removeFrom("first");
			await turnOff(db, laptop);
			expect((await review()).entries).toEqual([]);
			expect(await keep({ ...reviewed, removalSeq })).toEqual([]);
			expect(await rows()).toBe(0);

			await setEnrollment(db, laptop.deviceId, "enabled = 1");
			expect(await keep({ ...reviewed, removalSeq })).toEqual([laptop.deviceId]);
			await turnOff(db, laptop);
			expect(await kept()).toEqual([]);
			await setEnrollment(db, laptop.deviceId, "enabled = 1");
			expect(await kept()).toEqual([laptop.deviceId]);
		}));

	it.each([
		["is from before the Space's current number", "membership_epoch = -1"],
		["names another group", "group_id = 'another'"],
		["names another coordinator", "coordinator_id = 'another'"],
		["names another issuer", "manifest_issuer_device_id = 'another'"],
		["names another manifest", "manifest_hash = 'another'"],
	])("neither lists nor stores an entry whose membership %s", (_what, change) =>
		run(async ({ db, laptop, removeFrom, review, keep, rows }) => {
			const reviewed = await review();
			const removalSeq = await removeFrom("first");
			await setMembership(db, laptop, change);
			expect((await review()).entries).toEqual([]);
			const entries = reviewed.entries.map((entry) =>
				change.startsWith("membership_epoch") ? { ...entry, membershipEpoch: -1 } : entry,
			);
			expect(await keep({ ...reviewed, entries, removalSeq })).toEqual([]);
			expect(await rows()).toBe(0);
		}),
	);
}

function registerLapses(run: KeptAccessRun) {
	it("still counts after a save that leaves the entry as it is", () =>
		run(async (context) => {
			const { admin, laptop, save, kept } = context;
			await keepLaptop(context);
			await save([laptop.entry, admin.entry]);
			await save([laptop.entry]);
			expect(await kept()).toEqual([laptop.deviceId]);
		}));

	it("doesn't count again when the entry is taken out and added while the access goes on", () =>
		run(async (context) => {
			const { laptop, save, kept, rows, review } = context;
			await save([laptop.entry, identity(laptop.identityId)]);
			await keepLaptop(context);
			const before = await review();

			await save([identity(laptop.identityId)]);
			expect(await rows()).toBe(0);
			await save([laptop.entry, identity(laptop.identityId)]);

			// The membership is the same one, so its number can't tell the two entries apart.
			expect((await review()).entries).toMatchObject(
				before.entries.map(({ audienceRevision: _revision, ...entry }) => entry),
			);
			expect(await kept()).toEqual([]);
		}));

	it("doesn't count after a save by a coordinator that doesn't know the table", () =>
		run(async (context) => {
			const { admin, db, scope, laptop, save, kept } = context;
			await keepLaptop(context);
			await db.query(
				"UPDATE coordinator_managed_scopes SET revision = revision + 1 WHERE scope_id = ?",
				scope.scopeId,
			);
			expect(await kept()).toEqual([]);
			await save([laptop.entry, admin.entry]);
			expect(await kept()).toEqual([]);
		}));
}

function registerChanges(run: KeptAccessRun) {
	it.each<[string, (context: KeptAccessContext) => Promise<unknown>]>([
		[
			"the membership has another number",
			({ db, laptop }) => setMembership(db, laptop, "membership_epoch = membership_epoch + 2"),
		],
		[
			"the device has another key",
			({ db, laptop }) => setEnrollment(db, laptop.deviceId, "fingerprint = 'another'"),
		],
		[
			"the entry has another key",
			({ db, scope }) =>
				db.query(
					`UPDATE coordinator_space_audience_entries SET key_fingerprint = '${"e".repeat(64)}'
					 WHERE scope_id = ? AND kind = 'device'`,
					scope.scopeId,
				),
		],
		[
			"the entry and the device both have another key",
			async ({ db, laptop, scope }) => {
				const other = "e".repeat(64);
				await setEnrollment(db, laptop.deviceId, `fingerprint = '${other}'`);
				await db.query(
					`UPDATE coordinator_space_audience_entries SET key_fingerprint = '${other}'
					 WHERE scope_id = ? AND kind = 'device'`,
					scope.scopeId,
				);
			},
		],
		[
			"the entry has another ownership record",
			({ db, scope }) =>
				db.query(
					`UPDATE coordinator_space_audience_entries SET ownership_binding_id = 'another'
					 WHERE scope_id = ? AND kind = 'device'`,
					scope.scopeId,
				),
		],
	])("doesn't count when %s", (_what, change) =>
		run(async (context) => {
			await keepLaptop(context);
			await change(context);
			expect(await context.kept()).toEqual([]);
		}),
	);
}

/** Saves the Team with the laptop included, also if it had lost the Space, or excluded. */
export async function editTeam(
	{ admin, laptop, scope, store }: KeptAccessContext,
	teamId: string,
	decision: "included" | "excluded",
): Promise<void> {
	const { groupId, scopeId } = scope;
	const rosters = required(store.teamRosters);
	const now = await rosters.read({ groupId, teamId });
	if (now.kind === "refused") throw new Error(now.reason);
	const { kind: _kind, ...pin } = laptop.entry;
	const edit = {
		groupId,
		teamId,
		revision: now.revision,
		contents: {
			deviceMode: "reviewed_allowlist" as const,
			memberIdentityIds: [laptop.identityId],
			deviceChoices: [{ ...pin, decision }],
		},
		returning: decision === "included" ? [{ scopeId, deviceId: laptop.deviceId }] : [],
	};
	const plan = await rosters.preview(edit);
	if (plan.kind === "refused") throw new Error(plan.reason);
	const signedBy = { deviceId: admin.deviceId, publicKey: admin.publicKey };
	const reviewed = { digest: plan.digest, adminDevicesUpgraded: true, signedBy };
	const saved = await rosters.commit({ ...edit, ...reviewed });
	if (saved.kind === "refused") throw new Error(saved.reason);
}

/** Every operation of a store that can end the access, and the device's own entry with it or not. */
export const ENDINGS: [string, (context: KeptAccessContext) => Promise<unknown>][] = [
	["a save of the Space", ({ save, admin }) => save([admin.entry])],
	[
		"the removal of the device",
		({ store, laptop }) => store.removeDevice(laptop.groupId, laptop.deviceId),
	],
	[
		"the removal of the enrollment",
		async ({ store, laptop }) =>
			store.removeEnrollment?.({ groupId: laptop.groupId, deviceId: laptop.deviceId }),
	],
	[
		"the reviewed removal of the device",
		async ({ store, laptop }) => {
			const deviceIds = [laptop.deviceId];
			const preview = await store.previewDeviceRemoval?.({ deviceIds });
			if (preview?.kind !== "ready") throw new Error("The removal can't be previewed.");
			const expectedDigest = preview.expected_digest;
			await store.removeDeviceEnrollments?.({ deviceIds, expectedDigest });
		},
	],
	[
		"a block",
		({ store, laptop }) =>
			store.createDeviceRevocation({
				groupId: laptop.groupId,
				deviceId: laptop.deviceId,
				publicKey: laptop.publicKey,
				fingerprint: laptop.entry.keyFingerprint,
			}),
	],
	[
		"an older admin route",
		({ store, laptop, scope }) =>
			store.revokeScopeMembership({
				scopeId: scope.scopeId,
				deviceId: laptop.deviceId,
				effectId: "older",
			}),
	],
	[
		"a removal from a Team that excludes the device",
		async (context) => {
			const { db, laptop, store } = context;
			const teamId = await context.team(laptop);
			await storeEntry(context, team(teamId));
			await choose(db, teamId, laptop.entry, "excluded");
			const { groupId, identityId } = laptop;
			await store.recordTeamMemberRemoval?.({ groupId, teamId, identityId });
		},
	],
	[
		"a Team edit",
		async (context) => {
			const teamId = await context.team(context.laptop, "reviewed_allowlist");
			await storeEntry(context, team(teamId));
			await editTeam(context, teamId, "excluded");
		},
	],
];

/** Whether the laptop still has access. */
export const hasAccess = async ({ db, laptop }: KeptAccessContext) =>
	(
		await db.query(
			"SELECT 1 FROM coordinator_scope_memberships WHERE device_id = ? AND status = 'active'",
			laptop.deviceId,
		)
	).length > 0;

export function keptAccessRun(withStore: WithStore, firstKey: number): KeptAccessRun {
	let current: CoordinatorStore | undefined;
	const run = audienceRun(
		(use) =>
			withStore((db, store) => {
				current = store;
				return use(db);
			}),
		firstKey,
	);
	return (test) => run(async (context) => test(await seed(context, required(current))));
}

/** The rules that both stores share. */
export function registerKeptAccessTests(withStore: WithStore, firstKey = 90_000) {
	const run = keptAccessRun(withStore, firstKey);
	describe("keeping", () => {
		registerKeeping(run);
		registerOtherRemovals(run);
		registerReviewedEntry(run);
		registerSigner(run);
		registerScope(run);
		registerWithoutAccess(run);
	});
	describe("lapses", () => {
		registerLapses(run);
		registerChanges(run);
	});
	it.each(ENDINGS)("%s ends the access and deletes the row", (_what, end) =>
		run(async (context) => {
			await keepLaptop(context);
			await end(context);
			expect(await hasAccess(context)).toBe(false);
			expect(await context.rows()).toBe(0);
		}),
	);
}

export { keepLaptop };
