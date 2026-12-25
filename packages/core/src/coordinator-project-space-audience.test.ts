/* A reviewed Project record change is written only while the affected Spaces have the members, and
 * the Project the last change, that the admin's preview read. Both coordinator stores decide it in
 * the statement that writes. */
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
import { ed25519KeyIdForRevocation } from "./coordinator-ed25519-key-id-compat.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import {
	CoordinatorProjectSpaceError,
	type CoordinatorSetProjectSpaceInput,
	PROJECT_SPACE_RECORDS_FEATURE,
	type ProjectSpaceSql,
	setProjectSpace,
} from "./coordinator-project-space-store.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

const GROUP = "group-a";
const CHANGED = "project_space_audience_changed";

let dir: string;
let closers: Array<() => void | Promise<void>>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-audience-"));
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

async function enroll(store: CoordinatorStore, deviceId: string, publicKey = `${deviceId}-key`) {
	await store.enrollDevice(GROUP, { deviceId, fingerprint: `${deviceId}-fp`, publicKey });
	await store.upsertPresence({
		groupId: GROUP,
		deviceId,
		addresses: [],
		ttlS: 300,
		capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
	});
}

const grant = (store: CoordinatorStore, scopeId: string, deviceId: string) =>
	store.grantScopeMembership({
		scopeId,
		deviceId,
		effectId: `grant:${scopeId}:${deviceId}`,
		membershipEpoch: 1,
	});

const revoke = (store: CoordinatorStore, scopeId: string, deviceId: string) =>
	store.revokeScopeMembership({ scopeId, deviceId, effectId: `revoke:${scopeId}:${deviceId}` });

/** Space old holds author, Space next holds author and alpha, and Space side holds sage. */
async function seed(store: CoordinatorStore, alphaKey?: string): Promise<void> {
	await store.createGroup(GROUP);
	for (const scopeId of ["old", "next", "side"])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 1 });
	for (const deviceId of ["author", "charlie", "sage"]) await enroll(store, deviceId);
	await enroll(store, "alpha", alphaKey);
	await grant(store, "old", "author");
	await grant(store, "next", "author");
	await grant(store, "next", "alpha");
	await grant(store, "side", "sage");
}

const member = (
	scopeId: string,
	deviceId: string,
	extra: Partial<ReviewedSpaceMember> = {},
): ReviewedSpaceMember => ({
	scope_id: scopeId,
	device_id: deviceId,
	public_key: `${deviceId}-key`,
	identity_id: null,
	receives: true,
	...extra,
});

const NEXT = [member("next", "author"), member("next", "alpha")];

let effects = 0;
const change = (
	scopeId: string | null,
	reviewedAudience: ReviewedSpaceMember[] | undefined,
	extra: Partial<CoordinatorSetProjectSpaceInput> = {},
): CoordinatorSetProjectSpaceInput => {
	effects += 1;
	return {
		groupId: GROUP,
		projectName: "garden",
		scopeId,
		approvedRemotes: [],
		effectId: `effect-${effects}`,
		expectedRevision: null,
		reviewedAudience,
		// The last change of a Project that has its record is the one that wrote it.
		...(reviewedAudience && { reviewedLastChange: extra.expectedRevision ?? null }),
		...extra,
	};
};

async function refusal(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof CoordinatorProjectSpaceError) return error.code;
		throw error;
	}
	return "recorded";
}

describe.each(stores)("%s reviewed Project record change", (_name, open) => {
	it("refuses a new Space whose member was replaced by another, at the same record revision", async () => {
		const { store } = open();
		await seed(store);
		await revoke(store, "next", "alpha");
		await grant(store, "next", "charlie");

		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe(CHANGED);

		expect(await store.listProjectSpaces(GROUP)).toEqual([]);
		expect(await store.listProjectSpaceChanges({ groupId: GROUP, scopeIds: ["next"] })).toEqual([]);
	});

	it("writes while every affected Space has the members the preview read", async () => {
		const { store } = open();
		await seed(store);

		const first = await store.setProjectSpace(change("next", NEXT));
		expect(first).toMatchObject({ revision: 1, to_scope_id: "next" });

		// The old and source Spaces count too, and so does a member of both.
		const audience = [...NEXT, member("old", "author"), member("side", "sage")];
		expect(
			await store.setProjectSpace(
				change("old", audience, { expectedRevision: 1, sourceScopeIds: ["side"] }),
			),
		).toMatchObject({ revision: 2, from_scope_id: "next", to_scope_id: "old" });
	});

	it.each([
		["the new Space gained a member", "next", "charlie"],
		["the old Space gained a member", "old", "charlie"],
		["a source Space gained a member", "side", "charlie"],
	])("refuses when %s", async (_label, scopeId, deviceId) => {
		const { store } = open();
		await seed(store);
		await store.setProjectSpace(change("old", undefined));
		await grant(store, scopeId, deviceId);

		const audience = [...NEXT, member("old", "author"), member("side", "sage")];
		expect(
			await refusal(
				store.setProjectSpace(
					change("next", audience, { expectedRevision: 1, sourceScopeIds: ["side"] }),
				),
			),
		).toBe(CHANGED);
		expect(await store.listProjectSpaces(GROUP)).toMatchObject([{ scope_id: "old", revision: 1 }]);
	});

	it("refuses when a member was removed from the old Space but stays in the new one", async () => {
		const { store } = open();
		await seed(store);
		await grant(store, "old", "alpha");
		await store.setProjectSpace(change("old", undefined));
		await revoke(store, "old", "alpha");

		const audience = [...NEXT, member("old", "author"), member("old", "alpha")];
		expect(
			await refusal(store.setProjectSpace(change("next", audience, { expectedRevision: 1 }))),
		).toBe(CHANGED);
	});

	it("ignores a member that joined a Space the change does not touch", async () => {
		const { store } = open();
		await seed(store);
		await grant(store, "side", "charlie");

		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe("recorded");
	});

	it("reports a record changed since the preview as a revision conflict first", async () => {
		const { store } = open();
		await seed(store);
		await store.setProjectSpace(change("old", undefined));
		await grant(store, "next", "charlie");

		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe(
			"project_space_revision_conflict",
		);
	});
});

