import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerExpiredInvitationTests } from "../../core/src/coordinator-expired-invitation-test-harness.js";
import {
	type Context,
	prepare,
} from "../../core/src/coordinator-first-time-invitation-plan-test-harness.js";
import { staged } from "../../core/src/coordinator-first-time-invitation-review-test-harness.js";
import {
	attempts,
	begun,
	timed,
} from "../../core/src/coordinator-first-time-invitation-start-test-harness.js";
import { later } from "../../core/src/coordinator-invitation-team-name-test-harness.js";
import type { Setup } from "../../core/src/coordinator-person-invitation-sign-in-test-harness.js";
import { D1CoordinatorStore } from "../../core/src/d1-coordinator-store.js";
import { createConfiguredCloudflareCoordinatorWorker } from "../src/index.js";
import { coordinatorDatabaseReset } from "./empty-coordinator-database.js";

const db = env.COORDINATOR_DB;
const current = [...crypto.getRandomValues(new Uint8Array(32))]
	.map((byte) => byte.toString(16).padStart(2, "0"))
	.join("");
let reset: () => Promise<void>;
beforeAll(async () => {
	reset = await coordinatorDatabaseReset(db);
});

const run = async (test: (setup: Setup) => Promise<void>) => {
	await reset();
	await test({
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: { current } }),
		query: async (sql) => (await db.prepare(sql).all()).results,
	});
};

describe("native D1 expired invitations", () => {
	registerExpiredInvitationTests(run);
});

const SIGN_IN_ON = {
	CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify({
		enabled: true,
		coordinatorId: "coordinator",
		issuer: "https://accounts.google.com",
		clientId: "fixture-client-id",
		redirectUri: "https://coordinator.example.test/auth/callback",
		revision: "a".repeat(64),
	}),
	CODEMEM_COORDINATOR_OIDC_CLIENT_SECRET: "dummy-client-secret",
	CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: "0123456789abcdef".repeat(4),
};
const off = (fields: object) => ({
	CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG: JSON.stringify({ enabled: false, ...fields }),
});

/** What the deployed Worker's scheduled handler did: its failure, if any, and its log lines. */
async function scheduled(bindings: object, database: object = db) {
	const pending: Promise<unknown>[] = [];
	const ctx = createExecutionContext();
	vi.spyOn(ctx, "waitUntil").mockImplementation((work) => void pending.push(work));
	const worker = createConfiguredCloudflareCoordinatorWorker();
	const all = { COORDINATOR_DB: database, ...bindings };
	worker.scheduled({} as ScheduledController, all as never, ctx);
	let failure: unknown = null;
	// The handler can add more work while the first is running.
	for (let index = 0; index < pending.length; index += 1)
		await pending[index]?.catch((error: unknown) => (failure = (error as Error).message));
	return failure;
}

let logged: unknown[][] = [];
beforeEach(() => {
	logged = [];
	for (const level of ["info", "warn"] as const)
		vi.spyOn(console, level).mockImplementation((...line: unknown[]) => void logged.push(line));
});
afterEach(() => vi.restoreAllMocks());

const ENDED = { outcome: "done", count: 1, more: false };
const stored = (context: Context) =>
	context.sql(`SELECT p.state, p.intended_email, p.claim_email, p.claim_subject,
	 p.claim_display_name, p.claim_device_display_name, n.team_name
	 FROM coordinator_person_invitations p LEFT JOIN coordinator_invitation_team_names n USING (invitation_id)`);
const CLEARED = {
	state: "cancelled",
	intended_email: null,
	claim_email: null,
	claim_subject: null,
	claim_display_name: null,
	claim_device_display_name: null,
	team_name: null,
};

/** An approved first-time invitation whose time is up when `use` runs. */
const expired = (use: (context: Context) => Promise<void>) =>
	run(async (setup) => {
		const context = await prepare(setup);
		await staged(context);
		expect((await stored(context))[0]?.intended_email).toContain("@");
		await later(() => use(context));
	});

describe("the scheduled handler on native D1", () => {
	it.each([
		["sign-in on", SIGN_IN_ON, { outcome: "done", count: expect.any(Number), more: false }],
		["sign-in off", off({ coordinatorId: "coordinator" }), { outcome: "done", count: 0, more: false }],
		["sign-in off and no coordinator ID", off({}), { outcome: "off" }],
		["no sign-in settings", {}, { outcome: "off" }],
	])("clears an expired invitation with %s, and logs only words and counts", (_name, bindings, signIn) =>
		expired(async (context) => {
			expect(await scheduled(bindings)).toBeNull();
			expect(await stored(context)).toEqual([CLEARED]);
			expect(logged).toEqual([["coordinator_cleanup", { signIn, invitations: ENDED }]]);
		}),
	);

	it("deletes an old sign-in attempt while its expired invitation can still prove what it is", () =>
		timed(run, async (session) => {
			await begun(session);
			expect(await attempts(session.context)).toHaveLength(1);
			vi.setSystemTime(Date.now() + 31 * 24 * 3_600_000);
			expect(await scheduled(SIGN_IN_ON)).toBeNull();
			expect(await attempts(session.context)).toEqual([]);
			expect(await stored(session.context)).toEqual([CLEARED]);
		}));

	it("clears expired invitations although the sign-in settings are broken, and fails the run", () =>
		expired(async (context) => {
			const broken = { ...SIGN_IN_ON, CODEMEM_COORDINATOR_BROWSER_CSRF_KEY: "private-value" };
			expect(await scheduled(broken)).toBe("coordinator_cleanup_failed");
			expect(await stored(context)).toEqual([CLEARED]);
			const signIn = { outcome: "failed", step: "settings" };
			expect(logged).toEqual([["coordinator_cleanup_failed", { signIn, invitations: ENDED }]]);
		}));

	it.each([
		["sign-in cleanup", "DELETE FROM coordinator_auth_sessions", "signIn", "signin_sessions"],
		["invitation cleanup", "SET state = 'cancelled'", "invitations", "expired_invitations"],
	])("runs the other part when the %s fails, and names only the step", (_name, text, part, step) =>
		expired(async (context) => {
			const failing = {
				prepare: (sql: string) => {
					if (sql.includes(text)) throw new Error("private cause person@example.test");
					return db.prepare(sql);
				},
				batch: db.batch.bind(db),
			};
			expect(await scheduled(SIGN_IN_ON, failing)).toBe("coordinator_cleanup_failed");
			expect(logged).toMatchObject([
				["coordinator_cleanup_failed", { [part]: { outcome: "failed", step } }],
			]);
			expect(JSON.stringify(logged)).not.toContain("private");
			expect((await stored(context))[0]?.state).toBe(
				part === "signIn" ? "cancelled" : "claimed",
			);
		}),
	);
});
