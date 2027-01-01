/** Ending the expired invitations of every group on schedule, on both coordinator stores. */
import { expect, it, vi } from "vitest";
import {
	type Context,
	prepare,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import { everythingElse, staged } from "./coordinator-first-time-invitation-review-test-harness.js";
import type { Run } from "./coordinator-first-time-invitation-start-test-harness.js";
import { inviteNeighbor, later } from "./coordinator-invitation-team-name-test-harness.js";
import {
	PERSON_INVITATION_ENDED_COLUMNS,
	PERSON_INVITATION_TABLES,
} from "./coordinator-person-invitation-schema.js";
import {
	prepare as prepareLinked,
	reviewed,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

const [TABLE] = PERSON_INVITATION_TABLES;
const DAY = 24 * 3_600_000;

const endExpired = (context: Context, options?: { limit: number; maxBatches: number }) =>
	withPrivateStorage(context, (_backend, invitations) => invitations.endExpired(options));

const invitations = (context: Context) =>
	context.sql(`SELECT * FROM ${TABLE} ORDER BY invitation_id`);

/** An open invitation like `source`, in a group and with an expiry of its own. */
async function copy(context: Context, source: string, id: string, groupId: string, days: number) {
	const [row] = await context.sql(`SELECT * FROM ${TABLE} WHERE invitation_id = '${source}'`);
	const changed = {
		...row,
		invitation_id: id,
		group_id: groupId,
		token_digest: id.charCodeAt(0).toString(16).padStart(64, "0"),
		intended_email: `${id}@example.test`,
		expires_at: new Date(Date.now() + days * DAY).toISOString(),
	};
	const values = Object.values(changed).map((value) => (value === null ? "NULL" : `'${value}'`));
	await context.sql(`INSERT INTO ${TABLE} (${Object.keys(changed).join(", ")})
	 VALUES (${values.join(", ")})`);
}

/** The claimed invitation, which expires first, then three open ones in two groups, and one later. */
async function several(context: Context) {
	const kept = await inviteNeighbor(context);
	await copy(context, kept, "a-first", "open", 2);
	await copy(context, kept, "b-second", "adopted", 3);
	await copy(context, kept, "c-third", "open", 4);
	return kept;
}

const stateOf = async (context: Context) =>
	Object.fromEntries(
		(await invitations(context)).map(({ invitation_id, state }) => [invitation_id, state]),
	);

function registerEnding(run: Run) {
	it("ends the expired invitations of every group and keeps nothing about the people", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const kept = await several(context);
			const before = await invitations(context);
			expect(JSON.stringify(before)).toContain("a-first@example.test");
			expect(await endExpired(context)).toEqual({ ended: 0, more: false });
			expect(await invitations(context)).toEqual(before);

			await later(async () => expect(await endExpired(context)).toEqual({ ended: 4, more: false }));
			const after = await invitations(context);
			const live = after.filter(({ invitation_id }) => invitation_id === kept);
			expect(live).toEqual(before.filter(({ invitation_id }) => invitation_id === kept));
			for (const row of after.filter(({ invitation_id }) => invitation_id !== kept)) {
				expect(row.state).toBe("cancelled");
				for (const column of PERSON_INVITATION_ENDED_COLUMNS) expect(row[column]).toBeNull();
			}
			expect(await context.sql("SELECT * FROM coordinator_invitation_team_names")).toEqual([]);
			expect(await context.sql("SELECT * FROM coordinator_person_invitation_sign_ins")).toEqual([]);
		}));

	it("changes nothing else, and nothing more when it runs again", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await several(context);
			const others = async () => {
				const {
					[TABLE]: _invitations,
					coordinator_person_invitation_sign_ins: _signIns,
					...rest
				} = await everythingElse(context);
				return rest;
			};
			const before = await others();
			await later(() => endExpired(context));
			expect(await others()).toEqual(before);
			const ended = await invitations(context);
			await later(async () => expect(await endExpired(context)).toEqual({ ended: 0, more: false }));
			expect(await invitations(context)).toEqual(ended);
		}));
}

function registerKept(run: Run) {
	it("ends an invitation from the moment it expires, and not before", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const [row] = await invitations(context);
			const expiry = Date.parse(String(row?.expires_at));
			vi.useFakeTimers({ toFake: ["Date"], now: expiry - 1 });
			try {
				expect(await endExpired(context)).toEqual({ ended: 0, more: false });
				vi.setSystemTime(expiry);
				expect(await endExpired(context)).toEqual({ ended: 1, more: false });
			} finally {
				vi.useRealTimers();
			}
		}));

	it("leaves an approved invitation as it is", () =>
		run(async (setup) => {
			const context = await prepareLinked(setup);
			const commit = await reviewed(context);
			await context.approvals(async (operations) => {
				expect(await operations.commit(commit)).toMatchObject({ kind: "approved" });
			});
			const read = () => context.sql(`SELECT * FROM ${TABLE}`);
			const before = await read();
			await later(async () => {
				const result = await withPrivateStorage(
					context as unknown as Context,
					(_backend, operations) => operations.endExpired(),
				);
				expect(result).toEqual({ ended: 0, more: false });
			});
			expect(await read()).toEqual(before);
		}));
}

function registerLimits(run: Run) {
	it("ends the longest expired first, and leaves the rest for the next run", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const kept = await several(context);
			await later(async () => {
				const small = { limit: 1, maxBatches: 2 };
				expect(await endExpired(context, small)).toEqual({ ended: 2, more: true });
				expect(await stateOf(context)).toEqual({
					"a-first": "cancelled",
					"b-second": "invited",
					"c-third": "invited",
					[context.id]: "cancelled",
					[kept]: "invited",
				});
				expect(await endExpired(context, small)).toEqual({ ended: 2, more: false });
			});
		}));

	it("leaves the invitations alone while their storage isn't the shipped one", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const before = await invitations(context);
			await context.sql(`CREATE INDEX extra ON ${TABLE} (group_id)`);
			try {
				await later(async () => expect(await endExpired(context)).toBeNull());
				expect(await invitations(context)).toEqual(before);
			} finally {
				await context.sql("DROP INDEX extra");
			}
		}));
}

export function registerExpiredInvitationTests(run: Run) {
	registerEnding(run);
	registerKept(run);
	registerLimits(run);
}
