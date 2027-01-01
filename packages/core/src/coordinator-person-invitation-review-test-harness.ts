/**
 * The admin's review and approval routes for invited people, on both coordinator stores, with
 * really signed requests. Each case runs on an empty database: `run` gives it one.
 */
import { expect, it, vi } from "vitest";
import { createCoordinatorApp } from "./coordinator-api.js";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { confirmed } from "./coordinator-first-time-invitation-completion-test-harness.js";
import {
	prepare as prepareFirstTime,
	TEAM_NAME,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	everythingElse,
	hooked,
	listed,
	read,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	attempts,
	begun,
	session,
} from "./coordinator-first-time-invitation-start-test-harness.js";
import { personSignInApp } from "./coordinator-person-invitation-app-test-harness.js";
import { personInvitationReviewOperations } from "./coordinator-person-invitation-review.js";
import {
	admin as adminRequest,
	type Device,
	newDevice,
	removeWithoutCancelling,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import { personSpaceApprovalOperations } from "./coordinator-person-invitation-space-approval.js";
import { personTeamApprovalOperations } from "./coordinator-person-invitation-team-approval.js";
import {
	ENDED,
	enroll,
	prepare as prepareKnown,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import { buildCanonicalRequest, SIGNATURE_VERSION } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
type Json = Record<string, unknown>;
type App = Pick<Awaited<ReturnType<typeof personSignInApp>>, "app" | "secret">;
type FirstTimeContext = Awaited<ReturnType<typeof prepareFirstTime>>;
type Context = Pick<FirstTimeContext, "setup" | "t" | "id" | "admin" | "claimant" | "sql">;

const PEOPLE = ["known", "first_time"] as const;
type Person = (typeof PEOPLE)[number];
const TEAM = "team-adopted";
const SPACE = "space-active";
const pathOf = (group: string) => `/v1/admin/groups/${group}/person-invitations`;

interface Sending {
	readonly device?: Device;
	/** The device that the request names, when another one signs it. */
	readonly as?: string;
	readonly secret?: string;
	readonly signedBody?: string;
}

/** Sends one signed request. Every refusal has to hold only a reason and its text. */
async function sendTo(
	{ app, secret }: App,
	device: Device,
	[path, body]: readonly [string, object?],
	sending: Sending = {},
) {
	const method = body ? "POST" : "GET";
	const text = body ? JSON.stringify(body) : "";
	const timestamp = String(Math.floor(Date.now() / 1000));
	const nonce = crypto.randomUUID();
	const bytes = Buffer.from(sending.signedBody ?? text);
	const canonical = buildCanonicalRequest(method, path, timestamp, nonce, bytes);
	const signature = Buffer.from(device.sign(canonical), "base64url").toString("base64");
	const response = await app.request(path, {
		method,
		headers: {
			"X-Codemem-Coordinator-Admin": sending.secret ?? secret,
			"X-Opencode-Device": sending.as ?? device.id,
			"X-Opencode-Timestamp": timestamp,
			"X-Opencode-Nonce": nonce,
			"X-Opencode-Signature": `${SIGNATURE_VERSION}:${signature}`,
		},
		...(body && { body: text }),
	});
	const answer = (await response.json().catch(() => ({}))) as Json;
	if (response.status === 200) expect(answer).toMatchObject({ version: 1, request_nonce: nonce });
	else
		expect(Object.keys(answer).filter((key) => key !== "error" && key !== "message")).toEqual([]);
	return { status: response.status, body: answer };
}

/** The admin's side of one waiting invitation. */
export async function adminOf(context: Context, app?: App, destination?: object) {
	const { setup, id, admin } = context;
	const served = app ?? (await personSignInApp(setup.storeFactory, { reviews: true }));
	const named = destination ?? { version: 1, team_id: TEAM, team_name: TEAM_NAME };
	const P = pathOf("adopted");
	const send = (path: string, body?: object, sending?: Sending) =>
		sendTo(served, sending?.device ?? admin, [path, body], sending);
	const review = (body: object = {}, sending?: Sending) =>
		send(`${P}/${id}/review`, { ...named, ...body }, sending);
	const shown = async (sending?: Sending) => {
		const { status, body } = await review({}, sending);
		expect([status, body.error]).toEqual([200, undefined]);
		return body;
	};
	/** Approves what `seen` showed, as the viewer does. */
	const approve = (seen: Json, body: object = {}, sending?: Sending) => {
		const replaces = (seen.approval as Json | null)?.approval_id ?? null;
		const approval = { ...named, digest: seen.digest, replaces, admin_devices_upgraded: true };
		return send(`${P}/${id}/approve`, { ...approval, ...body }, sending);
	};
	const waiting = async () => (await send(`${P}/approvals`)).body.items;
	return { served, send, review, shown, approve, waiting };
}

const prepared = (person: Person, setup: Setup): Promise<Context> =>
	person === "known" ? prepareKnown(setup) : prepareFirstTime(setup);

const secondAdmin = (setup: Setup) => enroll(setup, "device-admin-2", null);

/** Every row that isn't part of a saved review. A signed request leaves its nonce. */
const withoutReviews = async (context: Context) => ({
	...(await everythingElse(context as never)),
	request_nonces: null,
});

const everything = async (context: Context) => ({
	...(await withoutReviews(context)),
	reviews: await context.sql("SELECT * FROM coordinator_invitation_link_reviews"),
});

const members = async ({ sql }: Context) =>
	(
		await sql(
			"SELECT device_id FROM coordinator_scope_memberships WHERE status = 'active' ORDER BY device_id",
		)
	).map(({ device_id }) => device_id);

function registerReview(run: Run) {
	it.each(PEOPLE)("shows who waits and what approving gives, and writes nothing (%s)", (person) =>
		run(async (setup) => {
			const context = await prepared(person, setup);
			const { shown } = await adminOf(context);
			const before = await everything(context);
			const seen = await shown();
			expect(seen).toMatchObject({
				invitation_id: context.id,
				person,
				device: { name: "Laptop", short_key: expect.any(String) },
				group_id: "adopted",
				team_id: TEAM,
				team_name: TEAM_NAME,
				approval: null,
				current_scopes: [],
				added_identity_ids: [seen.identity_id],
				projects: [{ scope_id: SPACE, projects: [] }],
				needs_upgrade_confirmation: true,
			});
			const [scope] = seen.scopes as { scope_id: string; gains: string[] }[];
			expect(scope).toMatchObject({ scope_id: SPACE, loses: [], unchanged: ["device-other"] });
			expect(scope?.gains).toContain("device-claimant");
			expect(JSON.stringify(seen)).not.toMatch(/guards|subject-|example\.test|ssh-ed25519/u);
			expect(await everything(context)).toEqual(before);
		}),
	);

	it.each(PEOPLE)("approves only what the review showed (%s)", (person) =>
		run(async (setup) => {
			const context = await prepared(person, setup);
			const { shown, approve } = await adminOf(context);
			const seen = await shown();
			expect(await approve(seen, { admin_devices_upgraded: false })).toMatchObject({
				status: 409,
				body: { error: "upgrade_confirmation_required", message: expect.any(String) },
			});
			const changes = [
				`INSERT INTO coordinator_project_spaces
				 VALUES ('adopted', 'project', '${SPACE}', '[]', 1, '2026-01-01T00:00:00.000Z')`,
				"DELETE FROM coordinator_space_audience_entries",
			];
			for (const change of changes) {
				const seen = await shown();
				await context.sql(change);
				expect(await approve(seen)).toMatchObject({
					status: 409,
					body: { error: "approval_plan_changed", message: expect.any(String) },
				});
			}
			expect(await members(context)).toEqual(["device-other"]);
			expect(await listed(context as never)).toMatchObject({ state: "claimed" });
		}),
	);
}

function registerKnown(run: Run) {
	it("puts a known person on the Team, and a repeat changes nothing", () =>
		run(async (setup) => {
			const context = await prepareKnown(setup);
			const { shown, approve, review, waiting } = await adminOf(context);
			const seen = await shown();
			expect(await approve(seen, { replaces: "other" })).toMatchObject({
				status: 409,
				body: { error: "review_changed" },
			});
			expect(await approve(seen)).toMatchObject({
				status: 200,
				body: { result: "added", identity_id: seen.identity_id, commit_id: expect.any(String) },
			});
			expect(await members(context)).toEqual(["device-claimant", "device-other", "device-second"]);
			const before = await everything(context);
			const done = { status: 409, body: { error: "invitation_approved" } };
			expect(await approve(seen)).toMatchObject(done);
			expect(await review()).toMatchObject(done);
			expect(await waiting()).toEqual([]);
			expect(await everything(context)).toEqual(before);
		}));
}

function registerFirstTime(run: Run) {
	it("lets a first-time person sign in again, and a repeat answers the same approval", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve, waiting } = await adminOf(context);
			const seen = await shown();
			const before = await withoutReviews(context);
			const first = await approve(seen);
			const { approval_id, expires_at } = first.body;
			expect(first).toMatchObject({ status: 200, body: { result: "waiting_for_sign_in" } });
			expect((await approve(seen)).body).toMatchObject({ approval_id, expires_at });
			expect(await withoutReviews(context)).toEqual(before);
			expect(await members(context)).toEqual(["device-other"]);

			expect(await read(context)).toMatchObject({ kind: "current", approvalId: approval_id });
			const approval = { approval_id, approved_by_device_id: "device-admin" };
			expect(await waiting()).toEqual([
				{ invitation_id: context.id, ...approval, approved_at: expect.any(String), expires_at },
			]);
			expect((await shown()).approval).toMatchObject({ ...approval, needs_approval_again: false });
		}));

	it("replaces an approval only for an admin who saw it", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve } = await adminOf(context);
			const device = await secondAdmin(setup);
			const unseen = await shown();
			const { approval_id } = (await approve(unseen)).body;
			expect(await approve(unseen, {}, { device })).toMatchObject({
				status: 409,
				body: { error: "review_changed", message: expect.any(String) },
			});
			await context.sql("UPDATE enrolled_devices SET enabled = 0 WHERE device_id = 'device-admin'");
			const seen = await shown({ device });
			expect(seen.approval).toMatchObject({ approval_id, needs_approval_again: true });
			const again = await approve(seen, {}, { device });
			expect(again).toMatchObject({ status: 200, body: { result: "waiting_for_sign_in" } });
			expect(again.body.approval_id).not.toBe(approval_id);
			expect((await shown({ device })).approval).toMatchObject({
				approved_by_device_id: device.id,
				needs_approval_again: false,
			});
		}));
}

