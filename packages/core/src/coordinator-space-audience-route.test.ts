import { expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { setupStore } from "./coordinator-auth-store-test-fixtures.js";
import {
	type DeviceKey,
	deviceKey,
	NOW,
	signedHeaders,
} from "./coordinator-device-headless-link-test-fixtures.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { verifySignature } from "./sync-auth.js";

const SECRET = "fixture-admin";
const GROUP = "group a/1";
const SPACE = "space-1";
const pathOf = (group = GROUP, space = SPACE) =>
	`/v1/admin/groups/${encodeURIComponent(group)}/scopes/${space}/audience`;

const entry = (key: DeviceKey) => ({
	kind: "device",
	device_id: key.deviceId,
	key_fingerprint: key.fingerprint,
	ownership_binding_id: null,
});

interface Request {
	key?: DeviceKey;
	secret?: string;
	path?: string;
	signedBody?: string;
}

async function setup(kind: "SQLite" | "D1") {
	const { store, db } = setupStore(kind);
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		runtime: { adminSecret: () => SECRET, now: () => new Date(NOW).toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	const [admin, member, candidate] = ["admin", "member", "candidate"].map(deviceKey) as [
		DeviceKey,
		DeviceKey,
		DeviceKey,
	];
	await store.createGroup(GROUP);
	for (const key of [admin, member, candidate]) await store.enrollDevice(GROUP, key);
	await store.createScope({
		scopeId: SPACE,
		label: "Space",
		groupId: GROUP,
		coordinatorId: "coordinator",
	});
	await store.grantScopeMembership({
		scopeId: SPACE,
		deviceId: member.deviceId,
		effectId: "grant",
	});
	const adopt = async () => {
		const run = async (sql: string, ...values: string[]) => db.prepare(sql).run(...values);
		await closeGroup(run, GROUP, "adopted");
		await run(
			"INSERT INTO coordinator_managed_scopes VALUES (?, 'coordinator', ?, 1)",
			SPACE,
			GROUP,
		);
	};
	const send = async (method: "GET" | "POST", body?: object, request: Request = {}) => {
		const { key = admin, secret = SECRET, path = pathOf() } = request;
		const text = body ? JSON.stringify(body) : "";
		const headers = {
			...signedHeaders(key, method, path, request.signedBody ?? text),
			"X-Codemem-Coordinator-Admin": secret,
		};
		const init = { method, headers, ...(body ? { body: text } : {}) };
		const respond = async () => {
			const response = await app.request(path, init);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			return { status: response.status, body: await response.json() };
		};
		return { ...(await respond()), nonce: headers["X-Opencode-Nonce"], again: respond };
	};
	const members = () =>
		db
			.prepare(
				"SELECT device_id || ' ' || status FROM coordinator_scope_memberships ORDER BY device_id",
			)
			.pluck()
			.all();
	return { admin, member, candidate, adopt, send, members, store, db };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
const PREVIEW = { path: `${pathOf()}/preview` };
const commitOf = (edit: object, digest: string) => ({
	...edit,
	digest,
	admin_devices_upgraded: true,
});

const stores = (name: string, test: (fixture: Fixture) => Promise<void>) =>
	it.each(["SQLite", "D1"] as const)(`${name} (%s)`, async (kind) => {
		using _clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
		const fixture = await setup(kind);
		try {
			await test(fixture);
		} finally {
			fixture.db.close();
		}
	});

stores("reads, previews and commits an edit", async (fixture) => {
	const { candidate, member, admin, adopt, send, members } = fixture;
	await adopt();

	const read = await send("GET");
	expect(read).toMatchObject({
		status: 200,
		body: {
			group_id: GROUP,
			scope_id: SPACE,
			coordinator_id: "coordinator",
			revision: 1,
			entries: [],
			members: [{ device_id: member.deviceId, status: "active", current: true }],
			request_nonce: read.nonce,
		},
	});
	expect(read.body.devices).toContainEqual({
		device_id: admin.deviceId,
		enabled: true,
		key_fingerprint: admin.fingerprint,
		ownership_binding_id: null,
	});

	const edit = { revision: read.body.revision, entries: [entry(candidate)] };
	const lists = {
		entries: [entry(candidate)],
		gains: [candidate.deviceId],
		loses: [member.deviceId],
		unchanged: [],
		stays_removed: [],
		without_access: [],
	};
	const preview = await send("POST", edit, PREVIEW);
	expect(preview).toMatchObject({
		status: 200,
		body: {
			revision: 1,
			...lists,
			needs_upgrade_confirmation: true,
			batch_ms: 0,
			request_nonce: preview.nonce,
		},
	});
	expect(members()).toEqual(["member active"]);

	const commit = await send("POST", commitOf(edit, preview.body.digest));
	expect(commit).toMatchObject({
		status: 200,
		body: { revision: 2, ...lists, digest: preview.body.digest, request_nonce: commit.nonce },
	});
	expect(commit.body.commit_id).toMatch(/^[0-9a-f-]{36}$/u);
	expect(members()).toEqual(["candidate active", "member revoked"]);

	expect(await send("POST", commitOf(edit, preview.body.digest))).toMatchObject({
		status: 409,
		body: { error: "audience_revision_conflict" },
	});
});

stores("answers each refusal with its status, and changes no membership", async (fixture) => {
	const { candidate, adopt, send, members } = fixture;
	const edit = { revision: 1, entries: [entry(candidate)] };
	for (const answer of [
		await send("GET"),
		await send("POST", edit, PREVIEW),
		await send("POST", commitOf(edit, "a".repeat(64))),
	])
		expect(answer).toMatchObject({ status: 409, body: { error: "group_not_adopted" } });
	await adopt();
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = commitOf(edit, digest);

	const cases: [number, string, object, object?][] = [
		[404, "space_not_found", edit, { path: `${pathOf(GROUP, "missing")}/preview` }],
		[409, "audience_plan_changed", { ...commit, digest: "a".repeat(64) }],
		[409, "upgrade_confirmation_required", { ...commit, admin_devices_upgraded: false }],
		[413, "audience_too_large", { ...edit, entries: Array(1_001).fill(entry(candidate)) }, PREVIEW],
	];
	for (const [status, error, body, request] of cases) {
		const answer = await send("POST", body, request);
		expect(answer).toMatchObject({ status, body: { error } });
		expect(Object.keys(answer.body)).toEqual(["error"]);
	}
	expect(
		await send("POST", { revision: 1, entries: [{ kind: "identity", identity_id: "x" }] }, PREVIEW),
	).toMatchObject({
		status: 409,
		body: {
			error: "audience_evidence_incomplete",
			problem: "identity_unknown",
			subject_id: "x",
		},
	});
	expect(members()).toEqual(["member active"]);
});

stores("refuses a request of another form", async (fixture) => {
	const { candidate, adopt, send, members } = fixture;
	await adopt();
	const edit = { revision: 1, entries: [entry(candidate)] };
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = commitOf(edit, digest);
	const { ownership_binding_id: _omitted, ...withoutRecord } = entry(candidate);
	const previews = [
		{ entries: [] },
		{ ...edit, revision: "1" },
		{ ...edit, entries: {} },
		{ ...edit, extra: true },
		{ ...edit, entries: [null] },
		{ ...edit, entries: [withoutRecord] },
		{ ...edit, entries: [{ ...entry(candidate), extra: true }] },
		{ ...edit, entries: [{ ...entry(candidate), device_id: 1 }] },
		{ ...edit, entries: [{ kind: "identity", identity_id: 1 }] },
		{ ...edit, entries: [{ kind: "team", identity_id: "a" }] },
		{ ...edit, entries: [{ kind: "group", group_id: "a" }] },
	];
	const commits = [
		edit,
		{ ...commit, digest: 1 },
		{ ...commit, admin_devices_upgraded: "true" },
		{ ...commit, extra: true },
	];
	const invalid = { status: 400, body: { error: "audience_invalid" } };
	for (const body of previews) expect(await send("POST", body, PREVIEW)).toMatchObject(invalid);
	for (const body of commits) expect(await send("POST", body)).toMatchObject(invalid);
	expect(await send("GET", undefined, { path: `${pathOf()}?revision=1` })).toMatchObject(invalid);
	const large = { ...edit, padding: "x".repeat(600_000) };
	expect(await send("POST", large, PREVIEW)).toMatchObject({
		status: 413,
		body: { error: "body_too_large" },
	});
	expect(members()).toEqual(["member active"]);
});

stores("needs the admin secret, a signature from the group, and a new nonce", async (fixture) => {
	const { candidate, admin, adopt, send, members, store } = fixture;
	await adopt();
	const edit = { revision: 1, entries: [entry(candidate)] };
	const { digest } = (await send("POST", edit, PREVIEW)).body;
	const commit = commitOf(edit, digest);
	const denied = async (error: string, request: Request, status = 401) =>
		expect(await send("POST", commit, request)).toMatchObject({ status, body: { error } });

	await denied("invalid_admin_secret", { secret: "wrong" });
	await denied("missing_admin_header", { secret: "" });
	await denied("unknown_device", { key: deviceKey("stranger") });
	await denied("invalid_signature", { key: { ...deviceKey("x"), deviceId: admin.deviceId } });
	await denied("invalid_signature", { signedBody: JSON.stringify(edit) });
	await store.createGroup("group-b");
	const outsider = deviceKey("outsider");
	await store.enrollDevice("group-b", outsider);
	await denied("unknown_device", { key: outsider });
	await denied("group_not_adopted", { key: outsider, path: pathOf("group-b") }, 409);
	expect(members()).toEqual(["member active"]);

	const committed = await send("POST", commit);
	expect(committed.status).toBe(200);
	expect(await committed.again()).toMatchObject({ status: 401, body: { error: "nonce_replay" } });
});

stores("answers that the audience is unavailable when the store fails", async (fixture) => {
	const { adopt, send, db } = fixture;
	await adopt();
	db.exec("DROP TRIGGER coordinator_access_commit_no_delete");
	const unavailable = { status: 503, body: { error: "audience_unavailable" } };
	expect(await send("GET")).toMatchObject(unavailable);
	db.exec("DROP TABLE coordinator_scope_memberships");
	expect(await send("GET")).toMatchObject(unavailable);
});
