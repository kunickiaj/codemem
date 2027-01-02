import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	connectCoordinator,
	coordinatorCommitSpaceAudienceWithProjectsAction,
	coordinatorListPersonInvitationsAction,
	coordinatorListWaitingApprovalsAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	type InvitePayload,
	type RecipientReviewedIntentV1,
	recipientReviewedIntentDigest,
} from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adoptedCoordinator } from "../../core/src/adopted-coordinator-test-fixture.js";
import { sqliteD1 } from "../../core/src/coordinator-auth-store-test-fixtures.js";
import { deviceKey } from "../../core/src/coordinator-device-headless-link-test-fixtures.js";
import {
	PERSON_CLAIM,
	PERSON_INVITATION_SEED,
} from "../../core/src/coordinator-person-invitation-schema-test-harness.js";
import {
	coordinatorPreviewTeamMemberRemovalAction,
	coordinatorRecordTeamMemberRemovalAction,
} from "../../core/src/coordinator-team-member-removal-admin-client.js";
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
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	db.close();
});

const send = (path: string, body?: object, headers: Record<string, string> = {}) =>
	worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method: body ? "POST" : "GET",
			headers: { "CF-Connecting-IP": "192.0.2.1", ...headers },
			body: body && JSON.stringify(body),
		}),
		env,
	);

async function call(...request: Parameters<typeof send>) {
	const response = await send(...request);
	const text = await response.text();
	return { status: response.status, error: /"error":"([^"]+)"/u.exec(text)?.[1] };
}

/** Lets a device's own client functions ask the Worker. */
const answerClients = () =>
	vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
		worker.fetch(new Request(url, init), env),
	);

const admin = { "X-Codemem-Coordinator-Admin": SECRET };
const invite = (destination_kind = "team", destination_id = "team-adopted") =>
	call(
		INVITATIONS,
		{
			version: 1,
			group_id: "adopted",
			destination_kind,
			destination_id,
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
		signIn: await call("/v1/person-invitations/sign-ins", {}),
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
	signIn: MISSING,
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
	signIn: INCOMPLETE,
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
	});

	it("creates no invitation without Google sign-in, even when it is on", async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = undefined;

		expect(await invite()).toEqual({ status: 503, error: "person_invitation_sign_in_unavailable" });
		expect(invitations()).toEqual({ n: 0 });
	});
});

describe("Team invitations with no Google sign-in", () => {
	let directory: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "codemem-team-invitations-no-sign-in-"));
		vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	// The Team screen offers email invitations only where this list can be read.
	it("refuses the list of waiting approvals, and still lists the invitations", async () => {
		const group = await adoptedCoordinator({
			directory,
			groupId: "group-a",
			deviceIds: ["phone"],
			spaces: { work: ["phone"] },
		});
		env.COORDINATOR_DB = sqliteD1(group.db);
		env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET = group.target.adminSecret;
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		env.CODEMEM_COORDINATOR_BROWSER_AUTH_CONFIG = undefined;
		answerClients();
		const target = { ...group.target, remoteUrl: ORIGIN };
		const named = { groupId: "group-a" };

		await expect(coordinatorListWaitingApprovalsAction(target, named)).rejects.toMatchObject({
			code: "person_invitation_sign_in_unavailable",
		});
		await expect(coordinatorListPersonInvitationsAction(target, named)).resolves.toEqual([]);
	});
});

