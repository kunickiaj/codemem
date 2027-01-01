/** Sending a finished completion again after its answer was lost, on both coordinator stores. */
import { expect, it } from "vitest";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { block } from "./coordinator-first-time-invitation-browser-test-harness.js";
import {
	AGAIN,
	type Change,
	completionFor,
	confirmed,
	database,
	finishing,
	JOINED,
	signed,
} from "./coordinator-first-time-invitation-completion-test-harness.js";
import {
	approvedAfter,
	PLANS,
} from "./coordinator-first-time-invitation-join-page-test-harness.js";
import type { Context } from "./coordinator-first-time-invitation-plan-test-harness.js";
import type { Run } from "./coordinator-first-time-invitation-start-test-harness.js";
import { newDevice } from "./coordinator-person-invitation-sign-in-test-harness.js";

function registerAnswer(run: Run) {
	it("gives the result again after a lost answer, and only reads", () =>
		finishing(run, async (c) => {
			const { context, backend } = c;
			const losing = {
				...backend,
				batch: async (statements: AuthLinkStatement[]) => {
					await backend.batch(statements);
					throw new Error("connection_lost");
				},
			};
			await expect(completionFor(c, losing).complete(c.request)).rejects.toThrow("connection_lost");
			const after = await database(context);
			const readOnly = {
				...backend,
				batch: () => Promise.reject(new Error("a retry wrote")),
				run: () => Promise.reject(new Error("a retry wrote")),
			};
			expect(await completionFor(c, readOnly).complete(c.request)).toEqual(AGAIN);
			expect(await database(context)).toEqual(after);
		}));

	it.each(PLANS)("says what the first answer said about the device: %s", (_name, _text, change) =>
		approvedAfter(run, change, async (s) => {
			const c = await confirmed(s);
			const first = await c.complete(c.request);
			expect(first).toMatchObject({ kind: "joined" });
			expect(await c.complete(c.request)).toEqual({ ...first, teamName: null });
		}),
	);

	it("counts toward the same limit, before it reads more than the key", () =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			for (let count = 0; count < 9; count += 1) expect(await c.complete(c.request)).toEqual(AGAIN);
			let reads = 0;
			c.hooks.before = ["approval_commit_id", async () => (reads += 1)];
			expect(await c.complete(c.request)).toEqual({ kind: "try_again_later" });
			expect(reads).toBe(0);
		}));
}

/** Just after a request read its claim, and at the last read before it would write. */
const OVERLAPS = ["a.runtime_verifier_hash = ?", "json_object('approvalId'"];

function registerOverlap(run: Run) {
	it.each(OVERLAPS)("gives the result when the same request finishes meanwhile: %s", (read) =>
		finishing(run, async (c) => {
			let first: unknown;
			let after: unknown;
			c.hooks.before = [
				read,
				async () => {
					first = await c.complete(c.request);
					after = await database(c.context);
				},
			];
			expect(await c.complete(c.request)).toEqual(AGAIN);
			expect(first).toEqual(JOINED);
			expect(await database(c.context)).toEqual(after);
		}),
	);

	it.each([
		["another runtime secret", { runtimeVerifier: "A".repeat(43) }],
		["another browser secret", { completionSecret: "A".repeat(43) }],
		["another attempt", { attemptId: `invite-link:${"e".repeat(64)}` }],
	])("tells a request with %s nothing when the right one finishes meanwhile", (_name, other) =>
		finishing(run, async (c) => {
			const wrong = await signed(c.context, { ...c.unsigned, ...other });
			let first: unknown;
			c.hooks.before = [String(OVERLAPS[0]), async () => (first = await c.complete(c.request))];
			expect(await c.complete(wrong)).toEqual({ kind: "unavailable" });
			expect(first).toEqual(JOINED);
		}),
	);

	it("tells another device nothing when the right one finishes meanwhile", () =>
		finishing(run, async (c) => {
			// As if the claim had been this device's when it was read, and it knew both secrets.
			const device = newDevice("device-other");
			const claimed = { deviceId: device.id, publicKey: device.publicKey };
			const backend = {
				...c.backend,
				first: async <T>(statement: AuthLinkStatement) => {
					const row = await c.backend.first<T>(statement);
					const isClaim = statement.sql.includes("p.claim_public_key AS publicKey");
					return row && isClaim ? { ...row, ...claimed } : row;
				},
			};
			let first: unknown;
			c.hooks.before = [String(OVERLAPS[0]), async () => (first = await c.complete(c.request))];
			const request = await signed(c.context, c.unsigned, { device });
			expect(await completionFor(c, backend).complete(request)).toEqual({ kind: "unavailable" });
			expect(first).toEqual(JOINED);
		}));
}

