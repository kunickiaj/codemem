import { Hono } from "hono";
import { expect, vi } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import { changeEnrollmentKey } from "./coordinator-enrollment-test-fixtures.js";
import { GROUP_VIEW_LIMITS, type GroupView } from "./coordinator-group-view.js";
import {
	GROUP_VIEW_PLACE_MS,
	GROUP_VIEWS_PER_DEVICE,
	groupViewResponse,
} from "./coordinator-group-view-response.js";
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
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";

type Test = ReturnType<typeof contractHarness>;
type ViewBody = Pick<GroupView, "devices"> & { items: GroupView["spaces"] };
/** Any of the three routes' answers. Each test checks the fields that it reads. */
type Answer = ViewBody & { scope: CoordinatorScope };
const NOW = new Date(scopeApiNowMs).toISOString();
let nonce = 0;

async function read(f: GrantFixture, path: string, app = appFor(f)) {
	nonce += 1;
	const signed = headers(f, path, `group-view-${nonce}`);
	const response = await app.request(path, { headers: signed });
	return { response, nonce: signed["X-Opencode-Nonce"], body: (await response.json()) as Answer };
}
const readView = (f: GrantFixture, app = appFor(f)) =>
	read(f, `/v1/group-view?group_id=${f.review.groupId}`, app);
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
	registerDamage(test);
	registerSizes(test);
	registerStoredSizes(test);
	registerUnrelatedRows(test);
	registerWork(test);
	registerPlaces(test);
	registerEndedPlaces(test);
}

const endMembership = (f: GrantFixture, suffix: string, space: string) =>
	f.exec(
		"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
		space,
		memberId(f, suffix),
	);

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
	// Both are still members of the first Space.
	await addMember(f, "peer", second);
	await endMembership(f, "peer", second);
	await addMember(f, "left-behind");
	await addMember(f, "left-behind", second);
	await f.exec(
		`UPDATE coordinator_scope_memberships SET membership_epoch = 1 ${where}`,
		second,
		memberId(f, "left-behind"),
	);
	await f.store.setDeviceEnabled(f.review.groupId, memberId(f, "disabled"), false);
}

