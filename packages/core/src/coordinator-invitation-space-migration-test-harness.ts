/**
 * What 0074 changes on a running coordinator, on both stores. Each case runs on an empty database:
 * `run` gives it one.
 */
import { expect, it } from "vitest";
import { type Context, prepare } from "./coordinator-first-time-invitation-plan-test-harness.js";
import {
	cancel,
	clearDead,
	staged,
} from "./coordinator-first-time-invitation-review-test-harness.js";
import { later } from "./coordinator-invitation-team-name-test-harness.js";
import type { Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

const REVIEWS = "coordinator_invitation_link_reviews";
const NAMES = "coordinator_invitation_team_names";
const FROM_CLAIM = `${REVIEWS}_from_claim`;
const PENDING_ONLY = `${NAMES}_pending_only`;

const claimedSpace = (setup: Setup) =>
	prepare(setup, undefined, undefined, undefined, { kind: "space", id: "space-active" });

/** A review and a name as a later writer stores them. */
const insertReview = (context: Context) =>
	context.sql(`INSERT INTO ${REVIEWS} (invitation_id, approval_id, identity_id,
	 approved_by_device_id, approved_by_key_id, review_digest, claimed_at, approved_at, expires_at)
	 SELECT invitation_id, 'approval', 'identity', 'device-admin', '${"a".repeat(64)}',
	  '${"b".repeat(64)}', claimed_at, claimed_at, expires_at
	 FROM coordinator_person_invitations WHERE invitation_id = '${context.id}'`);
const insertName = (context: Context) =>
	context.sql(`INSERT INTO ${NAMES} VALUES ('${context.id}', 'Field notes')`);

const stored = async (context: Context) => ({
	reviews: (await context.sql(`SELECT * FROM ${REVIEWS}`)).length,
	names: (await context.sql(`SELECT * FROM ${NAMES}`)).length,
});

/**
 * Puts both triggers back as 0072 and 0073 left them, or only the reviews' one. SQLite startup
 * upgrades both, and leaves a mix alone.
 */
export async function without0074(query: Setup["query"], reviewsOnly?: "reviewsOnly") {
	for (const trigger of reviewsOnly ? [FROM_CLAIM] : [FROM_CLAIM, PENDING_ONLY]) {
		const [found] = await query(`SELECT sql FROM sqlite_schema WHERE name = '${trigger}'`);
		const sql = String((found as { sql: string }).sql).replace("IN ('team', 'space')", "= 'team'");
		await query(`DROP TRIGGER ${trigger}`);
		await query(sql);
	}
}

export function registerInvitationSpaceStorageTests(run: Run) {
	it("stores a Space invitation's review and name, and cancelling deletes both", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			await insertReview(context);
			await insertName(context);
			await cancel(context);
			expect((await stored(context)).names).toBe(0);
			expect(await clearDead(context)).toBe(true);
			expect(await stored(context)).toEqual({ reviews: 0, names: 0 });
		}));

	it("deletes a Space's review and name once the invitation has expired", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			await insertReview(context);
			await insertName(context);
			await later(() => clearDead(context));
			expect(await stored(context)).toEqual({ reviews: 0, names: 0 });
		}));

	it("without 0074 keeps Team reviews working and takes none for a Space", () =>
		run(async (setup) => {
			const context = await claimedSpace(setup);
			await without0074(context.sql);
			await expect(insertReview(context)).rejects.toThrow("invitation_link_review_claim_mismatch");
			await expect(insertName(context)).rejects.toThrow("invitation_team_name_not_pending");
		}));

	it("without 0074 still stages a Team review", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await without0074(context.sql);
			await staged(context);
			expect(await stored(context)).toEqual({ reviews: 1, names: 1 });
		}));
}