/** Approves what `seen` showed, while `beforeSave` happens just before the write. */
const racing = (context: FirstTimeContext, seen: Json, beforeSave: () => Promise<unknown>) =>
	withPrivateStorage(context, (backend, invitations, options) => {
		const store = {
			personInvitations: invitations,
			personTeamApprovals: personTeamApprovalOperations(backend, invitations, options),
			personSpaceApprovals: personSpaceApprovalOperations(backend, invitations, options),
		};
		const operations = hooked(backend, { beforeSave });
		const reviews = personInvitationReviewOperations(operations, store, options);
		const request = { ...context.request, replaces: null, adminDevicesUpgraded: true };
		return reviews.approve({ ...request, digest: String(seen.digest) });
	});

function registerRepeats(run: Run) {
	it("keeps a current approval, and the sign-in that was started with it", () =>
		session(run, async (s) => {
			const { context } = s;
			const { shown, approve } = await adminOf(context);
			await begun(s);
			const device = await secondAdmin(context.setup);
			const seen = await shown();
			const { approval_id } = seen.approval as Json;
			const before = await everything(context);
			for (const sending of [{}, { device }])
				expect(await approve(seen, {}, sending)).toMatchObject({
					status: 200,
					body: { result: "waiting_for_sign_in", approval_id },
				});
			expect(await everything(context)).toEqual(before);
			expect(await attempts(context)).toMatchObject([{ state: "pending" }]);
		}));

	it("answers the same approval when two sendings of one request meet", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve } = await adminOf(context);
			const seen = await shown();
			let first: Json = {};
			const result = await racing(context, seen, async () => {
				first = (await approve(seen)).body;
			});
			expect(first.approval_id).toEqual(expect.any(String));
			expect(result).toMatchObject({
				kind: "waiting_for_sign_in",
				approvalId: first.approval_id,
			});
		}));

	it("doesn't take another approval of the same device for a repeat", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve } = await adminOf(context);
			const seen = await shown();
			// The same admin reviews a changed Team elsewhere.
			const result = await racing(context, seen, async () => {
				await context.sql("DELETE FROM coordinator_space_audience_entries");
				await approve(await shown());
			});
			expect(result).toMatchObject({ kind: "refused", reason: "review_changed" });
		}));

	it("doesn't repeat an approval that this device made with another key", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve } = await adminOf(context);
			const seen = await shown();
			await approve(seen);
			const device = newDevice("device-admin");
			await context.sql(`UPDATE enrolled_devices SET public_key = '${device.publicKey}',
			 key_id = '${await ed25519KeyId(device.publicKey)}',
			 fingerprint = '${fingerprintPublicKey(device.publicKey)}' WHERE device_id = 'device-admin'`);
			expect(await approve(seen, {}, { device })).toMatchObject({
				status: 409,
				body: { error: "review_changed" },
			});
		}));
}

