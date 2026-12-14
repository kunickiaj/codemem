import { expect, it } from "vitest";
import { planCoordinatorDeviceGroupRead } from "./coordinator-device-group-read.js";

// Fixture owner IDs are lookup keys. They do not authenticate callers or verify current ownership.
export const DEVICE_GROUP_FIXTURE_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS coordinator_device_groups (
	 owner_identity_id TEXT NOT NULL,
	 device_group_id TEXT NOT NULL,
	 label TEXT NOT NULL CHECK (length(trim(label)) > 0),
	 PRIMARY KEY (owner_identity_id, device_group_id)
	) STRICT`,
	`CREATE TABLE IF NOT EXISTS coordinator_device_group_members (
	 owner_identity_id TEXT NOT NULL,
	 device_group_id TEXT NOT NULL,
	 device_id TEXT NOT NULL,
	 ownership_binding_id TEXT NOT NULL CHECK (length(ownership_binding_id) > 0),
	 key_fingerprint TEXT NOT NULL CHECK (
	   length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB '*[^0-9a-f]*'
	 ),
	 PRIMARY KEY (owner_identity_id, device_id),
	 UNIQUE (device_id),
	 FOREIGN KEY (owner_identity_id, device_group_id)
	   REFERENCES coordinator_device_groups (owner_identity_id, device_group_id)
	) STRICT`,
];

type Statement = ReturnType<typeof planCoordinatorDeviceGroupRead>["statement"];
interface FixtureDatabase {
	write(sql: string, ...values: Statement["values"]): Promise<void>;
	readBatch(statements: Statement[]): Promise<unknown[]>;
}
type UseFixture = (run: (db: FixtureDatabase) => Promise<void>) => Promise<void>;

const OWNER = "owner-a";
const OTHER = "owner-b";
const FINGERPRINT = "a0".repeat(32);
const PINS = [
	{ deviceId: "device-a", ownershipBindingId: "stored-binding-a", keyFingerprint: FINGERPRINT },
	{ deviceId: "device-z", ownershipBindingId: "stored-binding-z", keyFingerprint: "b1".repeat(32) },
];
export const INSERT_GROUP = `INSERT INTO coordinator_device_groups
 (owner_identity_id, device_group_id, label) VALUES (?, ?, ?)`;
export const INSERT_PLACEMENT = `INSERT INTO coordinator_device_group_members
 (owner_identity_id, device_group_id, device_id, ownership_binding_id, key_fingerprint)
 VALUES (?, ?, ?, ?, ?)`;

async function seedGroups(db: FixtureDatabase): Promise<void> {
	for (const sql of DEVICE_GROUP_FIXTURE_SCHEMA) await db.write(sql);
	await db.write(INSERT_GROUP, OWNER, "home", "Home");
	await db.write(INSERT_GROUP, OWNER, "empty", "Empty");
	await db.write(INSERT_GROUP, OTHER, "home", "Other home");
	await db.write(INSERT_GROUP, OTHER, "private", "Other private");
	for (const pin of PINS.toReversed()) {
		await db.write(
			INSERT_PLACEMENT,
			OWNER,
			"home",
			pin.deviceId,
			pin.ownershipBindingId,
			pin.keyFingerprint,
		);
	}
	await db.write(INSERT_PLACEMENT, OTHER, "home", "other-device", "other-binding", FINGERPRINT);
}

const select = (sql: string): Statement => ({ sql, values: [], read: true });
const GROUP_STATE = [
	select("SELECT * FROM coordinator_device_groups ORDER BY owner_identity_id, device_group_id"),
	select("SELECT * FROM coordinator_device_group_members ORDER BY owner_identity_id, device_id"),
];
const ENROLLMENTS = select("SELECT device_id FROM enrolled_devices WHERE group_id = 'fixture'");

async function assertGroupReads(db: FixtureDatabase): Promise<void> {
	await db.write(
		`INSERT INTO enrolled_devices (group_id, device_id, identity_id, public_key, fingerprint, created_at)
		 VALUES ('fixture', 'new-device', ?, 'fixture-key', ?, '2026-01-01')`,
		OWNER,
		FINGERPRINT,
	);
	const lookups = [
		planCoordinatorDeviceGroupRead({ ownerIdentityId: OWNER, deviceGroupId: "home" }),
		planCoordinatorDeviceGroupRead({ ownerIdentityId: OWNER, deviceGroupId: "empty" }),
		planCoordinatorDeviceGroupRead({ ownerIdentityId: OWNER, deviceGroupId: "private" }),
		planCoordinatorDeviceGroupRead({ ownerIdentityId: OWNER, deviceGroupId: "missing" }),
	];
	const before = await db.readBatch(GROUP_STATE);
	const [enrollments, ...groups] = await db.readBatch([
		ENROLLMENTS,
		...lookups.map(({ statement }) => statement),
	]);
	expect(enrollments).toMatchObject({ results: [{ device_id: "new-device" }] });
	expect(lookups.map((lookup, index) => lookup.decode(groups[index]))).toEqual([
		{ kind: "verified", group: { ownerIdentityId: OWNER, deviceGroupId: "home", pins: PINS } },
		{ kind: "verified", group: { ownerIdentityId: OWNER, deviceGroupId: "empty", pins: [] } },
		{ kind: "missing" },
		{ kind: "missing" },
	]);
	const after = await db.readBatch(GROUP_STATE);
	expect(after.map(resultRows)).toEqual(before.map(resultRows));
}

function resultRows(result: unknown): unknown {
	return (result as { results: unknown }).results;
}

async function assertPlacementConstraints(db: FixtureDatabase): Promise<void> {
	const invalidPlacements = [
		{
			name: "a second placement for the same owner and device, even with different pins",
			values: [OWNER, "empty", "device-a", "replacement-binding", "f0".repeat(32)],
			error: /UNIQUE constraint failed/u,
		},
		{
			name: "a second placement of the same device in another owner's existing group",
			values: [OTHER, "private", "device-a", "replacement-binding", "f0".repeat(32)],
			error: /UNIQUE constraint failed/u,
		},
		{
			name: "placement into a group ID belonging only to another owner",
			values: [OWNER, "private", "unplaced", "binding", FINGERPRINT],
			error: /FOREIGN KEY constraint failed/u,
		},
		{
			name: "placement without an ownership binding",
			values: [OWNER, "empty", "unplaced", null, FINGERPRINT],
			error: /NOT NULL constraint failed/u,
		},
		{
			name: "placement without a valid key fingerprint",
			values: [OWNER, "empty", "unplaced", "binding", "g0".repeat(32)],
			error: /CHECK constraint failed/u,
		},
	];
	const before = (await db.readBatch(GROUP_STATE)).map(resultRows);
	for (const { name, values, error } of invalidPlacements) {
		await expect(
			db.write(INSERT_PLACEMENT, ...values),
			`Expected rejection of ${name}`,
		).rejects.toThrow(error);
		expect((await db.readBatch(GROUP_STATE)).map(resultRows), name).toEqual(before);
	}
}

export function registerCoordinatorDeviceGroupTests(use: UseFixture): void {
	// The local D1 runner isolates storage per file, so keep this disposable schema in one case.
	it("reads exact stored pins in a shared batch and enforces placement constraints without mutation", () =>
		use(async (db) => {
			await seedGroups(db);
			await assertGroupReads(db);
			await assertPlacementConstraints(db);
		}));
}
