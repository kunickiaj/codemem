/** The Team's name that an approval stores, and how it goes with its invitation, on both stores. */
import { expect, it, vi } from "vitest";
import { removePerson } from "./coordinator-first-time-invitation-browser-test-harness.js";
import {
	type Context,
	prepare,
	TEAM_NAME,
	withPrivateStorage,
} from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	cancel,
	clearDead,
	listed,
	preview,
	previewed,
	read,
	reviewing,
	stage,
	staged,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import type { Run } from "./coordinator-first-time-invitation-start-test-harness.js";
import { INVITATION_TEAM_NAME_TABLE as TABLE } from "./coordinator-invitation-team-name.js";
import { PERSON_INVITATION_ENDED_COLUMNS } from "./coordinator-person-invitation-schema.js";
import {
	prepare as prepareLinked,
	reviewed,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

const names = (context: Context) =>
	context.sql(`SELECT invitation_id, team_name FROM ${TABLE} ORDER BY invitation_id`);

/** The same request from a device that shows the Team under another name, or under none. */
const shownAs = (context: Context, teamName: string | null): Context => ({
	...context,
	request: { ...context.request, teamName },
});

export async function inviteNeighbor(context: Context) {
	const response = await context.t.app.request("/v1/admin/person-invitations", {
		method: "POST",
		headers: {
			"X-Codemem-Coordinator-Admin": context.t.secret,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			version: 1,
			group_id: "adopted",
			destination_kind: "team",
			destination_id: "team-adopted",
			intended_email: "neighbor@example.test",
			expires_at: new Date(Date.now() + 20 * 24 * 3_600_000).toISOString(),
		}),
	});
	const { invitation } = (await response.json()) as { invitation: { invitation_id: string } };
	return invitation.invitation_id;
}

/** Another open invitation to the same Team, with a name of its own. */
async function neighbor(context: Context) {
	const kept = { invitation_id: await inviteNeighbor(context), team_name: "Neighbors" };
	await context.sql(`INSERT INTO ${TABLE} VALUES ('${kept.invitation_id}', '${kept.team_name}')`);
	return kept;
}

/** The scheduled work of one coordinator. */
export type Scheduled = (context: Context) => Promise<void>;

const purge: Scheduled = (context) =>
	withPrivateStorage(context, async (_backend, invitations) => {
		await invitations.endExpired();
	});

export async function later(use: () => Promise<unknown>) {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 8 * 24 * 3_600_000 });
	try {
		await use();
	} finally {
		vi.useRealTimers();
	}
}

type Ending = (context: Context) => Promise<unknown>;
const ENDINGS: [string, Ending][] = [
	["an admin cancels it", cancel],
	["a removal cancels it", removePerson],
	["it expired and an admin lists invitations", (context) => later(() => listed(context))],
	["it expired and an admin invites again", (context) => later(() => inviteNeighbor(context))],
	["it expired and the reviews are cleaned up", (context) => later(() => clearDead(context))],
];

function registerScheduled(run: Run, scheduled: Scheduled) {
	it("deletes the name of an expired invitation on schedule, and no other", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const kept = await neighbor(context);
			await scheduled(context);
			expect(await names(context)).toHaveLength(2);
			await later(() => scheduled(context));
			expect(await names(context)).toEqual([kept]);
		}));

	it("deletes a name on schedule that an older Worker left behind", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const cleared = PERSON_INVITATION_ENDED_COLUMNS.map((column) => `${column} = NULL`);
			await context.sql(`UPDATE coordinator_person_invitations SET state = 'cancelled',
			 cancelled_at = '${new Date().toISOString()}', ${cleared.join(", ")}`);
			expect(await names(context)).toHaveLength(1);
			await scheduled(context);
			expect(await names(context)).toEqual([]);
		}));
}

function registerEndings(run: Run) {
	it.each(ENDINGS)("deletes the name of an invitation, and no other, when %s", (_name, end) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const kept = await neighbor(context);
			expect(await names(context)).toHaveLength(2);
			await end(context);
			expect(await names(context)).toEqual([kept]);
		}),
	);

	it("gives nobody the name from the moment the invitation expires, while its row is still there", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const { expiresAt } = await staged(context);
			const expiry = Date.parse(expiresAt);
			vi.useFakeTimers({ toFake: ["Date"], now: expiry - 1 });
			try {
				expect(await read(context)).toMatchObject({ plan: { teamName: TEAM_NAME } });
				vi.setSystemTime(expiry);
				const claimant = await read(context);
				const admin = await preview(shownAs(context, "Another name"));
				expect(claimant).toBeNull();
				expect(admin).toMatchObject({ kind: "refused" });
				expect(JSON.stringify(admin)).not.toContain(TEAM_NAME);
				expect(await names(context)).toHaveLength(1);
			} finally {
				vi.useRealTimers();
			}
		}));

	it("deletes the name in the approval that adds a linked person", () =>
		run(async (setup) => {
			const context = await prepareLinked(setup);
			await context.sql(`INSERT INTO ${TABLE} VALUES ('${context.id}', 'Book Club')`);
			const commit = await reviewed(context);
			await context.approvals(async (operations) => {
				expect(await operations.commit(commit)).toMatchObject({ kind: "approved" });
			});
			expect(await context.sql(`SELECT * FROM ${TABLE}`)).toEqual([]);
		}));

	it("stores no name for an invitation that has ended", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await cancel(context);
			await expect(
				context.sql(`INSERT INTO ${TABLE} VALUES ('${context.id}', 'Late')`),
			).rejects.toThrow("invitation_team_name_not_pending");
		}));
}