function registerJoined(run: Run) {
	it("says that the person was added once they joined", () =>
		session(run, async (s) => {
			const { complete, request } = await confirmed(s);
			const { review, waiting } = await adminOf(s.context);
			expect(await waiting()).toHaveLength(1);
			expect(await complete(request)).toMatchObject({ kind: "joined" });
			expect(await waiting()).toEqual([]);
			expect(await review()).toMatchObject({ status: 409, body: { error: "invitation_approved" } });
		}));
}

function registerCallers(run: Run) {
	it("serves only an admin who signs with a device of the group", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve, review, send } = await adminOf(context);
			const seen = await shown();
			const before = await everything(context);
			const stranger = newDevice("device-stranger");
			const refused: Sending[] = [
				{ secret: "wrong" },
				{ device: stranger },
				{ device: stranger, as: "device-admin" },
				{ signedBody: "{}" },
			];
			for (const sending of refused) {
				const answers = [
					await review({}, sending),
					await approve(seen, {}, sending),
					await send(`${pathOf("adopted")}/approvals`, undefined, sending),
				];
				const statuses = answers.map(({ status }) => status);
				expect(statuses.every((status) => status === 401 || status === 403)).toBe(true);
			}
			expect(await everything(context)).toEqual(before);
		}));

	it("finds no invitation through another group or Team", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve, review, send } = await adminOf(context);
			const seen = await shown();
			await approve(seen);
			const { id: deviceId, publicKey } = context.admin;
			const store = setup.storeFactory();
			const fingerprint = fingerprintPublicKey(publicKey);
			await store.enrollDevice("open", { deviceId, publicKey, fingerprint });
			await store.close();
			const nothing = {
				status: 409,
				body: {
					error: "claim_not_approvable",
					message: "This invitation isn't waiting for approval.",
				},
			};
			expect(await review({ team_id: "team-unrostered" })).toEqual(nothing);
			expect(await approve(seen, { team_id: "team-unrostered" })).toEqual(nothing);
			const other = pathOf("open");
			const team = { version: 1, team_id: TEAM, team_name: TEAM_NAME };
			expect(await send(`${other}/${context.id}/review`, team)).toEqual(nothing);
			expect((await send(`${other}/approvals`)).body.items).toEqual([]);
		}));
}

