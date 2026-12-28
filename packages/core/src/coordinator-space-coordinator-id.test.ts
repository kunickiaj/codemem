import { expect, it, vi } from "vitest";
import { type CreateCoordinatorAppOptions, createCoordinatorApp } from "./coordinator-api.js";
import { type Fixture, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";

const [GROUP, SPACE, OWN] = ["group a/1", "space-1", "own-coordinator"];
const PATH = `/v1/admin/groups/${encodeURIComponent(GROUP)}/scopes/${SPACE}/coordinator-id`;
const SECRET = "fixture-admin";
const ROWS = [
	"SELECT * FROM coordinator_scopes ORDER BY scope_id",
	"SELECT * FROM coordinator_scope_memberships ORDER BY scope_id, device_id",
	"SELECT * FROM coordinator_scope_membership_audit_log ORDER BY rowid",
];
const configured = { spaceCoordinatorId: OWN };

/** A Space without an ID, with two current members, a revoked one and one of an older epoch. */
async function setup({ store, db }: Fixture) {
	vi.spyOn(store, "close").mockResolvedValue();
	const rows = () => ROWS.map((sql) => db.prepare(sql).all() as Record<string, unknown>[]);
	const request = async (
		path: string,
		body: object,
		options: Partial<CreateCoordinatorAppOptions> = configured,
		secret = SECRET,
	) => {
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { adminSecret: () => SECRET, now: () => new Date().toISOString() },
			requestVerifier: () => false,
			...options,
		});
		const headers = { "X-Codemem-Coordinator-Admin": secret };
		const response = await app.request(path, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	};
	const grant = (scopeId: string, name: string) =>
		store.grantScopeMembership({ scopeId, deviceId: name, effectId: `${scopeId}-${name}` });
	await store.createGroup(GROUP);
	for (const name of ["a", "b", "old", "gone", "late"])
		await store.enrollDevice(GROUP, { ...deviceKey(name), deviceId: name });
	for (const scopeId of [SPACE, "space-2"])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP, membershipEpoch: 2 });
	for (const name of ["a", "b", "old", "gone"]) await grant(SPACE, name);
	await grant("space-2", "a");
	await store.revokeScopeMembership({ scopeId: SPACE, deviceId: "gone", effectId: "revoke" });
	db.exec("UPDATE coordinator_scope_memberships SET membership_epoch = 1 WHERE device_id = 'old'");
	const change = async (undo: boolean, options?: Partial<CreateCoordinatorAppOptions>) => {
		const preview = await request(`${PATH}/preview`, { undo }, options);
		if (preview.status !== 200) return preview;
		return request(PATH, { undo, digest: preview.body.digest }, options);
	};
	/** The devices each Space admits, as the coordinator answers them. */
	const admitted = async () => {
		const answers = [];
		for (const scopeId of [SPACE, "space-2"]) {
			const answer = await store.getScopeAuthorization({ groupId: GROUP, scopeId });
			if (answer.kind !== "authorized") throw new Error(answer.error);
			answers.push(answer.members.map(({ membership }) => membership.device_id));
		}
		return answers;
	};
	return { store, db, rows, request, change, grant, admitted };
}
type Context = Awaited<ReturnType<typeof setup>>;

const stores = ["SQLite", "D1"] as const;
const run = async (kind: (typeof stores)[number], test: (context: Context) => Promise<void>) => {
	const fixture = setupStore(kind);
	try {
		await test(await setup(fixture));
	} finally {
		fixture.db.close();
	}
};
const onBoth = (name: string, test: (context: Context) => Promise<void>) =>
	it.each(stores)(`${name} (%s)`, (kind) => run(kind, test));

/** The rows of the Space with another ID, and every other row as it is. */
const withId = (rows: ReturnType<Context["rows"]>, id: string | null) =>
	rows.map((table, index) =>
		table.map((row) =>
			index < 2 && row.scope_id === SPACE ? { ...row, coordinator_id: id } : row,
		),
	);

