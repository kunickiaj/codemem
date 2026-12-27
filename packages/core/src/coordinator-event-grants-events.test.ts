import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";
import type { AuthLinkBackend, AuthLinkStatement } from "./coordinator-auth-link.js";
import { deviceKey } from "./coordinator-auth-link-test-fixtures.js";
import { withCoordinatorAuthSchema } from "./coordinator-auth-schema.js";
import { type Backend, setupStore, sqliteD1 } from "./coordinator-auth-store-test-fixtures.js";
import { completeDeviceClaimBinding } from "./coordinator-device-claim-binding.js";
import { commitDeviceRebind } from "./coordinator-device-rebind-commit.js";
import { COORDINATOR, rebindFixture, TARGET } from "./coordinator-device-rebind-test-fixtures.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import {
	addedByEvent,
	disconnectAccount,
	linkAccount,
	type Query,
	revokeEarlierAccount,
	teamSpace,
} from "./coordinator-event-grants-test-fixture.js";
import { commitOwnerEnrollment } from "./coordinator-owner-enrollment-commit.js";
import { commitWriterFixture } from "./coordinator-owner-enrollment-historical-test-fixture.js";
import { loseAudienceTables } from "./coordinator-space-audience-sqlite-test-fixture.js";
import { createD1AuthLinkBackend, D1CoordinatorStore } from "./d1-coordinator-store.js";
import { LEGACY_SETUP, linkedLegacySetupFixture } from "./linked-legacy-setup-test-fixtures.js";

interface Arranged {
	readonly db: Database.Database;
	readonly group: Parameters<typeof teamSpace>[1];
	readonly deviceId: string;
	/** What runs the event, and what it answers when it is successful. */
	readonly act: () => Promise<unknown>;
	readonly done: unknown;
	readonly close: () => unknown;
}
const queryOf =
	(db: Database.Database): Query =>
	async (sql, ...values) => {
		const statement = db.prepare(sql);
		if (statement.reader) return statement.all(...values);
		statement.run(...values);
		return [];
	};
const required = <T>(value: T | null | undefined): T => {
	if (!value) throw new Error("The fixture is incomplete");
	return value;
};

const EVENTS: Record<string, (kind: Backend) => Promise<Arranged>> = {
	device_rebound: async (kind) => {
		const f = await rebindFixture(kind, ["group-a"]);
		const backend = required(await f.store.readDeviceRebindBackend?.());
		f.db.prepare("UPDATE enrolled_devices SET key_id = ?").run(f.attempt.key_id);
		return {
			db: f.db,
			group: { groupId: "group-a", coordinatorId: COORDINATOR, identityId: TARGET },
			deviceId: f.attempt.device_id,
			act: () => commitDeviceRebind({ ...f.input(), backend }),
			done: expect.objectContaining({ kind: "committed" }),
			close: f.close,
		};
	},
	device_claimed: async (kind) => {
		const f = await linkedLegacySetupFixture("SQLite");
		const { db, store } = f.coordinator;
		const backend =
			kind === "D1"
				? createD1AuthLinkBackend(sqliteD1(db))
				: required(await store.readDeviceRebindBackend());
		const { groupId, coordinatorId, identityId, now } = LEGACY_SETUP;
		const { signer, config } = f.account;
		const input = { signer, currentIdentityId: identityId };
		return {
			db,
			group: { groupId, coordinatorId, identityId },
			deviceId: signer.deviceId,
			act: () => completeDeviceClaimBinding(backend, input, config, Date.parse(now)),
			done: expect.objectContaining({ kind: "completed" }),
			close: f.close,
		};
	},
	owner_enrolled: async (kind) => {
		const f = await commitWriterFixture({ groups: ["group-a"] });
		const readBatch = async <T>(statements: AuthLinkStatement[]) =>
			statements.map(({ sql, values }) => f.db.prepare(sql).all(...values) as T[]);
		const backend: AuthLinkBackend =
			kind === "SQLite" ? { ...f.backend, readBatch } : createD1AuthLinkBackend(sqliteD1(f.db));
		const { coordinator_id: coordinatorId, identity_id: identityId, device_id: deviceId } = f.row;
		return {
			db: f.db,
			group: { groupId: "group-a", coordinatorId, identityId: required(identityId) },
			deviceId,
			act: () => commitOwnerEnrollment({ ...f.input(), backend }),
			done: true,
			close: f.close,
		};
	},
	device_enabled: async (kind) => {
		const { db, store } = setupStore(kind);
		const group = { groupId: "group-a", coordinatorId: "coordinator-a", identityId: "person-a" };
		const { identityId, groupId } = group;
		const { publicKey, fingerprint } = deviceKey;
		const deviceId = "device-a";
		await store.createGroup(groupId);
		await store.enrollDevice(groupId, { deviceId, publicKey, fingerprint, identityId });
		await store.setDeviceEnabled(groupId, deviceId, false);
		db.prepare(
			`INSERT INTO coordinator_device_ownership_bindings
			 (device_id, key_id, identity_id, coordinator_id, binding_id, provenance, source_ref, bound_at)
			 VALUES (?, ?, ?, ?, 'binding-a', 'owner_enrollment', 'fixture', 'then')`,
		).run(deviceId, await ed25519KeyId(publicKey), identityId, group.coordinatorId);
		await linkAccount(queryOf(db), group);
		return {
			db,
			group,
			deviceId,
			act: () => store.setDeviceEnabled(groupId, deviceId, true),
			done: true,
			close: () => store.close(),
		};
	},
};

