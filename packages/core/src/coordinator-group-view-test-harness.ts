import { expect, vi } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { changeEnrollmentKey } from "./coordinator-enrollment-test-fixtures.js";
import { GROUP_VIEW_LIMITS, type GroupView } from "./coordinator-group-view.js";
import type {
	contractHarness,
	GrantFixture,
} from "./coordinator-identity-group-grant-test-harness.js";
import {
	addMember,
	addRevokedAlias,
	addScope,
	appFor,
	headers,
	memberId,
	pathFor,
	revoke,
	scopeApiNowMs,
	scopeId,
	seed,
} from "./coordinator-scope-authorization-api-test-harness.js";
import type { CoordinatorScope } from "./coordinator-store-contract.js";
import type { D1DatabaseLike } from "./d1-coordinator-store.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

type Test = ReturnType<typeof contractHarness>;
type ViewBody = Pick<GroupView, "devices"> & { items: GroupView["spaces"] };
/** Any of the three routes' answers. Each test checks the fields that it reads. */
type Answer = ViewBody & { scope: CoordinatorScope };
const NOW = new Date(scopeApiNowMs).toISOString();
let nonce = 0;

async function read(f: GrantFixture, path: string) {
	nonce += 1;
	const signed = headers(f, path, `group-view-${nonce}`);
	const response = await appFor(f).request(path, { headers: signed });
	return { response, nonce: signed["X-Opencode-Nonce"], body: (await response.json()) as Answer };
}
const readView = (f: GrantFixture) => read(f, `/v1/group-view?group_id=${f.review.groupId}`);
const boundFields = (f: GrantFixture, requestNonce: string) => ({
	version: 1,
	request_nonce: requestNonce,
	group_id: f.review.groupId,
	device_id: memberId(f),
	key_id: EXPECTED_KEY_ID,
});

/** The member list of one Space, written as the member route answers it. */
function expanded(view: ViewBody, { scope, members }: ViewBody["items"][number]) {
	const devices = new Map(view.devices.map((device) => [device.enrollment.device_id, device]));
	return members.map((member) => ({
		membership: {
			scope_id: scope.scope_id,
			status: "active",
			coordinator_id: scope.coordinator_id,
			group_id: scope.group_id,
			manifest_issuer_device_id: scope.manifest_issuer_device_id,
			manifest_hash: scope.manifest_hash,
			signed_manifest_json: null,
			...member,
		},
		...devices.get(member.device_id),
	}));
}

/** What the two existing routes say together. */
async function readBothRoutes(f: GrantFixture) {
	const catalogue = await read(f, `/v1/scopes?group_id=${f.review.groupId}`);
	expect(catalogue.response.status).toBe(200);
	const items = [];
	// The catalogue lists the Spaces themselves.
	for (const scope of catalogue.body.items as unknown as CoordinatorScope[]) {
		const members = await read(f, pathFor(f, scope.scope_id));
		expect(members.response.status).toBe(200);
		items.push({ scope: members.body.scope, items: members.body.items });
	}
	return items;
}

async function expectSameAsBothRoutes(f: GrantFixture): Promise<ViewBody> {
	const { response, body } = await readView(f);
	expect(response.status).toBe(200);
	const view: ViewBody = body;
	expect(view.items.map((item) => ({ scope: item.scope, items: expanded(view, item) }))).toEqual(
		await readBothRoutes(f),
	);
	return view;
}

export function registerGroupView(test: Test) {
	registerContents(test);
	registerListedSpaces(test);
	registerCurrentMemberships(test);
	registerDeviceState(test);
	registerChangesAfterTheSignature(test);
	registerSizes(test);
}

