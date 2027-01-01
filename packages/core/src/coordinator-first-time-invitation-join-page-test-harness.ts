/** What the "Join {Team}" pages say for each kind of approved plan, on both coordinator stores. */
import { expect, it } from "vitest";
import {
	type CapturePage,
	confirming,
	expectGeneric,
	form,
	returned,
	toProvider,
	verified,
	type Web,
	webFor,
} from "./coordinator-first-time-invitation-browser-test-harness.js";
import {
	type Context,
	prepare,
	TEAM_NAME,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { cancel, shrink } from "./coordinator-first-time-invitation-review-test-harness.js";
import {
	attempts,
	begun,
	ORIGIN,
	type Run,
	type Session,
	STORE_CONFIG,
	session,
	withStart,
} from "./coordinator-first-time-invitation-start-test-harness.js";

/** Only devices that an admin reviewed get anything from the Team. */
async function reviewedDevicesOnly(context: Context) {
	await context.sql("UPDATE coordinator_teams SET device_mode = 'reviewed_allowlist'");
	await context.sql(`INSERT INTO coordinator_team_device_choices
	 SELECT 'team-adopted', device_id, 'binding-device-other', fingerprint, 'included'
	 FROM enrolled_devices WHERE device_id = 'device-other'`);
}

/** What a person can read: no markup, style or hidden field. */
const textOf = (html: string) =>
	html
		.replace(/<style>.*?<\/style>/gsu, "")
		.replace(/<\/?bdi>|[\u2068\u2069]/gu, "")
		.replace(/<[^>]+>/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();

const INTERNAL = /identity|group|device-claimant|subject-|invite-link|adopted|space-/iu;

/** Two Spaces of the Team, one of which refuses this device. */
async function oneSpaceRefuses(context: Context) {
	await context.sql(`INSERT INTO coordinator_scopes (scope_id, label, group_id, coordinator_id,
	 created_at, updated_at) SELECT 'space-refusing', 'Refusing', group_id, coordinator_id,
	 created_at, updated_at FROM coordinator_scopes WHERE scope_id = 'space-active'`);
	await context.sql(`INSERT INTO coordinator_managed_scopes
	 (scope_id, coordinator_id, group_id, revision)
	 VALUES ('space-refusing', 'coordinator', 'adopted', 1)`);
	await context.sql(`INSERT INTO coordinator_scope_memberships
	 (scope_id, device_id, status, membership_epoch, coordinator_id, group_id, updated_at)
	 SELECT 'space-refusing', device_id, status, membership_epoch, coordinator_id, group_id,
	 updated_at FROM coordinator_scope_memberships
	 WHERE scope_id = 'space-active' AND device_id = 'device-other'`);
	await context.sql(`INSERT INTO coordinator_space_audience_entries
	 VALUES ('space-refusing', 'team', 'team-adopted', NULL, NULL)`);
	await context.sql(`INSERT INTO coordinator_space_device_denials
	 VALUES ('space-refusing', 'device-claimant', 'review', 'admin', 'then')`);
}

export const PLANS: [string, string, (context: Context) => Promise<unknown>][] = [
	["sync", "Memories shared with the Team will sync to this device.", async () => {}],
	[
		"waiting",
		"An admin still has to add this device before it gets the Team’s memories.",
		reviewedDevicesOnly,
	],
	[
		"some-spaces",
		"This device can sync memories from some of the Team’s Spaces, but not all of them.",
		oneSpaceRefuses,
	],
	["nothing-shared", "The Team doesn’t share any memories yet.", shrink],
	[
		"nothing-shared-reviewed",
		"An admin still has to add this device before it gets the Team’s memories.",
		async (context) => {
			await shrink(context);
			await reviewedDevicesOnly(context);
		},
	],
];

/** A session whose plan is approved after `change`. */
export const approvedAfter = (
	run: Run,
	change: (context: Context) => Promise<unknown>,
	use: (s: Session, web: Web) => Promise<void>,
) =>
	session(
		run,
		async (s) => {
			await change(s.context);
			await s.stage();
			await use(s, await webFor(s));
		},
		{ approve: false },
	);

function registerPlans(run: Run, capture?: CapturePage) {
	it.each(PLANS)("says what joining gives this device: %s", (name, memories, change) =>
		approvedAfter(run, change, async (s, web) => {
			const { pending, consent, csrf } = await verified(s, web);
			await capture?.(`join-${name}`, consent.body);
			const text = textOf(consent.body);
			expect(text).toContain(
				`Joining adds you to ${TEAM_NAME} and links this device to your account. ${memories}`,
			);
			expect(text).toContain("person@example.test");
			expect(text).toContain("Device name Laptop");
			expect(text).toMatch(/Device key SHA256:[0-9a-f]{8}\.\.\.[0-9a-f]{8} /u);
			expect(text).toMatch(new RegExp(`Join ${TEAM_NAME} Cancel$`, "u"));
			expect(text).toContain(`Join ${TEAM_NAME} An admin approved your invitation to this Team.`);
			expect(consent.body).toContain(`<title>Join \u2068${TEAM_NAME}\u2069 · Codemem</title>`);
			expect(text).not.toMatch(INTERNAL);

			const { response, outcome } = await confirming(web, pending, csrf);
			expect(outcome).toBe("link_confirmed");
			const finishing = await response.text();
			await capture?.(`finishing-${name}`, finishing);
			expect(textOf(finishing)).toContain(
				`You join ${TEAM_NAME} when codemem finishes on this device. ${memories}`,
			);
			expect(textOf(finishing)).not.toMatch(INTERNAL);
			const says = [consent.body, finishing].map((page) => page.includes("will sync"));
			expect(says).toEqual(name === "sync" ? [true, true] : [false, false]);
		}),
	);
}

function registerOtherPages(run: Run, capture?: CapturePage) {
	it("says before the sign-in that the person can still decide", () =>
		session(run, async (s) => {
			const web = await webFor(s);
			const { client, started } = await begun(s);
			const query = { attempt_id: started.attemptId, start_code: client.startCode };
			const url = `${ORIGIN}/auth/link/start?${new URLSearchParams(query)}`;
			const { response } = await web.pages.linkStartPage(new Request(url));
			const html = await response.text();
			await capture?.("join-start", html);
			expect(textOf(html)).toContain(
				"Choose the Google account that you accepted the invitation with. You confirm before you join.",
			);
			expect(html).not.toContain("does not change project access");
			// Nobody has proved whose browser this is.
			expect(html).not.toContain(TEAM_NAME);
		}));

	it("says that a cancelled sign-in didn't join the Team", () =>
		session(run, async (s) => {
			const web = await webFor(s);
			const { pending, csrf } = await verified(s, web);
			const request = form("/auth/link/cancel", pending.jar, {
				attempt_id: pending.attemptId,
				csrf,
			});
			const { response, outcome } = await web.pages.cancel(request, "client");
			expect(outcome).toBe("link_cancelled");
			const html = await response.text();
			await capture?.("join-cancelled", html);
			expect(textOf(html)).toContain(
				"You didn’t join the Team To join, return to codemem and sign in again.",
			);
			expect(html).not.toContain(TEAM_NAME);
			expect(await attempts(s.context)).toMatchObject([{ state: "failed" }]);
		}));
}

function registerTeamNames(run: Run, capture?: CapturePage) {
	it.each([
		["markup", `<b>"Q&A"</b> 'x'`, "&lt;b&gt;&quot;Q&amp;A&quot;&lt;/b&gt; "],
		["120 characters", "W".repeat(120), "W".repeat(120)],
		["right to left", "נבחרת", "נבחרת"],
	])("shows a Team name of %s as text only", (name, teamName, escaped) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const request = { ...context.request, teamName };
			await withStart({ ...context, request }, async (s) => {
				const web = await webFor(s);
				const { pending, consent, csrf } = await verified(s, web);
				await capture?.(`join-name-${name.replaceAll(" ", "-")}`, consent.body);
				expect(consent.body.split(escaped)).toHaveLength(5);
				expect(consent.body).toContain(`<h1>Join <bdi>${escaped}`);
				expect(consent.body).toContain(`<title>Join \u2068${escaped}`);
				expect(consent.body).toContain(`<button type="submit">Join \u2068${escaped}`);
				expect(consent.body).toContain("\u2069</button>");
				expect(consent.body).toContain("\u2069 · Codemem</title>");
				expect(consent.body).not.toContain("<b>");
				const { response } = await confirming(web, pending, csrf);
				const finishing = await response.text();
				expect(finishing).toContain(`You join \u2068${escaped}`);
				expect(finishing).not.toContain("<b>");
			});
		}),
	);
}