/** Runs `change` once the event is stored, right before anything looks for access to add. */
function beforeGrant(
	db: Database.Database,
	change: (prepare: Database.Database["prepare"]) => void,
) {
	const prepare = db.prepare.bind(db);
	const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
		if (sql.includes("g.state = 'adopted'") && sql.includes("e.enabled = 1")) {
			spy.mockRestore();
			change(prepare);
		}
		return prepare(sql);
	});
}

const HISTORY = "coordinator_auth_account_connection_history";
const endLinks = (prepare: Database.Database["prepare"]) => {
	prepare("DELETE FROM coordinator_auth_account_links").run();
};
/** Stores that each person had a link before the one they have now. `subject` is its account. */
const addEarlierLinks = (subject: string) => (prepare: Database.Database["prepare"]) => {
	// The triggers take only a link that is stored now. They are put back, as events check them.
	const triggers = prepare(
		"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
	).all(HISTORY) as { name: string; sql: string }[];
	for (const { name } of triggers) prepare(`DROP TRIGGER ${name}`).run();
	const same = CONNECTION_BIRTH_COLUMNS.filter((name) => !["link_id", "subject"].includes(name));
	prepare(
		`INSERT INTO ${HISTORY} (${same.join(", ")}, link_id, subject, original_rowid, ended_at_ms,
		  end_attempt_id, successor_link_id, signin_floor)
		 SELECT ${same.join(", ")}, link_id || '-earlier', ${subject}, rowid + 100, created_at_ms,
		  link_id || '-end', link_id, signin_floor FROM coordinator_auth_account_links`,
	).run();
	for (const { sql } of triggers) prepare(sql).run();
};