const MISSING = "Approve on a device that shows the Team's name.";
const INVALID = "Rename the Team, then approve again.";

function registerName(run: Run) {
	it("stores the name that the admin saw, and replaces it with the approval", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			expect((await previewed(context)).teamName).toBe(TEAM_NAME);
			await staged(context);
			expect(await names(context)).toEqual([{ invitation_id: context.id, team_name: TEAM_NAME }]);
			const renamed = shownAs(context, "Leseclub 📚");
			// The approval stands under the name that it was made with, until an admin approves again.
			expect(await previewed(renamed)).toMatchObject({ needsApprovalAgain: false });
			expect(await read(context)).toMatchObject({ plan: { teamName: TEAM_NAME } });
			await staged(renamed);
			expect(await names(context)).toEqual([
				{ invitation_id: context.id, team_name: "Leseclub 📚" },
			]);
			expect(await read(context)).toMatchObject({ plan: { teamName: "Leseclub 📚" } });
		}));

	it("refuses an approval for another name than the admin saw", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const seen = await previewed(context);
			expect(await stage(shownAs(context, "Other"), seen)).toMatchObject({
				reason: "approval_plan_changed",
			});
			expect(await names(context)).toEqual([]);
		}));
}

function registerNameRule(run: Run) {
	it.each([
		["no name", null, "team_name_missing", MISSING],
		["an empty name", "", "team_name_invalid", INVALID],
		["a space at the end", "Book Club ", "team_name_invalid", INVALID],
		["a line break", "Book\nClub", "team_name_invalid", INVALID],
		["a text-direction character", "Book \u202EClub", "team_name_invalid", INVALID],
		["an invisible character", "Book\u200BClub", "team_name_invalid", INVALID],
		["half a character", "Book \uD83D", "team_name_invalid", INVALID],
		["121 characters", "x".repeat(121), "team_name_invalid", INVALID],
		["an ID", "device-0123456789", "team_name_invalid", INVALID],
	])("refuses %s, and says what to do", (_name, teamName, reason, help) =>
		run(async (setup) => {
			const context = shownAs(await prepare(setup), teamName);
			const refused = { kind: "refused", reason, message: expect.stringContaining(help) };
			expect(await preview(context)).toEqual(refused);
			const seen = { digest: "a".repeat(64), replaces: null };
			expect(await stage(context, seen)).toEqual(refused);
			expect(await names(context)).toEqual([]);
		}),
	);

	it("takes 120 characters, however many bytes they need", () =>
		run(async (setup) => {
			const context = shownAs(await prepare(setup), "📚".repeat(120));
			await staged(context);
			expect(await names(context)).toMatchObject([{ team_name: "📚".repeat(120) }]);
		}));
}

function registerStoredName(run: Run) {
	it.each([
		["changes", `UPDATE ${TABLE} SET team_name = 'Other'`],
		["is gone", `DELETE FROM ${TABLE}`],
	])("needs approval again when the stored name %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const seen = await read(context);
			if (seen?.kind !== "current") throw new Error("The review isn't current");
			await context.sql(change);
			expect(await read(context)).toEqual({ kind: "stale" });
			expect((await previewed(context)).needsApprovalAgain).toBe(true);
			await withPrivateStorage(context, async (backend) => {
				await expect(backend.batch?.([...seen.guards])).rejects.toThrow("auth_snapshot_changed");
			});
		}),
	);

	it("gives the name to no list", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await staged(context);
			const item = await listed(context);
			expect(item).toMatchObject({ state: "claimed" });
			expect(JSON.stringify(item)).not.toContain(TEAM_NAME);
		}));
}

/**
 * Runs `use` while the table isn't the shipped one, and puts it back for the next test. SQLite
 * installs a missing table for each request, so another table has its name here.
 */
async function without0073(context: Context, use: () => Promise<void>) {
	const objects = await context.sql(
		`SELECT sql FROM sqlite_schema WHERE tbl_name = '${TABLE}' AND sql IS NOT NULL ORDER BY type`,
	);
	await context.sql(`DROP TABLE ${TABLE}`);
	await context.sql(`CREATE TABLE ${TABLE} (other TEXT)`);
	try {
		await use();
	} finally {
		await context.sql(`DROP TABLE ${TABLE}`);
		for (const { sql } of objects) await context.sql(String(sql));
	}
}

function registerMissing(run: Run, scheduled: Scheduled) {
	it("refuses to approve without the table, and says what to do", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await without0073(context, async () => {
				const refused = {
					kind: "refused",
					reason: "review_storage_unavailable",
					message: expect.stringContaining("Ask the coordinator operator to update"),
				};
				expect(await preview(context)).toEqual(refused);
				expect(await stage(context, { digest: "a".repeat(64), replaces: null })).toEqual(refused);
				expect(await read(context)).toBeNull();
				expect(await reviewing(context, (operations) => operations.clearDead())).toBe(false);
			});
		}));

	it.each([
		["cancels", cancel],
		["cancels for a removal", removePerson],
	] as const)("still %s an invitation without the table", (_name, end) =>
		run(async (setup) => {
			const context = await prepare(setup);
			await without0073(context, async () => {
				await end(context);
				expect(await listed(context)).toMatchObject({ state: "cancelled" });
				await scheduled(context);
			});
		}),
	);
}

/** `scheduled` is the whole scheduled work where the coordinator has any. */
export function registerInvitationTeamNameTests(run: Run, scheduled: Scheduled = purge) {
	registerName(run);
	registerNameRule(run);
	registerStoredName(run);
	registerEndings(run);
	registerScheduled(run, scheduled);
	registerMissing(run, scheduled);
}