function registerDeviceName(run: Run) {
	it("shows a device name of markup as text only", () =>
		run(async (setup) => {
			const context = await prepare(setup, undefined, undefined, '<b>"Q&A"</b>');
			await withStart(context, async (s) => {
				const { consent } = await verified(s, await webFor(s));
				const name = "<bdi>&lt;b&gt;&quot;Q&amp;A&quot;&lt;/b&gt;</bdi>";
				expect(consent.body.split(name)).toHaveLength(3);
				expect(consent.body).not.toContain("<b>");
			});
		}));
}

function registerPageRace(run: Run) {
	it.each([
		["the plan changes", shrink],
		["the invitation is cancelled", cancel],
	] as const)("shows no page when %s while the page reads the account", (_name, change) =>
		session(run, async (s) => {
			const web = await webFor(s);
			const { client, started } = await begun(s);
			const pending = await toProvider(web, started.attemptId, client);
			s.hooks.before = ["AND b.browser_transaction_hash = ?", () => change(s.context)];
			await expectGeneric(await returned(web, pending));
			expect(s.hooks.before).toBeUndefined();
			expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
		}),
	);
}

async function transactionOf(context: Context, attemptId: string) {
	const [row] = await context.sql(`SELECT browser_transaction_hash AS hash
	 FROM coordinator_auth_browser_transactions WHERE attempt_id = '${attemptId}'`);
	return { attemptId, browserTransactionHash: String(row?.hash) };
}