/** Two Spaces, and one member for each reason to leave a membership out. */
async function seedEveryKindOfMember(f: GrantFixture, second: string) {
	await seed(f);
	for (const suffix of ["revoked", "disabled", "historical", "opaque", "stale"])
		await addMember(f, suffix);
	await revoke(f, "revoked");
	await addRevokedAlias(f);
	const member = (suffix: string) => [scopeId(f), memberId(f, suffix)] as const;
	const where = "WHERE scope_id = ? AND device_id = ?";
	await f.exec(
		`UPDATE coordinator_scope_memberships SET status = 'revoked' ${where}`,
		...member("historical"),
	);
	await f.exec(
		`UPDATE coordinator_scope_memberships SET membership_epoch = 1 ${where}`,
		...member("stale"),
	);
	await f.exec(
		`UPDATE coordinator_scope_memberships SET signed_manifest_json = '{"signed":true}' ${where}`,
		...member("peer"),
	);
	await changeEnrollmentKey(
		f.exec,
		{ publicKey: "opaque-fixture-key", fingerprint: null },
		"device_id = ?",
		memberId(f, "opaque"),
	);
	await addScope(f, second);
	await addMember(f, "requester", second);
	await f.store.setDeviceEnabled(f.review.groupId, memberId(f, "disabled"), false);
}

function registerContents(test: Test) {
	test("the view says what the catalogue and the member lists say", async ({ fixture: f }) => {
		const second = `${scopeId(f)}-second`;
		await seedEveryKindOfMember(f, second);

		const view = await expectSameAsBothRoutes(f);

		expect(view.items.map(({ scope }) => scope.scope_id)).toEqual([scopeId(f), second]);
		expect(view.devices.map(({ enrollment }) => enrollment.device_id).sort()).toEqual(
			[memberId(f, "peer"), memberId(f)].sort(),
		);
		expect(view.items[0]?.members).toContainEqual({
			device_id: memberId(f, "peer"),
			role: "member",
			membership_epoch: 2,
			updated_at: expect.any(String),
			signed_manifest_json: '{"signed":true}',
		});
	});

	test("the answer names the request, group, device and key", async ({ fixture: f }) => {
		await seed(f);
		const { response, body, nonce: sent } = await readView(f);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("Content-Type")).toContain("application/json");
		expect(body).toEqual({
			...boundFields(f, sent),
			devices: expect.any(Array),
			items: expect.any(Array),
		});
	});

	test("a device without Spaces gets an empty answer that names the same fields", async ({
		fixture: f,
	}) => {
		await seed(f);
		await f.exec(
			"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = ?",
			memberId(f),
		);
		const { response, body, nonce: sent } = await readView(f);
		expect(response.status).toBe(200);
		expect(body).toEqual({ ...boundFields(f, sent), devices: [], items: [] });
	});
}

function registerListedSpaces(test: Test) {
	test("a Space, or a device, that the requester shares nothing with isn't named", async ({
		fixture: f,
	}) => {
		await seed(f);
		await addScope(f, `${scopeId(f)}-foreign`);
		await addMember(f, "outsider", `${scopeId(f)}-foreign`);
		await addScope(f, `${scopeId(f)}-inactive`);
		await addMember(f, "requester", `${scopeId(f)}-inactive`);
		await f.store.updateScope({ scopeId: `${scopeId(f)}-inactive`, status: "archived" });
		const text = JSON.stringify((await readView(f)).body);
		expect(text).toContain(memberId(f, "peer"));
		expect(text).not.toContain(memberId(f, "outsider"));
		expect(text).not.toContain("-foreign");
		expect(text).not.toContain("-inactive");
	});

	test("a Space of another group isn't named, also when the requester is a member of it", async ({
		fixture: f,
	}) => {
		await seed(f);
		const elsewhere = `${scopeId(f)}-elsewhere`;
		await addScope(f, elsewhere);
		await addMember(f, "requester", elsewhere);
		const moveTo = async (groupId: string) => {
			for (const table of ["coordinator_scopes", "coordinator_scope_memberships"])
				await f.exec(`UPDATE ${table} SET group_id = ? WHERE scope_id = ?`, groupId, elsewhere);
		};
		await moveTo(`${f.review.groupId}-other`);
		const { body } = await readView(f);
		// The cleanup after a native test finds Spaces by their group.
		await moveTo(f.review.groupId);
		expect(body.items.map(({ scope }) => scope.scope_id)).toEqual([scopeId(f)]);
		expect((await readView(f)).body.items).toHaveLength(2);
	});

	test("a Space with another authority type stops the answer", async ({ fixture: f }) => {
		await seed(f);
		await f.exec(
			"UPDATE coordinator_scopes SET authority_type = 'local' WHERE scope_id = ?",
			scopeId(f),
		);
		const { response, body } = await readView(f);
		expect(response.status).toBe(503);
		expect(body).toEqual({ error: "group_view_unavailable" });
	});
}

