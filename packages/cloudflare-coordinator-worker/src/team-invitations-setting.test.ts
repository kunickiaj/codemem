import { connectCoordinator } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sqliteD1 } from "../../core/src/coordinator-auth-store-test-fixtures.js";
import { PERSON_INVITATION_SEED } from "../../core/src/coordinator-person-invitation-schema-test-harness.js";
import {
	type CloudflareCoordinatorEnv,
	createConfiguredCloudflareCoordinatorWorker,
} from "./index.js";

const ORIGIN = "https://coordinator.example.test";
const ISSUER = "https://accounts.google.com";
const INVITATIONS = "/v1/admin/person-invitations";
const ONE = "/v1/admin/groups/adopted/person-invitations";
const SECRET = "fixture-admin-secret";

let db: ReturnType<typeof connectCoordinator>;
let worker: ReturnType<typeof createConfiguredCloudflareCoordinatorWorker>;
let env: CloudflareCoordinatorEnv;

beforeEach(() => {
	db = connectCoordinator(":memory:");
	for (const sql of PERSON_INVITATION_SEED) db.exec(sql);
	worker = createConfiguredCloudflareCoordinatorWorker();
	env = {
		COORDINATOR_DB: sqliteD1(db),
		CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET: SECRET,
		CODEMEM_INVITE_TOKEN_KEY: Buffer.alloc(32, 7).toString("base64url"),
		CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify({
			enabled: true,
			coordinatorId: "coordinator",
			issuer: ISSUER,
			clientId: "fixture-client-id",
			redirectUri: `${ORIGIN}/auth/callback`,
			revision: "a".repeat(64),
		}),
		CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET: "dummy-client-secret",
		CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: "0123456789abcdef".repeat(4),
	};
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
});

afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

async function call(path: string, body?: object, headers: Record<string, string> = {}) {
	const response = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: body ? "POST" : "GET",
			headers: { "CF-Connecting-IP": "192.0.2.1", ...headers },
			body: body && JSON.stringify(body),
		}),
		env,
	);
	const text = await response.text();
	return { status: response.status, error: /"error":"([^"]+)"/u.exec(text)?.[1] };
}

const admin = { "X-Codemem-Coordinator-Admin": SECRET };
const invite = () =>
	call(
		INVITATIONS,
		{
			version: 1,
			group_id: "adopted",
			destination_kind: "team",
			destination_id: "team-adopted",
			intended_email: "person@example.test",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		},
		admin,
	);
const invitations = () =>
	db.prepare("SELECT COUNT(*) AS n FROM coordinator_person_invitations").get();

/** What each step of an invitation answers. 404 means that the Worker doesn't serve it. */
async function steps() {
	return {
		create: await invite(),
		waiting: await call(`${ONE}/approvals`, undefined, admin),
		review: await call(`${ONE}/invitation-a/review`, {}, admin),
		approve: await call(`${ONE}/invitation-a/approve`, {}, admin),
		status: await call("/v1/person-invitations/status", {}),
		signInAgain: await call("/v1/person-invitations/join-sign-ins", {}),
		join: await call("/v1/person-invitations/joins", {}),
	};
}

const MISSING = { status: 404, error: undefined };
const OFF = {
	create: { status: 409, error: "person_invitations_off" },
	waiting: MISSING,
	review: MISSING,
	approve: MISSING,
	status: MISSING,
	signInAgain: MISSING,
	join: MISSING,
};
const UNSIGNED = { status: 401, error: "missing_headers" };
const INCOMPLETE = { status: 400, error: "invalid_input" };
const ON = {
	create: { status: 200, error: undefined },
	waiting: UNSIGNED,
	review: UNSIGNED,
	approve: UNSIGNED,
	status: INCOMPLETE,
	signInAgain: INCOMPLETE,
	join: INCOMPLETE,
};

describe("CODEMEM_TEAM_INVITATIONS_ENABLED", () => {
	it.each([undefined, "", "false", "1", "TRUE", " true"])(
		"serves no step of a Team invitation when it is %j",
		async (value) => {
			env.CODEMEM_TEAM_INVITATIONS_ENABLED = value;

			expect(await steps()).toEqual(OFF);
			expect(invitations()).toEqual({ n: 0 });
		},
	);

	it('serves every step when it is "true"', async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";

		expect(await steps()).toEqual(ON);
		expect(invitations()).toEqual({ n: 1 });
	});

	it("applies to every step at once when it changes under a running Worker", async () => {
		expect(await steps()).toEqual(OFF);
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		expect(await steps()).toEqual(ON);
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "false";

		expect(await steps()).toEqual(OFF);
		expect((await call(`${INVITATIONS}?version=1&group_id=adopted`, undefined, admin)).status).toBe(
			200,
		);
	});

	it("creates no invitation without Google sign-in, even when it is on", async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = undefined;

		expect(await invite()).toEqual({ status: 503, error: "person_invitation_sign_in_unavailable" });
		expect(invitations()).toEqual({ n: 0 });
	});
});
