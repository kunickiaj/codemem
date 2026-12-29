import { expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { type Fixture, setupStore } from "./coordinator-auth-store-test-fixtures.js";
import {
	type DeviceKey,
	deviceKey,
	NOW,
	signedHeaders,
} from "./coordinator-device-headless-link-test-fixtures.js";
import { linkAccount, type Query, relinkAccount } from "./coordinator-event-grants-test-fixture.js";
import { closeGroup } from "./coordinator-group-access-gate-test-harness.js";
import { verifySignature } from "./sync-auth.js";

const SECRET = "fixture-admin";
export const GROUP = "group a/1";
/** What a preview says about an edit that ends access. */
export const ACCESS_LOST = {
	code: "access_lost",
	message:
		"A device that loses access to a Space doesn't get it back when somebody adds it again. If a Team left it out or didn't review it, and the preview doesn't call the loss permanent, an admin can undo that and then give the Space back, but only until the Space's access is edited again. In every other case the loss is permanent.",
};
/** What a preview says about an edit that adds a device of a person with another account. */
export const ACCOUNT_CHANGED = {
	code: "account_changed",
	message:
		"This edit adds a device of a person whose linked account has changed. An event, such as signing in, doesn't give this device access, so an admin decides.",
};
export const SPACE = "space-1";

/** The person links an account, disconnects it and links another one. */
export async function changeAccount({ db }: RouteFixture, identityId: string) {
	const person = { coordinatorId: "coordinator", identityId };
	const query = async (sql: string, ...values: Parameters<Query>[1][]) => {
		const statement = db.prepare(sql);
		return statement.reader ? statement.all(...values) : [statement.run(...values)];
	};
	await linkAccount(query, person);
	await relinkAccount(query, person, { account: "second", link: "second" });
}

export interface RouteRequest {
	key?: DeviceKey;
	secret?: string;
	path?: string;
	signedBody?: string;
}

interface RouteAnswer {
	readonly status: number;
	readonly body: Awaited<ReturnType<Response["json"]>>;
}

export interface RouteFixture extends Fixture {
	readonly admin: DeviceKey;
	readonly member: DeviceKey;
	readonly candidate: DeviceKey;
	/** Lets the coordinator manage the group's Spaces. */
	adopt(): Promise<void>;
	/** Signs as `admin` unless the request says otherwise. `again` repeats the same request. */
	send(
		method: "GET" | "POST",
		body?: object,
		request?: RouteRequest,
	): Promise<RouteAnswer & { nonce: string | undefined; again(): Promise<RouteAnswer> }>;
	/** Every membership, as a device ID and a status. */
	members(): unknown[];
}

const MEMBERS =
	"SELECT device_id || ' ' || status FROM coordinator_scope_memberships ORDER BY device_id";

/** One group with a Space, and requests that go to `defaultPath` unless they name another. */
async function setup(kind: "SQLite" | "D1", defaultPath: string): Promise<RouteFixture> {
	const { store, db } = setupStore(kind);
	vi.spyOn(store, "close").mockResolvedValue();
	const app = createCoordinatorApp({
		storeFactory: () => store,
		spaceCoordinatorId: "coordinator",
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
	const send = async (method: "GET" | "POST", body?: object, request: RouteRequest = {}) => {
		const { key = admin, secret = SECRET, path = defaultPath } = request;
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
	const members = () => db.prepare(MEMBERS).pluck().all();
	return { admin, member, candidate, adopt, send, members, store, db };
}

/** Runs a test on each store. */
export const routeTest =
	(defaultPath: string) => (name: string, test: (fixture: RouteFixture) => Promise<void>) =>
		it.each(["SQLite", "D1"] as const)(`${name} (%s)`, async (kind) => {
			using _clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
			const fixture = await setup(kind, defaultPath);
			try {
				await test(fixture);
			} finally {
				fixture.db.close();
			}
		});

export const commitOf = (edit: object, digest: string) => ({
	...edit,
	digest,
	admin_devices_upgraded: true,
});