function registerCurrentMemberships(test: Test) {
	test("a Space that has moved past the requester's membership isn't listed", async ({
		fixture: f,
	}) => {
		await seed(f);
		await f.exec(
			"UPDATE coordinator_scopes SET membership_epoch = 3 WHERE scope_id = ?",
			scopeId(f),
		);
		expect((await expectSameAsBothRoutes(f)).items).toEqual([]);
	});

	test.for(["coordinator_id", "group_id", "manifest_issuer_device_id", "manifest_hash"])(
		"another %s ends a membership, and an empty one doesn't",
		async (field, { fixture: f }) => {
			await seed(f);
			const set = (suffix: string, value: string | null) =>
				f.exec(
					`UPDATE coordinator_scope_memberships SET ${field} = ? WHERE device_id = ?`,
					value,
					memberId(f, suffix),
				);
			await set("peer", "another-value");
			await set("requester", null);
			const { body } = await readView(f);
			expect(body.items[0]?.members.map((row) => row.device_id)).toEqual([memberId(f)]);
			await set("requester", "another-value");
			expect((await readView(f)).body.items).toEqual([]);
		},
	);
}

function registerDeviceState(test: Test) {
	test("a blocked key is left out when its enrollment has no stored key ID", async ({
		fixture: f,
	}) => {
		await seed(f);
		await addRevokedAlias(f);
		const names = async () =>
			(await readView(f)).body.devices.map((device) => device.enrollment.device_id);
		expect(await names()).not.toContain(memberId(f, "key-alias"));
		await f.exec("UPDATE enrolled_devices SET key_id = NULL WHERE group_id = ?", f.review.groupId);
		expect(await names()).not.toContain(memberId(f, "key-alias"));
		expect(await names()).toContain(memberId(f, "peer"));
	});
}

function registerChangesAfterTheSignature(test: Test) {
	const changes: Record<string, (f: GrantFixture) => Promise<unknown>> = {
		disabled: (f) => f.store.setDeviceEnabled(f.review.groupId, memberId(f), false),
		removed: (f) => f.store.removeDevice(f.review.groupId, memberId(f)),
		blocked: (f) => revoke(f, "requester"),
		"given another key": (f) =>
			changeEnrollmentKey(
				f.exec,
				{ publicKey: UNRELATED_PUBLIC_KEY, fingerprint: null },
				"device_id = ?",
				memberId(f),
			),
		"left in an archived group": (f) => f.store.archiveGroup(f.review.groupId),
	};
	test.for(Object.keys(changes))(
		"a device that was %s after its signature was checked gets no view",
		async (name, { fixture: f }) => {
			await seed(f);
			const readGroupView = f.store.readGroupView.bind(f.store);
			vi.spyOn(f.store, "readGroupView").mockImplementation(async (requester) => {
				await changes[name]?.(f);
				return readGroupView(requester);
			});
			const { response, body } = await readView(f);
			expect(response.status).toBe(503);
			expect(body).toEqual({ error: "group_view_unavailable" });
		},
	);

	test("a failed read says nothing about the cause", async ({ fixture: f }) => {
		await seed(f);
		await f.exec("UPDATE coordinator_scopes SET label = '' WHERE scope_id = ?", scopeId(f));
		const { response, body } = await readView(f);
		expect(response.status).toBe(503);
		expect(body).toEqual({ error: "group_view_unavailable" });
	});
}

const COUNT = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)";