onBoth("fills in only the ID, and the undo gives back the same rows", async (context) => {
	const { rows, request, change, admitted } = context;
	const [before, devices] = [rows(), await admitted()];
	expect(devices).toEqual([["a", "b"], ["a"]]);

	const preview = await request(`${PATH}/preview`, { undo: false });
	expect(preview).toMatchObject({
		status: 200,
		body: {
			before: { scope: { scope_id: SPACE, coordinator_id: null } },
			after: { scope: { scope_id: SPACE, coordinator_id: OWN } },
			current_devices: ["a", "b"],
		},
	});
	expect(rows()).toEqual(before);

	const applied = await request(PATH, { undo: false, digest: preview.body.digest });
	expect(applied).toEqual(preview);
	expect(rows()).toEqual(withId(before, OWN));
	expect(await admitted()).toEqual(devices);

	expect(await change(true)).toMatchObject({ status: 200, body: { current_devices: ["a", "b"] } });
	expect(rows()).toEqual(before);
});

onBoth("undoes the ID of a member who joined later", async ({ change, grant, rows, admitted }) => {
	await change(false);
	await grant(SPACE, "late");
	expect(await change(true)).toMatchObject({ status: 200 });
	expect(rows()[1]?.map((row) => row.coordinator_id)).toEqual([null, null, null, null, null, null]);
	expect(await admitted()).toEqual([["a", "b", "late"], ["a"]]);
});

const member = (device: string, id: string) =>
	`UPDATE coordinator_scope_memberships SET coordinator_id = '${id}'
	 WHERE scope_id = '${SPACE}' AND device_id = '${device}'`;
const space = (id: string, scope = SPACE) =>
	`UPDATE coordinator_scopes SET coordinator_id = '${id}' WHERE scope_id = '${scope}'`;
const refused = (error: string, ids: string[] = [], status = 409) => ({
	status,
	body: { error, ids },
});
const UNREADABLE = { status: 503, body: { error: "scope_membership_authority_unavailable" } };