const claimantIs =
	(assignment: string): Change =>
	({ context }) =>
		context.sql(
			`UPDATE enrolled_devices SET ${assignment} WHERE device_id = '${context.claimant.id}'`,
		);
const ENDED_SINCE: [string, Change][] = [
	[
		"the link was revoked",
		async ({ context }) => {
			const [link] = await context.sql(`SELECT link_id FROM coordinator_auth_account_links
			 WHERE subject = 'subject-new'`);
			const store = context.setup.storeFactory() as unknown as {
				revokeAuthAccountLink(...args: unknown[]): Promise<unknown>;
				close(): Promise<void>;
			};
			const scope = { coordinatorId: "coordinator" };
			expect(await store.revokeAuthAccountLink({ linkId: link?.link_id }, scope)).toMatchObject({
				kind: "revoked",
			});
			await store.close();
		},
	],
	[
		"the person was removed from the Team",
		async ({ context }) => {
			const [link] = await context.sql(`SELECT identity_id FROM coordinator_auth_account_links
			 WHERE subject = 'subject-new'`);
			const store = context.setup.storeFactory();
			const identityId = String(link?.identity_id);
			await store.recordTeamMemberRemoval({
				groupId: "adopted",
				teamId: "team-adopted",
				identityId,
			});
			await store.close();
		},
	],
	["the device was blocked", ({ context }) => block(context)],
	["the device was turned off", claimantIs("enabled = 0")],
	[
		"the group was archived",
		({ context }) =>
			context.sql(`UPDATE "groups" SET archived_at = '2026-01-01T00:00:00.000Z'
			 WHERE group_id = 'adopted'`),
	],
];

/** Changes a stored receipt, which the table's own triggers don't allow. */
async function pastRules({ sql }: Context, statement: string) {
	const triggers = await sql(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'
	 AND tbl_name = 'coordinator_person_invitations'`);
	for (const { name } of triggers) await sql(`DROP TRIGGER ${name}`);
	await sql(statement);
	for (const trigger of triggers) await sql(String(trigger.sql));
}

function registerEndedSince(run: Run) {
	it.each(ENDED_SINCE)("never reports access in a retry after %s", (_name, end) =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			await end(c);
			expect(await c.complete(c.request)).toEqual({ kind: "joined_but_ended" });
		}),
	);

	it.each([
		["another person", "approved_identity_id = 'identity-other'"],
		["another roster change", "approval_commit_id = 'another'"],
	])("tells a retry nothing when the approved invitation names %s", (_name, assignment) =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			await pastRules(c.context, `UPDATE coordinator_person_invitations SET ${assignment}`);
			expect(await c.complete(c.request)).toEqual({ kind: "unavailable" });
		}),
	);

	it("tells a retry nothing about another invitation that the same person accepted", () =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			// As if an admin had approved it for this person in the same millisecond.
			const [receipt] = await c.context.sql("SELECT * FROM coordinator_person_invitations");
			const later = { ...receipt, invitation_id: "later", token_digest: "f".repeat(64) };
			const values = Object.values(later).map((value) => (value === null ? "NULL" : `'${value}'`));
			await pastRules(
				c.context,
				`INSERT INTO coordinator_person_invitations (${Object.keys(later).join(", ")})
				 VALUES (${values.join(", ")})`,
			);
			const other = await signed(c.context, { ...c.unsigned, invitationId: "later" });
			expect(await c.complete(other)).toEqual({ kind: "unavailable" });
			expect(await c.complete(c.request)).toEqual(AGAIN);
		}));

	it.each([
		"status = 'revoked'",
		"membership_epoch = -1",
		"group_id = 'elsewhere'",
		"coordinator_id = 'elsewhere'",
		"manifest_issuer_device_id = 'elsewhere'",
		"manifest_hash = 'elsewhere'",
	])("answers a retry with the access that the device has now: %s", (assignment) =>
		finishing(run, async (c) => {
			expect(await c.complete(c.request)).toEqual(JOINED);
			await c.context.sql(`UPDATE coordinator_scope_memberships SET ${assignment}
			 WHERE device_id = '${c.context.claimant.id}'`);
			expect(await c.complete(c.request)).toEqual({ ...AGAIN, access: "waiting" });
		}),
	);
}

export function registerFirstTimeInvitationRetryTests(run: Run) {
	registerAnswer(run);
	registerOverlap(run);
	registerEndedSince(run);
}