function registerRequests(run: Run) {
	it("refuses a request of another form or version", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve, review } = await adminOf(context);
			const seen = await shown();
			const invalid = { status: 400, body: { error: "invalid_input" } };
			for (const body of [{ team_id: " " }, { team_name: 1 }, { more: 1 }, { team_id: null }])
				expect(await review(body)).toMatchObject(invalid);
			for (const body of [
				{ digest: 1 },
				{ replaces: undefined },
				{ admin_devices_upgraded: "true" },
				{ more: 1 },
			])
				expect(await approve(seen, body)).toMatchObject(invalid);
			expect(await review({ version: 2 })).toMatchObject({
				status: 400,
				body: { error: "unsupported_version" },
			});
			expect(await review({ team_name: null })).toMatchObject({
				status: 409,
				body: { error: "team_name_missing", message: expect.any(String) },
			});
		}));

	it("isn't there unless it is turned on, and needs Google sign-in", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const off = await adminOf(context, await personSignInApp(setup.storeFactory));
			expect((await off.review()).status).toBe(404);
			expect((await off.approve({ digest: "a" })).status).toBe(404);
			expect((await off.send(`${pathOf("adopted")}/approvals`)).status).toBe(404);

			const secret = crypto.randomUUID();
			const app = createCoordinatorApp({
				storeFactory: setup.storeFactory,
				personInvitationReviews: true,
				runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
				requestVerifier: async () => true,
			});
			const withoutSignIn = await adminOf(context, { app, secret });
			expect(await withoutSignIn.review()).toMatchObject({
				status: 503,
				body: { error: "person_invitation_sign_in_unavailable" },
			});
		}));
}