/** Each stop, for the fill of an empty Space and for the undo of a filled one. */
const STOPS: {
	when: string;
	set: string | ((context: Context) => Promise<unknown>);
	options?: Partial<CreateCoordinatorAppOptions>;
	fill: object | null;
	undo: object | null;
}[] = [
	{ when: "nothing stands in the way", set: "", fill: null, undo: null },
	...[{}, { spaceCoordinatorId: " " }].map((options) => ({
		when: `the configuration is ${JSON.stringify(options)}`,
		set: "",
		options,
		fill: refused("coordinator_id_not_configured"),
		undo: refused("coordinator_id_not_configured"),
	})),
	{
		when: "the coordinator now has another ID",
		set: "",
		options: { spaceCoordinatorId: "renamed" },
		fill: null,
		undo: refused("scope_coordinator_id_differs"),
	},
	{
		when: "the group is archived",
		set: "UPDATE groups SET archived_at = 'then'",
		fill: refused("group_archived"),
		undo: refused("group_archived"),
	},
	{
		when: "the Space is in another group",
		set: `UPDATE coordinator_scopes SET group_id = 'other' WHERE scope_id = '${SPACE}'`,
		fill: refused("scope_not_found", [], 404),
		undo: refused("scope_not_found", [], 404),
	},
	...(["frozen", "adopted"] as const).map((state) => {
		const error = state === "frozen" ? "group_access_frozen" : "scope_membership_managed";
		return {
			when: `the group is ${state}`,
			set: ({ db }: Context) =>
				closeGroup(async (sql, ...values) => db.prepare(sql).run(...values), GROUP, state),
			fill: refused(error),
			undo: refused(error),
		};
	}),
	{
		when: "the Space is managed",
		set: `INSERT INTO coordinator_managed_scopes VALUES ('${SPACE}', '${OWN}', '${GROUP}', 1)`,
		fill: UNREADABLE,
		undo: refused("scope_membership_managed"),
	},
	{
		when: "the group's access state can't be read",
		set: "DROP TABLE coordinator_group_access",
		fill: UNREADABLE,
		undo: UNREADABLE,
	},
	{
		when: "the Space names this coordinator",
		set: space(OWN),
		fill: refused("scope_has_coordinator_id"),
		undo: null,
	},
	{
		when: "the Space names another coordinator",
		set: space("other"),
		fill: refused("scope_has_coordinator_id"),
		undo: refused("scope_coordinator_id_differs"),
	},
	{
		when: "another Space of the group names this coordinator",
		set: space(OWN, "space-2"),
		fill: null,
		undo: null,
	},
	{
		when: "another Space of the group names a different coordinator",
		set: space("other", "space-2"),
		fill: refused("group_coordinator_id_differs", ["space-2"]),
		undo: null,
	},
	{
		when: "a member names this coordinator",
		set: member("a", OWN),
		fill: refused("current_devices_would_change", ["a"]),
		undo: null,
	},
	{
		when: "a member names a different coordinator",
		set: member("a", "other"),
		fill: refused("current_devices_would_change", ["a"]),
		undo: refused("current_devices_would_change", ["a"]),
	},
	{
		when: "a revoked member names this coordinator",
		set: member("gone", OWN),
		fill: refused("member_has_coordinator_id", ["gone"]),
		undo: null,
	},
	{
		when: "a revoked member names a different coordinator",
		set: member("gone", "other"),
		fill: refused("member_has_coordinator_id", ["gone"]),
		undo: refused("member_has_coordinator_id", ["gone"]),
	},
];
const cells = STOPS.flatMap((stop) =>
	stores.flatMap((kind) =>
		(["fill", "undo"] as const).map((action) => ({ ...stop, kind, action })),
	),
);

it.each(cells)("$action when $when ($kind)", ({ kind, action, set, options, ...expected }) =>
	run(kind, async (context) => {
		const { db, change, rows, admitted } = context;
		if (action === "undo") await change(false);
		if (typeof set === "string") db.exec(set);
		else await set(context);
		const before = rows();
		const devices = expected[action] === null ? await admitted() : null;
		const result = await change(action === "undo", options);
		if (expected[action] !== null) {
			expect(result).toEqual(expected[action]);
			expect(rows()).toEqual(before);
			return;
		}
		expect(result.status).toBe(200);
		const id = action === "undo" ? null : (options?.spaceCoordinatorId ?? OWN);
		expect(rows()).toEqual(withId(before, id));
		expect(await admitted()).toEqual(devices);
	}),
);

/** What another request can change between the preview and the write. */
const CHANGES: Record<string, string> = {
	"a member's role":
		"UPDATE coordinator_scope_memberships SET role = 'admin' WHERE device_id = 'a'",
	"a member's epoch":
		"UPDATE coordinator_scope_memberships SET membership_epoch = 9 WHERE device_id = 'a'",
	"a member's status":
		"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = 'b'",
	"a member's ID": member("old", OWN),
	"a member leaving": `DELETE FROM coordinator_scope_memberships WHERE device_id = 'gone'`,
	"the Space's epoch": `UPDATE coordinator_scopes SET membership_epoch = 3 WHERE scope_id = '${SPACE}'`,
	"the Space's ID": space("other"),
	"the ID of another Space": space("other", "space-2"),
	"the group's Spaces": `INSERT INTO coordinator_scopes SELECT 'space-3', label, kind, authority_type,
	 '${OWN}', group_id, manifest_issuer_device_id, membership_epoch, manifest_hash, status, created_at,
	 updated_at FROM coordinator_scopes WHERE scope_id = 'space-2'`,
	"the group": "UPDATE groups SET archived_at = 'then'",
	"the group's state": `INSERT INTO coordinator_group_access
	 (group_id, state, coordinator_id, frozen_by_device_id, frozen_at)
	 VALUES ('${GROUP}', 'frozen', '${OWN}', 'a', 'then')`,
};
const changes = Object.entries(CHANGES).flatMap(([what, sql]) =>
	stores.map((kind) => ({ what, sql, kind })),
);