async function addSpaces(f: GrantFixture, count: number) {
	await f.exec(
		`${COUNT} INSERT INTO coordinator_scopes(scope_id, label, group_id, coordinator_id, created_at, updated_at)
		 SELECT ? || '-many-' || i, 'Space', ?, ?, ?, ? FROM n`,
		count,
		scopeId(f),
		f.review.groupId,
		f.review.coordinatorId,
		NOW,
		NOW,
	);
}
async function addDevices(f: GrantFixture, count: number) {
	await f.exec(
		`${COUNT} INSERT INTO enrolled_devices(group_id, device_id, public_key, fingerprint, enabled, created_at, key_id)
		 SELECT ?, ? || '-many-' || i, ?, ?, 1, ?, ? FROM n`,
		count,
		f.review.groupId,
		f.review.deviceId,
		CANONICAL_PUBLIC_KEY,
		f.review.fingerprint,
		NOW,
		EXPECTED_KEY_ID,
	);
}
/** Every enrolled device joins every Space that was added. */
async function joinAll(f: GrantFixture, deviceId = "%") {
	await f.exec(
		`INSERT INTO coordinator_scope_memberships(scope_id, device_id, updated_at)
		 SELECT s.scope_id, e.device_id, ? FROM coordinator_scopes s JOIN enrolled_devices e
		 ON e.group_id = s.group_id WHERE s.group_id = ? AND s.scope_id LIKE '%-many-%'
		 AND e.device_id LIKE ?`,
		NOW,
		f.review.groupId,
		deviceId,
	);
}

function registerSizes(test: Test) {
	const { devices, spaces, memberships } = GROUP_VIEW_LIMITS;
	const tooLarge = async (f: GrantFixture) => {
		const { response, body } = await readView(f);
		expect(body).toEqual({ error: "group_view_too_large" });
		expect(response.status).toBe(422);
	};

	// `seed` adds two devices and one Space.
	test("a group with too many devices is refused", async ({ fixture: f }) => {
		await seed(f);
		await addDevices(f, devices - 2);
		expect((await readView(f)).response.status).toBe(200);
		await f.store.enrollDevice(f.review.groupId, {
			deviceId: memberId(f, "one-more"),
			publicKey: CANONICAL_PUBLIC_KEY,
			fingerprint: f.review.fingerprint,
		});
		await tooLarge(f);
	});

	test("a device in too many Spaces is refused", async ({ fixture: f }) => {
		await seed(f);
		await addSpaces(f, spaces - 1);
		await joinAll(f, memberId(f));
		expect((await readView(f)).body.items).toHaveLength(spaces);
		await addScope(f, `${scopeId(f)}-one-more`);
		await addMember(f, "requester", `${scopeId(f)}-one-more`);
		await tooLarge(f);
	});

	test("a group with too many memberships is refused", async ({ fixture: f }) => {
		await seed(f);
		await addDevices(f, devices - 2);
		await addSpaces(f, memberships / devices);
		await joinAll(f);
		await tooLarge(f);
		// Without the first Space and its two members, exactly the limit is left.
		await f.exec("DELETE FROM coordinator_scope_memberships WHERE scope_id = ?", scopeId(f));
		const { response, body } = await readView(f);
		expect(response.status).toBe(200);
		const listed = body.items.reduce((sum, { members }) => sum + members.length, 0);
		expect(listed).toBe(memberships);
	}, 60_000);

	test("an answer over the size limit is refused", async ({ fixture: f }) => {
		await seed(f);
		const readGroupView = f.store.readGroupView.bind(f.store);
		vi.spyOn(f.store, "readGroupView").mockImplementation(async (requester) => {
			const view = await readGroupView(requester);
			if (view.kind !== "view" || !view.spaces[0]) throw new Error("Expected a view");
			view.spaces[0].scope.label = "é".repeat(GROUP_VIEW_LIMITS.bytes / 2);
			return view;
		});
		await tooLarge(f);
	});
}

/** D1 runs a batch in one transaction, so reads outside it could show another state. */
export function registerGroupViewSingleRead(
	test: Test,
	database: (f: GrantFixture) => D1DatabaseLike,
) {
	test("D1 reads the view in one batch", async ({ fixture: f }) => {
		await seed(f);
		const db = database(f);
		const batches: number[] = [];
		let prepared = 0;
		const counted: D1DatabaseLike = {
			prepare: (sql) => {
				prepared += 1;
				return db.prepare(sql);
			},
			batch: async (statements) => {
				batches.push(statements.length);
				if (!db.batch) throw new Error("Missing fixture batch");
				return db.batch(statements);
			},
		};
		const result = await new D1CoordinatorStore(counted).readGroupView({
			groupId: f.review.groupId,
			deviceId: memberId(f),
			publicKey: CANONICAL_PUBLIC_KEY,
		});
		expect(result.kind).toBe("view");
		// Every prepared statement ran in the one batch.
		expect(batches).toEqual([prepared]);
	});
}