function registerRefusals(run: Run) {
	it("describes the plan only to the browser that verified the claimant's account", () =>
		session(run, async (s) => {
			const web = await webFor(s);
			const { client, started } = await begun(s);
			const pending = await toProvider(web, started.attemptId, client);
			const held = await transactionOf(s.context, started.attemptId);
			const read = (proof = held) => web.store.readJoin(proof, STORE_CONFIG);
			expect(await read()).toBeNull();
			await returned(web, pending);
			expect(await read()).toEqual({
				destinationKind: "team",
				name: TEAM_NAME,
				device: expect.objectContaining({ deviceName: "Laptop" }),
				access: "all",
			});
			expect(await read({ ...held, browserTransactionHash: "c".repeat(64) })).toBeNull();
			await s.context.sql(`UPDATE coordinator_auth_link_attempts
			 SET account_subject = 'subject-other' WHERE attempt_id = '${started.attemptId}'`);
			expect(await read()).toBeNull();
		}));

	it.each([
		["the plan changes", shrink],
		["the invitation is cancelled", cancel],
	] as const)("shows no page when %s right after the account is recorded", (_name, change) =>
		session(run, async (s) => {
			const web = await webFor(s);
			const { client, started } = await begun(s);
			const pending = await toProvider(web, started.attemptId, client);
			s.hooks.before = [
				"SET state = 'oidc_verified'",
				async () => {
					// The next read of the approval is the one that the page is made from.
					s.hooks.before = ["json_object('approvalId'", () => change(s.context)];
				},
			];
			await expectGeneric(await returned(web, pending));
			expect(s.hooks.before).toBeUndefined();
			expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
		}),
	);
}

/** The confirmation reads where to return to, then the approval again for its page. */
function registerConfirmingRefusals(run: Run) {
	it.each([
		["the plan changes", shrink, "approval_needed", 409],
		["the invitation is cancelled", cancel, "link_rejected", 403],
	] as const)(
		"confirms nothing when %s right before the finishing page",
		(_name, change, refusal, status) =>
			session(run, async (s) => {
				const web = await webFor(s);
				const { pending, csrf } = await verified(s, web);
				s.hooks.before = [
					"SELECT * FROM coordinator_auth_link_attempts WHERE attempt_id = ? AND",
					async () => {
						s.hooks.before = ["json_object('approvalId'", () => change(s.context)];
					},
				];
				const { response, outcome } = await confirming(web, pending, csrf);
				expect(outcome).toBe(refusal);
				expect(response.status).toBe(status);
				expect(await response.text()).not.toContain(TEAM_NAME);
				expect(s.hooks.before).toBeUndefined();
				expect(await attempts(s.context)).toMatchObject([{ state: "oidc_verified" }]);
			}),
	);
}

export function registerFirstTimeInvitationJoinPageTests(
	run: Run,
	{ capturePage }: { capturePage?: CapturePage } = {},
) {
	registerPlans(run, capturePage);
	registerOtherPages(run, capturePage);
	registerTeamNames(run, capturePage);
	registerDeviceName(run);
	registerRefusals(run);
	registerPageRace(run);
	registerConfirmingRefusals(run);
}