it.each(changes)("writes nothing after a change to $what ($kind)", ({ kind, sql }) =>
	run(kind, async ({ db, request, rows }) => {
		const { body } = await request(`${PATH}/preview`, { undo: false });
		db.exec(sql);
		const changed = rows();
		expect((await request(PATH, { undo: false, digest: body.digest })).status).toBe(409);
		expect(rows()).toEqual(changed);
	}),
);

it.each(changes)("writes nothing when $what changes right before the write ($kind)", (cell) =>
	run(cell.kind, async ({ db, request, rows }) => {
		const { body } = await request(`${PATH}/preview`, { undo: false });
		const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
		// The digest is the last step before the write.
		using _late = vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation((...args) => {
			db.exec(cell.sql);
			return digest(...args);
		});
		expect(await request(PATH, { undo: false, digest: body.digest })).toEqual(
			refused("preview_changed"),
		);
		expect(rows()[0]?.find((row) => row.scope_id === SPACE)?.coordinator_id).not.toBe(OWN);
	}),
);

it.each(
	["coordinator_scopes", "coordinator_scope_memberships"].flatMap((table) =>
		stores.map((kind) => ({ table, kind })),
	),
)("writes nothing when an update of $table has no effect ($kind)", ({ table, kind }) =>
	run(kind, async ({ db, change, rows }) => {
		const before = rows();
		db.exec(`CREATE TRIGGER skips BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
		expect(await change(false)).toEqual(refused("preview_changed"));
		expect(rows()).toEqual(before);
	}),
);

onBoth("refuses a wrong secret and a malformed request", async ({ request, rows }) => {
	const before = rows();
	const { body } = await request(`${PATH}/preview`, { undo: false });
	const valid = { undo: false, digest: body.digest };
	expect(await request(PATH, valid, configured, "wrong")).toMatchObject({ status: 401 });
	for (const bad of [{}, { undo: false }, { undo: 0, digest: body.digest }, { ...valid, more: 1 }])
		expect(await request(PATH, bad)).toEqual({ status: 400, body: { error: "invalid_input" } });
	expect(await request(PATH, { ...valid, digest: "" })).toEqual(refused("preview_changed"));
	expect(rows()).toEqual(before);
});

const authLink = { config: { coordinatorId: OWN } } as CreateCoordinatorAppOptions["authLink"];
it.each(
	[
		{ options: configured, named: undefined, id: OWN },
		{ options: { recipientInviteCoordinatorId: OWN }, named: undefined, id: OWN },
		{ options: { recipientInviteCoordinatorId: OWN, authLink }, named: undefined, id: OWN },
		{ options: { recipientInviteCoordinatorId: "other", authLink }, named: undefined, id: null },
		{ options: {}, named: undefined, id: null },
		{ options: configured, named: "named", id: "named" },
	].flatMap((cell) => stores.map((kind) => ({ ...cell, kind }))),
)("creates a Space with the ID $id ($kind, named: $named)", ({ kind, options, named, id }) =>
	run(kind, async ({ request, store }) => {
		const path = PATH.slice(0, PATH.indexOf(`/${SPACE}`));
		const body = { scope_id: "new", label: "New", ...(named ? { coordinator_id: named } : {}) };
		expect(await request(path, body, options)).toMatchObject({
			status: 201,
			body: { scope: { coordinator_id: id } },
		});
		const granted = await store.grantScopeMembership({
			scopeId: "new",
			deviceId: "a",
			effectId: "new-a",
		});
		expect(granted.coordinator_id).toBe(id);
	}),
);