// `device_rejoined` has its tests in coordinator-device-rejoin-finalize-test-harness.ts.
describe.each(["SQLite", "D1"] as const)("%s", (kind) => {
	it.each(Object.keys(EVENTS))("%s adds the device to the Space of its Team", async (event) => {
		const f = await required(EVENTS[event])(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			expect(await f.act()).toEqual(f.done);
			expect(await addedByEvent(query, scopeId)).toEqual([
				{ deviceId: f.deviceId, status: "active", event },
			]);
		} finally {
			await f.close();
		}
	});

	it("adds nothing when an admin turns on a device that is on already", async () => {
		const f = await required(EVENTS.device_enabled)(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			f.db.prepare("UPDATE enrolled_devices SET enabled = 1").run();
			expect(await f.act()).toEqual(f.done);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("adds nothing when a device can't be turned on because it kept access", async () => {
		const f = await required(EVENTS.device_enabled)(kind);
		try {
			const query = queryOf(f.db);
			const { groupId, coordinatorId } = f.group;
			await query(
				`INSERT INTO coordinator_scopes (scope_id, label, kind, group_id, coordinator_id,
				 membership_epoch, created_at, updated_at)
				 VALUES ('kept', 'Space', 'team', ?, ?, 4, 'then', 'then')`,
				...[groupId, coordinatorId],
			);
			await query(
				`INSERT INTO coordinator_scope_memberships (scope_id, device_id, role, status,
				 membership_epoch, coordinator_id, group_id, updated_at)
				 VALUES ('kept', ?, 'member', 'active', 4, ?, ?, 'then')`,
				...[f.deviceId, coordinatorId, groupId],
			);
			await teamSpace(query, f.group);
			await expect(f.act()).rejects.toThrow("scope_membership_managed");
			expect(
				await query("SELECT scope_id, membership_epoch FROM coordinator_scope_memberships"),
			).toEqual([{ scope_id: "kept", membership_epoch: 4 }]);
		} finally {
			await f.close();
		}
	});

	it("doesn't look for access when a blocked device can't be turned on", async () => {
		const f = await required(EVENTS.device_enabled)(kind);
		try {
			const query = queryOf(f.db);
			await teamSpace(query, f.group);
			await query(
				`INSERT INTO coordinator_device_revocations
				 (subject_kind, subject_value, revocation_id, evidence_group_id, evidence_device_id,
				 evidence_public_key, evidence_fingerprint, created_at)
				 VALUES ('device_id', ?, 'block-a', ?, ?, ?, ?, 'then')`,
				...[f.deviceId, f.group.groupId, f.deviceId],
				...[deviceKey.publicKey, deviceKey.fingerprint],
			);
			const prepare = vi.spyOn(f.db, "prepare");
			expect(await f.act()).toBe(false);
			const statements = prepare.mock.calls.map(([sql]) => sql);
			prepare.mockRestore();
			expect(statements.some((sql) => sql.includes("UPDATE enrolled_devices"))).toBe(true);
			expect(statements.filter((sql) => sql.includes("g.state = 'adopted'"))).toEqual([]);
			expect(await query("SELECT enabled FROM enrolled_devices")).toEqual([{ enabled: 0 }]);
			expect(await query("SELECT * FROM coordinator_scope_memberships")).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it.each(["open", "frozen"] as const)("adds nothing in a group that is %s", async (state) => {
		const f = await required(EVENTS.device_rebound)(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group, state);
			expect(await f.act()).toEqual(f.done);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("adds the device in the other groups when one of them fails", async () => {
		const f = await rebindFixture(kind, ["group-a", "group-b"]);
		try {
			const query = queryOf(f.db);
			const backend = required(await f.store.readDeviceRebindBackend?.());
			const readBatch = async <T>(statements: AuthLinkStatement[]) => {
				const last = JSON.stringify(statements.at(-1));
				if (last.includes("audience") && last.includes("group-a")) throw new Error("unavailable");
				return required(backend.readBatch)<T>(statements);
			};
			f.db.prepare("UPDATE enrolled_devices SET key_id = ?").run(f.attempt.key_id);
			const spaces: string[] = [];
			for (const groupId of ["group-a", "group-b"])
				spaces.push(
					await teamSpace(query, { groupId, coordinatorId: COORDINATOR, identityId: TARGET }),
				);

			const result = await commitDeviceRebind({ ...f.input(), backend: { ...backend, readBatch } });

			expect(result.kind).toBe("committed");
			const added = { deviceId: f.attempt.device_id, status: "active", event: "device_rebound" };
			expect(await addedByEvent(query, required(spaces[0]))).toEqual([]);
			expect(await addedByEvent(query, required(spaces[1]))).toEqual([added]);
		} finally {
			await f.close();
		}
	});

	it.each(Object.keys(EVENTS))("%s is successful without the audience tables", async (event) => {
		const f = await required(EVENTS[event])(kind);
		try {
			const query = queryOf(f.db);
			await teamSpace(query, f.group);
			const restore = await loseAudienceTables({ query });
			expect(await f.act()).toEqual(f.done);
			await restore();
			expect(await query("SELECT * FROM coordinator_scope_memberships")).toEqual([]);
		} finally {
			await f.close();
		}
	});
});

describe.each(["SQLite", "D1"] as const)("a disconnected account on %s", (kind) => {
	it.each(Object.keys(EVENTS))(
		"%s adds nothing when the account is disconnected right after it",
		async (event) => {
			const f = await required(EVENTS[event])(kind);
			try {
				const query = queryOf(f.db);
				const scopeId = await teamSpace(query, f.group);
				beforeGrant(f.db, endLinks);
				expect(await f.act()).toEqual(f.done);
				expect(await query("SELECT * FROM coordinator_auth_account_links")).toEqual([]);
				expect(await addedByEvent(query, scopeId)).toEqual([]);
			} finally {
				await f.close();
			}
		},
	);

	it("adds nothing when an admin turns on a device whose account was disconnected", async () => {
		const f = await required(EVENTS.device_enabled)(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			await disconnectAccount(query, f.group);
			expect(await f.act()).toEqual(f.done);
			expect(await query("SELECT enabled FROM enrolled_devices")).toEqual([{ enabled: 1 }]);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it("neither completes a claim nor adds anything after the account was disconnected", async () => {
		const f = await required(EVENTS.device_claimed)(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			await disconnectAccount(query, f.group);
			expect(await f.act()).toEqual({ kind: "requires_review" });
			expect(
				await query(
					"SELECT * FROM coordinator_device_ownership_bindings WHERE device_id = ?",
					f.deviceId,
				),
			).toEqual([]);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
		} finally {
			await f.close();
		}
	});
});

describe.each(["SQLite", "D1"] as const)("an earlier account on %s", (kind) => {
	it.each(Object.keys(EVENTS))("%s adds nothing when it was another one", async (event) => {
		const f = await required(EVENTS[event])(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			beforeGrant(f.db, addEarlierLinks("subject || '-other'"));
			expect(await f.act()).toEqual(f.done);
			expect(await query(`SELECT * FROM ${HISTORY}`)).not.toEqual([]);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
		} finally {
			await f.close();
		}
	});

	it.each(Object.keys(EVENTS))("%s adds the device when it was the same one", async (event) => {
		const f = await required(EVENTS[event])(kind);
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			beforeGrant(f.db, addEarlierLinks("subject"));
			expect(await f.act()).toEqual(f.done);
			expect(await query(`SELECT * FROM ${HISTORY}`)).not.toEqual([]);
			expect(await addedByEvent(query, scopeId)).toMatchObject([{ deviceId: f.deviceId, event }]);
		} finally {
			await f.close();
		}
	});
});

it("adds nothing on D1 when somebody else turns the device on right before the write", async () => {
	const f = await required(EVENTS.device_enabled)("SQLite");
	try {
		const query = queryOf(f.db);
		const scopeId = await teamSpace(query, f.group);
		const enable = "UPDATE enrolled_devices SET enabled = 1";
		let raced = 0;
		const store = new D1CoordinatorStore(
			sqliteD1(f.db, {
				beforeBatch: (statements) => {
					if (!statements.some((statement) => statement.query.startsWith(enable))) return;
					raced += 1;
					f.db.prepare(enable).run();
				},
			}),
		);
		expect(await store.setDeviceEnabled(f.group.groupId, f.deviceId, true)).toBe(true);
		expect(raced).toBe(1);
		expect(await addedByEvent(query, scopeId)).toEqual([]);
	} finally {
		await f.close();
	}
});

describe("a coordinator whose account history can't be read as stored", () => {
	it.each([
		["a temporary table hides", `CREATE TEMP TABLE ${HISTORY} AS SELECT * FROM ${HISTORY} WHERE 0`],
		["there is no", `DROP TABLE ${HISTORY}`],
	])("turns the device on and adds nothing when %s the history", async (_name, sql) => {
		const f = await required(EVENTS.device_enabled)("SQLite");
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			await revokeEarlierAccount(query, f.group);
			f.db.exec(sql);
			expect(await f.act()).toEqual(f.done);
			expect(await query("SELECT enabled FROM enrolled_devices")).toEqual([{ enabled: 1 }]);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
			expect(await query("SELECT * FROM coordinator_access_commits WHERE kind = 'event'")).toEqual(
				[],
			);
		} finally {
			await f.close();
		}
	});
});

describe("a SQLite connection with a temporary trigger on the audience tables", () => {
	it.each([
		["skips the event's row", "SELECT RAISE(IGNORE)"],
		[
			"takes the Team out of the Space",
			"DELETE FROM coordinator_space_audience_entries WHERE kind = 'team'",
		],
	])("adds nothing when it %s", async (_name, sql) => {
		const f = await required(EVENTS.device_enabled)("SQLite");
		try {
			const query = queryOf(f.db);
			const scopeId = await teamSpace(query, f.group);
			f.db.exec(`CREATE TEMP TRIGGER fixture BEFORE INSERT ON main.coordinator_access_commits
			 BEGIN ${sql}; END`);
			const written = () =>
				[
					"coordinator_access_commits",
					"coordinator_space_audience_entries",
					"coordinator_scope_membership_effect_receipts",
					"coordinator_scope_membership_audit_log",
				].map((table) => f.db.prepare(`SELECT * FROM ${table}`).all());
			const before = written();
			expect(await f.act()).toEqual(f.done);
			expect(await addedByEvent(query, scopeId)).toEqual([]);
			expect(written()).toEqual(before);
		} finally {
			await f.close();
		}
	});

	it("is looked for through every backend that an event can use", async () => {
		const { store } = setupStore("SQLite");
		try {
			const raw = required(await store.readDeviceRebindBackend?.());
			const others = [
				await store.readDeviceRejoinBackend?.(),
				withCoordinatorAuthSchema(raw),
				withCoordinatorAuthSchema(raw, { connections: true }),
			];
			for (const backend of [raw, ...others]) expect(backend?.checkTemp).toBe(true);
		} finally {
			store.close();
		}
	});
});