describe.each(stores)("%s member of a reviewed Project record change", (_name, open) => {
	it("refuses when the device enrolled again with another key", async () => {
		const { store, db } = open();
		await seed(store);
		db.prepare("UPDATE enrolled_devices SET public_key = 'other' WHERE device_id = 'alpha'").run();

		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe(CHANGED);
	});

	it("refuses when the device now belongs to another person", async () => {
		const { store, db } = open();
		await seed(store);
		const own = db.prepare("UPDATE enrolled_devices SET identity_id = ? WHERE device_id = 'alpha'");
		own.run("bob");
		const reviewed = [member("next", "author"), member("next", "alpha", { identity_id: "bob" })];
		expect(await refusal(store.setProjectSpace(change("next", reviewed)))).toBe("recorded");

		own.run("carol");
		expect(
			await refusal(store.setProjectSpace(change("next", reviewed, { expectedRevision: 1 }))),
		).toBe(CHANGED);
	});

	it("reads the person from the device's ownership binding for its current key", async () => {
		const { store, db } = open();
		await seed(store, CANONICAL_PUBLIC_KEY);
		const keyId = await ed25519KeyIdForRevocation(CANONICAL_PUBLIC_KEY);
		db.prepare(`INSERT INTO coordinator_device_ownership_bindings(device_id, key_id, identity_id,
			coordinator_id, binding_id, provenance, source_ref, bound_at)
			VALUES ('alpha', ?, 'bob', 'coordinator-1', 'binding-1', 'owner_enrollment', 'r', 'now')`).run(
			keyId,
		);
		const alpha = (identityId: string | null) =>
			member("next", "alpha", { public_key: CANONICAL_PUBLIC_KEY, identity_id: identityId });
		const listed = await store.listEnrolledDevices(GROUP);
		expect(listed.find((item) => item.device_id === "alpha")?.ownership_identity_id).toBe("bob");

		expect(
			await refusal(store.setProjectSpace(change("next", [member("next", "author"), alpha(null)]))),
		).toBe(CHANGED);
		expect(
			await refusal(
				store.setProjectSpace(change("next", [member("next", "author"), alpha("bob")])),
			),
		).toBe("recorded");
	});

	it("refuses when a disabled member was enabled again", async () => {
		const { store } = open();
		await seed(store);
		const reviewed = [member("next", "author"), member("next", "alpha", { receives: false })];
		expect(await refusal(store.setProjectSpace(change("next", reviewed)))).toBe(CHANGED);

		await store.setDeviceEnabled(GROUP, "alpha", false);
		expect(await refusal(store.setProjectSpace(change("next", reviewed)))).toBe("recorded");
	});

	it("refuses when a member was revoked by its device ID or by its key", async () => {
		const { store, db } = open();
		await seed(store, CANONICAL_PUBLIC_KEY);
		const keyId = await ed25519KeyIdForRevocation(CANONICAL_PUBLIC_KEY);
		const reviewed = [
			member("next", "author"),
			member("next", "alpha", { public_key: CANONICAL_PUBLIC_KEY }),
		];
		for (const [kind, value] of [
			["device_id", "alpha"],
			["ed25519_key", keyId],
		]) {
			db.prepare("DELETE FROM coordinator_device_revocations").run();
			db.prepare(`INSERT INTO coordinator_device_revocations(subject_kind, subject_value,
				revocation_id, evidence_group_id, evidence_device_id, evidence_public_key,
				evidence_fingerprint, created_at) VALUES (?, ?, 'r', ?, 'alpha', 'k', 'f', 'now')`).run(
				kind,
				value,
				GROUP,
			);
			expect(await refusal(store.setProjectSpace(change("next", reviewed)))).toBe(CHANGED);
		}
		db.prepare("DELETE FROM coordinator_device_revocations").run();
		expect(await refusal(store.setProjectSpace(change("next", reviewed)))).toBe("recorded");
	});

	it("refuses a member that has no enrollment, which no preview can verify", async () => {
		const { store, db } = open();
		await seed(store);
		await store.removeDevice(GROUP, "alpha");
		// A removal by an older coordinator left the membership and the last presence behind.
		db.prepare("UPDATE coordinator_scope_memberships SET status = 'active'").run();
		await store.upsertPresence({
			groupId: GROUP,
			deviceId: "alpha",
			addresses: [],
			ttlS: 300,
			capabilities: { sync_features: [PROJECT_SPACE_RECORDS_FEATURE] },
		});

		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe(CHANGED);
		expect(await refusal(store.setProjectSpace(change("next", [member("next", "author")])))).toBe(
			CHANGED,
		);
	});

	it.each([
		["a member listed twice", [...NEXT, member("next", "alpha")]],
		[
			"a member without a key",
			[member("next", "author"), member("next", "alpha", { public_key: "" })],
		],
		["a value that is not a member", [null as unknown as ReviewedSpaceMember]],
	])("rejects %s as invalid input", async (_label, audience) => {
		const { store } = open();
		await seed(store);

		expect(await refusal(store.setProjectSpace(change("next", audience)))).toBe(
			"invalid_project_space_input",
		);
	});
});