function registerEnded(run: Run) {
	it.each(PEOPLE)("says what to do about an invitation that ended (%s)", (person) =>
		run(async (setup) => {
			const context = await prepared(person, setup);
			const { shown, approve, review } = await adminOf(context);
			const seen = await shown();
			await adminRequest(context.t, "/cancel", { invitation_id: context.id });
			const { reason: error, message } = ENDED;
			const ended = { status: 409, body: { error, message } };
			expect(await review()).toEqual(ended);
			expect(await approve(seen)).toEqual(ended);
		}),
	);

	it("stops listing an approval once its invitation is cancelled or expires", () =>
		run(async (setup) => {
			const context = await prepareFirstTime(setup);
			const { shown, approve, waiting } = await adminOf(context);
			const { expires_at } = (await approve(await shown())).body;
			vi.useFakeTimers({ toFake: ["Date"], now: new Date(String(expires_at)) });
			try {
				expect(await waiting()).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
			expect(await waiting()).toHaveLength(1);
			await adminRequest(context.t, "/cancel", { invitation_id: context.id });
			expect(await waiting()).toEqual([]);
		}));

	it("says that someone was removed without naming anyone", () =>
		run(async (setup) => {
			const context = await prepareKnown(setup);
			const { review } = await adminOf(context);
			const removed = { groupId: "adopted", teamId: TEAM, identityId: "identity-normal" };
			await removeWithoutCancelling(setup, removed);
			const { status, body } = await review();
			expect([status, typeof body.message]).toEqual([409, "string"]);
			expect(JSON.stringify(body)).not.toMatch(/identity-|team-|space-|device-/u);
		}));
}

export function registerPersonInvitationReviewTests(run: Run) {
	registerReview(run);
	registerKnown(run);
	registerFirstTime(run);
	registerRepeats(run);
	registerJoined(run);
	registerCallers(run);
	registerRequests(run);
	registerEnded(run);
}