describe("open Team invitations after CODEMEM_TEAM_INVITATIONS_ENABLED is turned off", () => {
	const row = () =>
		db
			.prepare("SELECT state, intended_email, claim_email FROM coordinator_person_invitations")
			.get();
	const ENDED = { state: "cancelled", intended_email: null, claim_email: null };

	beforeEach(async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		expect((await invite()).status).toBe(200);
		delete env.CODEMEM_TEAM_INVITATIONS_ENABLED;
	});

	it("are listed, and an admin can cancel them", async () => {
		const listed = await send(`${INVITATIONS}?version=1&group_id=adopted`, undefined, admin);
		const { items } = (await listed.json()) as { items: { invitation_id: string }[] };
		expect(items).toHaveLength(1);

		const cancelled = await call(
			`${INVITATIONS}/cancel`,
			{ version: 1, group_id: "adopted", invitation_id: items[0]?.invitation_id },
			admin,
		);

		expect(cancelled.status).toBe(200);
		expect(row()).toEqual(ENDED);
	});

	it("are cancelled when their person is removed from a Team", async () => {
		const claim = Object.entries(PERSON_CLAIM);
		db.prepare(
			`UPDATE coordinator_person_invitations SET ${claim.map(([name]) => `${name} = ?`).join(", ")}`,
		).run(...claim.map(([, value]) => value));
		const person = { groupId: "adopted", teamId: "team-adopted", identityId: "identity" };
		answerClients();
		const target = { remoteUrl: ORIGIN, adminSecret: SECRET };

		const preview = await coordinatorPreviewTeamMemberRemovalAction(target, person);
		const removed = await coordinatorRecordTeamMemberRemovalAction(target, {
			...person,
			removedByDeviceId: null,
			digest: preview.digest ?? undefined,
		});

		expect(removed.status).toBe("created");
		expect(row()).toEqual(ENDED);
	});

	it("end in the scheduled cleanup once their time is up", async () => {
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
		const pending: Promise<unknown>[] = [];
		worker.scheduled({} as ScheduledController, env, {
			waitUntil: (work: Promise<unknown>) => pending.push(work),
		} as ExecutionContext);
		for (let index = 0; index < pending.length; index += 1) await pending[index];

		expect(row()).toEqual(ENDED);
	});
});

const inviteToSpace = () => invite("space", "space-active");
const SPACE_OFF = { status: 409, error: "person_invitations_off" };

/** What the Worker answers an invited person's device about the one Space invitation. */
async function deviceSteps() {
	const row = db.prepare("SELECT invitation_id AS id FROM coordinator_person_invitations").get();
	const signed = { version: 1, timestamp_ms: Date.now(), signature: "x" };
	const named = { ...signed, invitation_id: (row as { id: string }).id };
	const signIn = {
		...named,
		runtime_verifier_hash: "a",
		browser_start_hash: "a",
		loopback_redirect: "a",
	};
	const join = { ...named, attempt_id: "a", runtime_verifier: "a", completion_secret: "a" };
	return {
		signInAgain: await call("/v1/person-invitations/join-sign-ins", signIn),
		join: await call("/v1/person-invitations/joins", join),
	};
}

const REFUSED = { status: 404, error: "invitation_unavailable" };

describe("CODEMEM_SPACE_INVITATIONS_ENABLED", () => {
	it.each([undefined, "", "false", "1", "TRUE", " true"])(
		"creates no Space invitation when it is %j, with Team invitations on",
		async (value) => {
			env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
			env.CODEMEM_SPACE_INVITATIONS_ENABLED = value;

			expect(await inviteToSpace()).toEqual(SPACE_OFF);
			expect(invitations()).toEqual({ n: 0 });
			expect((await invite()).status).toBe(200);
		},
	);

	it.each([undefined, "false"])(
		"creates none while Team invitations are %j, whatever it says",
		async (team) => {
			env.CODEMEM_TEAM_INVITATIONS_ENABLED = team;
			env.CODEMEM_SPACE_INVITATIONS_ENABLED = "true";

			expect(await inviteToSpace()).toEqual(SPACE_OFF);
			expect(invitations()).toEqual({ n: 0 });
		},
	);

	it("applies to every step when it changes under a running Worker", async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		expect(await inviteToSpace()).toEqual(SPACE_OFF);
		env.CODEMEM_SPACE_INVITATIONS_ENABLED = "true";
		expect((await inviteToSpace()).status).toBe(200);
		expect(await deviceSteps()).toEqual({ signInAgain: REFUSED, join: REFUSED });
		env.CODEMEM_SPACE_INVITATIONS_ENABLED = "yes";

		expect(await inviteToSpace()).toEqual(SPACE_OFF);
		// Neither request proves anything, so neither tells that the invitation is a Space one.
		expect(await deviceSteps()).toEqual({ signInAgain: REFUSED, join: REFUSED });
	});

	it("leaves open Space invitations to end in the scheduled cleanup once it is off", async () => {
		env.CODEMEM_TEAM_INVITATIONS_ENABLED = "true";
		env.CODEMEM_SPACE_INVITATIONS_ENABLED = "true";
		expect((await inviteToSpace()).status).toBe(200);
		delete env.CODEMEM_SPACE_INVITATIONS_ENABLED;
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
		const pending: Promise<unknown>[] = [];
		worker.scheduled({} as ScheduledController, env, {
			waitUntil: (work: Promise<unknown>) => pending.push(work),
		} as ExecutionContext);
		for (let index = 0; index < pending.length; index += 1) await pending[index];

		expect(db.prepare("SELECT state FROM coordinator_person_invitations").get()).toEqual({
			state: "cancelled",
		});
	});
});