function registerContents(test: Test) {
	test("the view says what the catalogue and the member lists say", async ({ fixture: f }) => {
		const second = `${scopeId(f)}-second`;
		await seedEveryKindOfMember(f, second);

		const view = await expectSameAsBothRoutes(f);

		expect(view.items.map(({ scope }) => scope.scope_id)).toEqual([scopeId(f), second]);
		expect(view.devices.map(({ enrollment }) => enrollment.device_id).sort()).toEqual(
			[memberId(f, "left-behind"), memberId(f, "peer"), memberId(f)].sort(),
		);
		expect(view.items[1]?.members.map((row) => row.device_id)).toEqual([memberId(f)]);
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
		await addMember(f, "outsider", `${scopeId(f)}-inactive`);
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
		await addMember(f, "outsider", elsewhere);
		const moveTo = async (groupId: string) => {
			for (const table of ["coordinator_scopes", "coordinator_scope_memberships"])
				await f.exec(`UPDATE ${table} SET group_id = ? WHERE scope_id = ?`, groupId, elsewhere);
		};
		await moveTo(`${f.review.groupId}-other`);
		const { body } = await readView(f);
		// The cleanup after a native test finds Spaces by their group.
		await moveTo(f.review.groupId);
		expect(body.items.map(({ scope }) => scope.scope_id)).toEqual([scopeId(f)]);
		expect(JSON.stringify(body)).not.toContain(memberId(f, "outsider"));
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

	test("a Space that only the other members kept isn't listed, nor are they", async ({
		fixture: f,
	}) => {
		await seed(f);
		await changeMember(f, "requester", "membership_epoch = 1");
		const view = await expectSameAsBothRoutes(f);
		expect(view).toMatchObject({ devices: [], items: [] });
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

/** Damage that the rule for a current member would read as access that ended. */
const DAMAGE = {
	"a Space's epoch": (f: GrantFixture) =>
		f.exec(
			"UPDATE coordinator_scopes SET membership_epoch = 'broken' WHERE scope_id = ?",
			scopeId(f),
		),
	"the requester's epoch": (f: GrantFixture) =>
		changeMember(f, "requester", "membership_epoch = -1"),
	"the requester's group": (f: GrantFixture) => changeMember(f, "requester", "group_id = ''"),
	"the requester's status": (f: GrantFixture) => changeMember(f, "requester", "status = ''"),
	"a member's status": (f: GrantFixture) => changeMember(f, "peer", "status = ''"),
	"a member's binary status": (f: GrantFixture) => changeMember(f, "peer", "status = x'01'"),
	"a Space's status": (f: GrantFixture) =>
		f.exec("UPDATE coordinator_scopes SET status = '' WHERE scope_id = ?", scopeId(f)),
	"a member's epoch": (f: GrantFixture) => changeMember(f, "peer", "membership_epoch = -1"),
	"a member's fractional epoch": (f: GrantFixture) =>
		changeMember(f, "peer", "membership_epoch = 1.5"),
	"a member's empty group": (f: GrantFixture) => changeMember(f, "peer", "group_id = ''"),
	"a member's coordinator": (f: GrantFixture) =>
		changeMember(f, "peer", "coordinator_id = 'a' || char(0)"),
	"a member's manifest": (f: GrantFixture) => changeMember(f, "peer", "manifest_hash = x'01'"),
	"a member's enabled state": (f: GrantFixture) =>
		f.exec(
			"UPDATE enrolled_devices SET enabled = 'broken' WHERE device_id = ?",
			memberId(f, "peer"),
		),
};
const changeMember = (f: GrantFixture, suffix: string, change: string) =>
	f.exec(
		`UPDATE coordinator_scope_memberships SET ${change} WHERE device_id = ?`,
		memberId(f, suffix),
	);

function registerDamage(test: Test) {
	test.for(Object.keys(DAMAGE) as (keyof typeof DAMAGE)[])(
		"%s that is damaged stops the answer",
		async (name, { fixture: f }) => {
			await seed(f);
			await DAMAGE[name](f);
			const { response, body } = await readView(f);
			expect(body).toEqual({ error: "group_view_unavailable" });
			expect(response.status).toBe(503);
		},
	);

	test("a Space whose group can't be read stops the answer", async ({ fixture: f }) => {
		await seed(f);
		const setGroup = (groupId: string) =>
			f.exec("UPDATE coordinator_scopes SET group_id = ? WHERE scope_id = ?", groupId, scopeId(f));
		await setGroup("");
		const { body } = await readView(f);
		// The cleanup after a native test finds Spaces by their group.
		await setGroup(f.review.groupId);
		expect(body).toEqual({ error: "group_view_unavailable" });
	});

	test("damage in a membership that has ended doesn't matter", async ({ fixture: f }) => {
		await seed(f);
		await changeMember(f, "peer", "status = 'revoked', membership_epoch = -1");
		const { body } = await readView(f);
		expect(body.items[0]?.members.map((row) => row.device_id)).toEqual([memberId(f)]);
	});
}

/** Every fixture on a native database uses the same key, so the test must unblock it. */
const blockKeys = (f: GrantFixture, keyIds: string[]) =>
	f.exec(
		`INSERT INTO coordinator_device_revocations(subject_kind, subject_value, revocation_id,
		 evidence_group_id, evidence_device_id, evidence_public_key, evidence_fingerprint, created_at)
		 SELECT 'ed25519_key', value, ? || value, ?, 'evidence', 'evidence', 'evidence', ? FROM json_each(?)`,
		`${scopeId(f)}-key-`,
		f.review.groupId,
		NOW,
		JSON.stringify(keyIds),
	);
const unblockKeys = (f: GrantFixture) =>
	f.exec(
		"DELETE FROM coordinator_device_revocations WHERE evidence_group_id = ? AND evidence_device_id = 'evidence'",
		f.review.groupId,
	);

const setSelf = (f: GrantFixture, field: "identity_id" | "fingerprint") =>
	f.exec(`UPDATE enrolled_devices SET ${field} = 'another' WHERE device_id = ?`, memberId(f));

function registerChangesAfterTheSignature(test: Test) {
	const changes: Record<string, (f: GrantFixture) => Promise<unknown>> = {
		disabled: (f) => f.store.setDeviceEnabled(f.review.groupId, memberId(f), false),
		removed: (f) => f.store.removeDevice(f.review.groupId, memberId(f)),
		blocked: (f) => revoke(f, "requester"),
		"left with a blocked key": (f) => blockKeys(f, [EXPECTED_KEY_ID]),
		"given another key": (f) =>
			changeEnrollmentKey(
				f.exec,
				{ publicKey: UNRELATED_PUBLIC_KEY, fingerprint: null },
				"device_id = ?",
				memberId(f),
			),
		"given to another person": (f) => setSelf(f, "identity_id"),
		"given another fingerprint": (f) => setSelf(f, "fingerprint"),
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
			await unblockKeys(f);
			expect(response.status).toBe(503);
			expect(body).toEqual({ error: "group_view_unavailable" });
		},
	);

	test("a device that changed is refused the same way when its group is too large", async ({
		fixture: f,
	}) => {
		await seed(f);
		await storeText(f, "coordinator_scopes", "label");
		const before = await requesterOf(f);
		await setSelf(f, "identity_id");
		expect(await f.store.readGroupView(before)).toEqual({
			kind: "refused",
			error: "group_view_unavailable",
		});
		expect(await f.store.readGroupView(await requesterOf(f))).toEqual({
			kind: "refused",
			error: "group_view_too_large",
		});
	});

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

/** The parts of an answer, each with a field that has no limit of its own. */
const OVERSIZED = [
	["coordinator_scopes", "label"],
	["enrolled_devices", "display_name"],
	["coordinator_scope_memberships", "signed_manifest_json"],
] as const;

/** Stores more than one part may hold. One character needs six bytes as JSON. */
async function storeText(f: GrantFixture, table: string, field: string) {
	const bytes = table === "coordinator_scope_memberships" ? 900_000 : 200_000;
	await f.exec(
		`UPDATE ${table} SET ${field} = replace(hex(zeroblob(?)), '00', char(1)) WHERE group_id = ?`,
		bytes,
		f.review.groupId,
	);
}

function registerUnrelatedRows(test: Test) {
	test("devices that share no Space with the requester don't change the answer", async ({
		fixture: f,
	}) => {
		await seed(f);
		await f.exec(
			"UPDATE coordinator_scope_memberships SET status = 'revoked' WHERE device_id = ?",
			memberId(f),
		);
		await addDevices(f, GROUP_VIEW_LIMITS.devices.rows);
		await f.exec(
			"UPDATE enrolled_devices SET enabled = 'broken' WHERE device_id = ?",
			memberId(f, "peer"),
		);
		const { response, body } = await readView(f);
		expect(response.status).toBe(200);
		expect(body).toMatchObject({ devices: [], items: [] });
	});
}

function registerWork(test: Test) {
	test("a device gets a limited number of views, apart from its other reads", async ({
		fixture: f,
	}) => {
		await seed(f);
		const app = appFor(f, createInMemoryRequestRateLimiter());
		for (let n = 0; n < GROUP_VIEWS_PER_DEVICE; n += 1)
			expect((await readView(f, app)).response.status).toBe(200);
		const { response, body } = await readView(f, app);
		expect(response.status).toBe(429);
		expect(body).toMatchObject({ error: "rate_limited" });
		expect(response.headers.get("Retry-After")).toBeTruthy();
		const catalogue = await read(f, `/v1/scopes?group_id=${f.review.groupId}`, app);
		expect(catalogue.response.status).toBe(200);
	});
}

/** Asks for views as several devices. Each view waits in the store until `finish` is called. */
async function heldViews(f: GrantFixture) {
	const requester = await requesterOf(f);
	const waiting: (() => void)[] = [];
	vi.spyOn(f.store, "readGroupView").mockImplementation(async () => {
		await new Promise<void>((resolve) => {
			waiting.push(resolve);
		});
		return { kind: "view", keyId: EXPECTED_KEY_ID, devices: [], spaces: [] };
	});
	const limiter = { check: vi.fn(() => ({ allowed: true, retryAfterS: 0 })) };
	const app = new Hono().get("/:device", (c) =>
		groupViewResponse(c, f.store, {
			requester: {
				...requester,
				group_id: c.req.query("group") ?? requester.group_id,
				device_id: c.req.param("device"),
			},
			requestNonce: "nonce",
			limiter,
		}),
	);
	return {
		limiter,
		ask: async (device: string, group = f.review.groupId) =>
			app.request(`/${device}?group=${group}`),
		started: (count: number) => vi.waitFor(() => expect(waiting).toHaveLength(count)),
		finish: (index: number) => waiting[index]?.(),
	};
}

function registerPlaces(test: Test) {
	test("two devices' views are built at once, one for each", async ({ fixture: f }) => {
		await seed(f);
		const { ask, started, finish, limiter } = await heldViews(f);
		const first = ask("a");
		await started(1);
		const again = await ask("a");
		expect(again.status).toBe(429);
		expect(again.headers.get("Retry-After")).toBe("1");
		// Waiting for a place doesn't use up the device's views.
		expect(limiter.check).toHaveBeenCalledTimes(1);

		const second = ask("b");
		await started(2);
		expect((await ask("c")).status).toBe(429);
		finish(0);
		expect((await first).status).toBe(200);
		const third = ask("c");
		await started(3);
		finish(1);
		finish(2);
		expect((await second).status).toBe(200);
		expect((await third).status).toBe(200);
	});

	test("one device can have a view built in each of two groups", async ({ fixture: f }) => {
		await seed(f);
		const { ask, started, finish } = await heldViews(f);
		const first = ask("a");
		await started(1);
		const other = ask("a", "another-group");
		await started(2);
		finish(0);
		expect((await first).status).toBe(200);
		// The place in the first group is free again. The other one is still taken.
		expect((await ask("a", "another-group")).status).toBe(429);
		const again = ask("a");
		await started(3);
		finish(1);
		finish(2);
		for (const view of [other, again]) expect((await view).status).toBe(200);
	});
}

function registerEndedPlaces(test: Test) {
	test("a build whose place ended gives no view and frees no other place", async ({
		fixture: f,
	}) => {
		await seed(f);
		const { ask, started, finish } = await heldViews(f);
		const now = Date.now();
		const dropped = [ask("a"), ask("b")];
		await started(2);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + GROUP_VIEW_PLACE_MS - 1);
		expect((await ask("c")).status).toBe(429);
		clock.mockReturnValue(now + GROUP_VIEW_PLACE_MS);
		const retried = ask("a");
		await started(3);
		finish(0);
		finish(1);
		for (const view of dropped) expect((await view).status).toBe(429);
		expect((await ask("a")).status).toBe(429);
		finish(2);
		expect((await retried).status).toBe(200);
		clock.mockReturnValue(now);
	});

	test("a build that outlasts its place gives no view, also when nobody else asked", async ({
		fixture: f,
	}) => {
		await seed(f);
		const { ask, started, finish } = await heldViews(f);
		const now = Date.now();
		const view = ask("a");
		await started(1);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + GROUP_VIEW_PLACE_MS);
		finish(0);
		expect((await view).status).toBe(429);
		clock.mockReturnValue(now);
	});
}

async function expectTooLarge(f: GrantFixture) {
	const { response, body } = await readView(f);
	expect(body).toEqual({ error: "group_view_too_large" });
	expect(response.status).toBe(422);
}

function registerSizes(test: Test) {
	const devices = GROUP_VIEW_LIMITS.devices.rows;
	const spaces = GROUP_VIEW_LIMITS.spaces.rows;
	const memberships = GROUP_VIEW_LIMITS.memberships.rows;
	// `seed` adds two devices and one Space.
	test("a group with too many devices is refused", async ({ fixture: f }) => {
		await seed(f);
		await addDevices(f, devices - 2);
		await addSpaces(f, 1);
		await joinAll(f);
		expect((await readView(f)).body.devices).toHaveLength(devices);
		await addMember(f, "one-more");
		await expectTooLarge(f);
	});

	test("a device in too many Spaces is refused", async ({ fixture: f }) => {
		await seed(f);
		await addSpaces(f, spaces - 1);
		await joinAll(f, memberId(f));
		expect((await readView(f)).body.items).toHaveLength(spaces);
		await addScope(f, `${scopeId(f)}-one-more`);
		await addMember(f, "requester", `${scopeId(f)}-one-more`);
		await expectTooLarge(f);
		// Spaces that the device has left don't count.
		await endMembership(f, "requester", scopeId(f));
		expect((await readView(f)).body.items).toHaveLength(spaces);
	});

	test("a group with too many memberships is refused", async ({ fixture: f }) => {
		await seed(f);
		await addDevices(f, devices - 2);
		await addSpaces(f, memberships / devices);
		await joinAll(f);
		await expectTooLarge(f);
		// Without the first Space and its two members, exactly the limit is left.
		await f.exec("DELETE FROM coordinator_scope_memberships WHERE scope_id = ?", scopeId(f));
		const { response, body } = await readView(f);
		expect(response.status).toBe(200);
		const listed = body.items.reduce((sum, { members }) => sum + members.length, 0);
		expect(listed).toBe(memberships);
	}, 60_000);
}

function registerStoredSizes(test: Test) {
	test("too many blocked keys to compare are refused", async ({ fixture: f }) => {
		await seed(f);
		const keys = Array.from({ length: GROUP_VIEW_LIMITS.blockedKeys + 1 }, (_, n) =>
			n.toString(16).padStart(64, "0"),
		);
		await blockKeys(f, keys);
		const { body } = await readView(f);
		await unblockKeys(f);
		expect(body).toEqual({ error: "group_view_too_large" });
		expect((await readView(f)).response.status).toBe(200);
	});

	test.for(OVERSIZED)(
		"%s.%s over its size limit is refused",
		async ([table, field], { fixture: f }) => {
			await seed(f);
			await storeText(f, table, field);
			await expectTooLarge(f);
		},
	);

	test("an answer over the size limit is refused", async ({ fixture: f }) => {
		await seed(f);
		const readGroupView = f.store.readGroupView.bind(f.store);
		vi.spyOn(f.store, "readGroupView").mockImplementation(async (requester) => {
			const view = await readGroupView(requester);
			if (view.kind !== "view" || !view.spaces[0]) throw new Error("Expected a view");
			view.spaces[0].scope.label = "é".repeat(GROUP_VIEW_LIMITS.answerBytes / 2);
			return view;
		});
		await expectTooLarge(f);
	});
}

async function requesterOf(f: GrantFixture) {
	const enrollment = await f.store.getEnrollment(f.review.groupId, memberId(f));
	if (!enrollment) throw new Error("Missing fixture enrollment");
	return enrollment;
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
		const result = await new D1CoordinatorStore(counted).readGroupView(await requesterOf(f));
		expect(result.kind).toBe("view");
		// Every prepared statement ran in the one batch.
		expect(batches).toEqual([prepared]);
	});

	test.for(OVERSIZED)(
		"D1 doesn't return %s.%s when it is over its size limit",
		async ([table, field], { fixture: f }) => {
			await seed(f);
			await storeText(f, table, field);
			const requester = { ...(await requesterOf(f)) };
			const db = database(f);
			let returned = 0;
			const measured: D1DatabaseLike = {
				prepare: (sql) => db.prepare(sql),
				batch: async (statements) => {
					if (!db.batch) throw new Error("Missing fixture batch");
					const results = await db.batch(statements);
					returned += JSON.stringify(results.slice(1)).length;
					return results;
				},
			};
			const result = await new D1CoordinatorStore(measured).readGroupView(requester);
			expect(result).toEqual({ kind: "refused", error: "group_view_too_large" });
			expect(returned).toBeGreaterThan(0);
			expect(returned).toBeLessThan(20_000);
		},
	);
}

export function registerGroupViewLookup(test: Test, database: (f: GrantFixture) => D1DatabaseLike) {
	test("D1 looks devices up by the members of the shared Spaces", async ({ fixture: f }) => {
		await seed(f);
		const db = database(f);
		const lookups: Promise<{ results?: { detail: string }[] }>[] = [];
		const explained: D1DatabaseLike = {
			prepare: (sql) => {
				const statement = db.prepare(sql);
				if (!sql.includes("FROM enrolled_devices e") || !sql.includes("LIMIT")) return statement;
				return {
					...statement,
					bind: (...values) => {
						lookups.push(
							db
								.prepare(`EXPLAIN QUERY PLAN ${sql}`)
								.bind(...values)
								.all(),
						);
						return statement.bind(...values);
					},
				};
			},
			batch: async (statements) => db.batch?.(statements) ?? [],
		};
		await new D1CoordinatorStore(explained).readGroupView(await requesterOf(f));
		expect(lookups).toHaveLength(2);
		for (const lookup of lookups) {
			const plan = ((await lookup).results ?? []).map(({ detail }) => detail);
			const devices = plan.filter((detail) => /\be\b USING/.test(detail));
			expect(devices.length).toBeGreaterThan(0);
			for (const detail of devices) expect(detail).toContain("(group_id=? AND device_id=?)");
		}
	});
}