/** Another admin files a Project into Space old, then deletes the record. */
async function setAndDelete(store: CoordinatorStore, projectName: string): Promise<void> {
	await store.setProjectSpace(change("old", undefined, { projectName }));
	await store.setProjectSpace(
		change(null, undefined, { projectName, expectedRevision: undefined }),
	);
}

describe.each(stores)("%s review of a Project without a record", (_name, open) => {
	it("refuses once the record was written and deleted, until it is reviewed again", async () => {
		const { store } = open();
		await seed(store);
		expect(await store.lastProjectSpaceChange(GROUP, "garden")).toBeNull();
		const stale = change("next", NEXT);
		await setAndDelete(store, "garden");

		expect(await refusal(store.setProjectSpace(stale))).toBe("project_space_revision_conflict");
		expect(await store.listProjectSpaces(GROUP)).toEqual([]);

		expect(await store.lastProjectSpaceChange(GROUP, "garden")).toBe(2);
		expect(
			await store.setProjectSpace(change("next", NEXT, { reviewedLastChange: 2 })),
		).toMatchObject({ revision: 3, to_scope_id: "next" });
	});

	it("ignores another Project's changes in the same group", async () => {
		const { store } = open();
		await seed(store);
		await setAndDelete(store, "orchard");

		expect(await store.lastProjectSpaceChange(GROUP, "garden")).toBeNull();
		expect(await refusal(store.setProjectSpace(change("next", NEXT)))).toBe("recorded");
	});

	it("rejects reviewed members without the Project's last change", async () => {
		const { store } = open();
		await seed(store);

		expect(
			await refusal(store.setProjectSpace(change("next", NEXT, { reviewedLastChange: undefined }))),
		).toBe("invalid_project_space_input");
	});
});

describe("another admin's change between the coordinator's checks and its write", () => {
	it.each([
		[
			"alpha replaced by charlie",
			CHANGED,
			async (store: CoordinatorStore) => {
				await revoke(store, "next", "alpha");
				await grant(store, "next", "charlie");
			},
		],
		[
			"the record written and deleted",
			"project_space_revision_conflict",
			(store: CoordinatorStore) => setAndDelete(store, "garden"),
		],
	])("is refused by the statement that writes the record: %s", async (_label, code, interfere) => {
		const store = new BetterSqliteCoordinatorStore(join(dir, "race.sqlite"));
		closers.push(() => store.close());
		await seed(store);
		const sql: ProjectSpaceSql = {
			transaction: async (statements) => {
				await interfere(store);
				store.db
					.transaction(() => {
						for (const statement of statements)
							store.db.prepare(statement.sql).run(...statement.values);
					})
					.immediate();
			},
			get: async <T>(statement: { sql: string; values: unknown[] }) =>
				(store.db.prepare(statement.sql).get(...statement.values) as T | undefined) ?? null,
			all: async <T>(statement: { sql: string; values: unknown[] }) =>
				store.db.prepare(statement.sql).all(...statement.values) as T[],
		};

		expect(await refusal(setProjectSpace(sql, change("next", NEXT)))).toBe(code);
		expect(await store.listProjectSpaces(GROUP)).toEqual([]);
	});

	it("keeps each statement within D1's 100 bound values", async () => {
		const store = new BetterSqliteCoordinatorStore(join(dir, "limits.sqlite"));
		closers.push(() => store.close());
		await seed(store);
		const bound: number[] = [];
		const count = (statement: { values: unknown[] }) => bound.push(statement.values.length);
		const sql: ProjectSpaceSql = {
			transaction: async (statements) => {
				for (const statement of statements) count(statement);
			},
			get: async <T>(statement: { sql: string; values: unknown[] }) => {
				count(statement);
				return (store.db.prepare(statement.sql).get(...statement.values) as T | undefined) ?? null;
			},
			all: async () => [],
		};
		// Nothing is written, so every refusal check runs as well.
		await setProjectSpace(sql, change("next", [])).catch(() => {});

		expect(bound.length).toBeGreaterThan(4);
		expect(Math.max(...bound)).toBeLessThanOrEqual(100);
	});
});