describe.each([undefined, "true"])(
	"what CODEMEM_TEAM_INVITATIONS_ENABLED=%j leaves as it is",
	(value) => {
		let directory: string;
		let group: Awaited<ReturnType<typeof adoptedCoordinator>>;

		beforeEach(async () => {
			directory = mkdtempSync(join(tmpdir(), "codemem-team-invitations-setting-"));
			vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
			group = await adoptedCoordinator({
				directory,
				groupId: "group-a",
				deviceIds: ["phone", "tablet"],
				spaces: { work: ["phone", "tablet"] },
			});
			env.COORDINATOR_DB = sqliteD1(group.db);
			env.CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET = group.target.adminSecret;
			env.CODEMEM_TEAM_INVITATIONS_ENABLED = value;
			answerClients();
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		});

		it("saves who can use a Space", async () => {
			const target = { ...group.target, remoteUrl: ORIGIN };
			const space = { groupId: "group-a", scopeId: "work" };
			const { entries, revision } = await coordinatorReadSpaceAudienceAction(target, space);
			const edit = { ...space, revision, entries: entries.slice(0, 1) };
			const { digest, projects } = await coordinatorPreviewSpaceAudienceAction(target, edit);

			await coordinatorCommitSpaceAudienceWithProjectsAction(target, {
				...edit,
				digest,
				adminDevicesUpgraded: true,
				reviewedProjects: projects ?? [],
			});

			expect(group.membersOf("work")).toEqual(["phone"]);
		});

		it("lets somebody join with an older Team link", async () => {
			group.db.prepare("INSERT INTO groups (group_id, created_at) VALUES ('open', 'then')").run();
			const reviewed_intent: RecipientReviewedIntentV1 = {
				version: 1,
				journey: "team",
				team: { teamId: "older-team", displayName: "Product", futureProjectsInherit: true },
				projects: [],
				excludedProjects: [],
			};
			const link = {
				group_id: "open",
				policy: "auto_admit",
				expires_at: "2099-01-01T00:00:00Z",
				coordinator_url: ORIGIN,
				invite_kind: "team_member",
				policy_team_id: "older-team",
				reviewed_preview_digest: await recipientReviewedIntentDigest(reviewed_intent),
				reviewed_intent,
			};
			const created = await send("/v1/admin/invites", link, {
				"X-Codemem-Coordinator-Admin": group.target.adminSecret,
			});
			const { payload } = (await created.json()) as { payload: InvitePayload };
			const { deviceId, publicKey, fingerprint } = deviceKey("new-laptop");

			const joined = await send("/v1/join", {
				token: payload.token,
				invite_kind: "team_member",
				identity_id: payload.assigned_identity_id,
				device_id: deviceId,
				public_key: publicKey,
				fingerprint,
			});

			expect(await joined.json()).toMatchObject({ ok: true, status: "accepted" });
			expect(
				group.db.prepare("SELECT device_id FROM enrolled_devices WHERE group_id = 'open'").all(),
			).toEqual([{ device_id: "new-laptop" }]);
		});
	},
);
