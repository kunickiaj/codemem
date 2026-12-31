/**
 * Which person invitations a removal from a Team cancels, on both coordinator stores. Each case
 * runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import { CONNECTION_BIRTH_COLUMNS } from "./coordinator-account-connection-storage.js";
import { toProvider } from "./coordinator-person-invitation-claim-test-harness.js";
import { PERSON_CLEARED, signInsOf } from "./coordinator-person-invitation-schema-test-harness.js";
import {
	admin,
	invite,
	newDevice,
	removeWithoutCancelling,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	type Context,
	forced,
	prepare,
	stored,
	withStore,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import type { RemovalInvitations } from "./coordinator-team-member-removal-access.js";
import { removalInvitationOperations } from "./coordinator-team-member-removal-invitations.js";
import { TeamMemberRemovalOperations } from "./coordinator-team-member-removals.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;
/** Changes what is stored, and may name another invitation to look at than the prepared one. */
type Change = (setup: Setup, context: Context) => Promise<string | undefined>;

/** The Identity that the harness's linked account belongs to. */
const PERSON = "identity-normal";
const OTHER = "identity-other";
const TEAM = "team-adopted";
const OTHER_TEAM = "team-unrostered";
const AT = "2026-01-01T00:00:00.000Z";
const INVITATIONS = "coordinator_person_invitations";
const LINKS = "coordinator_auth_account_links";
const HISTORY = "coordinator_auth_account_connection_history";

const cancels = (cancelled: number, spaces_open = 0): RemovalInvitations => ({
	checked: true,
	cancelled,
	spaces_open,
});
const NOT_CHECKED: RemovalInvitations = { checked: false };

const memberOf = (teamId: string, identityId = PERSON) => ({
	groupId: "adopted",
	teamId,
	identityId,
});

/** Previews the removal, which writes nothing, and records it. Both answers are the same. */
async function remove(context: Context, teamId = TEAM) {
	const { setup } = context;
	const before = await stored(context);
	const previewed = await withStore(setup, (store) =>
		store.previewTeamMemberRemoval(memberOf(teamId)),
	);
	expect(await stored(context)).toEqual(before);
	const recorded = await withStore(setup, (store) =>
		store.recordTeamMemberRemoval({ ...memberOf(teamId), digest: previewed?.digest }),
	);
	expect(recorded.invitations).toEqual(previewed?.invitations);
	return recorded;
}

const stateOf = async ({ setup }: Context, id: string) => (await row(setup.query, id))?.state;

/** Runs these, although the tables' own triggers wouldn't allow it. */
const store = (table: string, ...statements: string[]): Change => {
	return async (setup, context) => {
		for (const statement of statements) await forced(table, statement)(setup, context);
		return undefined;
	};
};
const claimedAs = (assignment: string) =>
	store(INVITATIONS, `UPDATE ${INVITATIONS} SET ${assignment}`);

/** An earlier connection of the linked account to this Identity. */
const wasConnectedTo = (identityId: string) => {
	const values: Record<string, string> = { identity_id: `'${identityId}'`, link_id: "'earlier'" };
	const columns = CONNECTION_BIRTH_COLUMNS;
	return `INSERT INTO ${HISTORY} (${columns.join(",")}, original_rowid, ended_at_ms, end_attempt_id,
	 signin_floor) SELECT ${columns.map((column) => values[column] ?? column).join(",")},
	 99, created_at_ms, 'earlier', 0 FROM ${LINKS}`;
};

const signedInWith = (
	email: string,
	{ verified = 1, linkId = `(SELECT link_id FROM ${LINKS})` } = {},
) =>
	`INSERT INTO coordinator_auth_account_profiles (coordinator_id, link_id, email, email_verified,
	 source_session_id, source_signed_in_at_ms, source_order)
	 VALUES ('coordinator', ${linkId}, '${email}', ${verified}, 'session', 1, 1)`;

/** An invitation that nobody has claimed, with these in the database. */
const unclaimed = (...statements: string[]): Change => {
	return async (setup, { t }) => {
		for (const statement of statements) await setup.query(statement);
		return (await invite(t)).id;
	};
};
/** The person's account shows the address, and so does an account that was somebody else's. */
const addressShown = [
	signedInWith("person@example.test"),
	signedInWith("person@example.test", { linkId: "'earlier'" }),
];
export const showAddressTwice: Change = async (setup, context) => {
	await store(HISTORY, wasConnectedTo(OTHER))(setup, context);
	for (const statement of addressShown) await setup.query(statement);
};
const sharedAddress: Change = async (setup, context) => {
	await store(HISTORY, wasConnectedTo(OTHER))(setup, context);
	return unclaimed(...addressShown)(setup, context);
};

const PERSONS: [string, Change][] = [
	["its claim names the person", async () => undefined],
	["the claiming account was connected to the person later", claimedAs("claim_identity_id = NULL")],
	[
		"the claiming account was connected to the person, and is no longer",
		async (setup, context) => {
			await claimedAs("claim_identity_id = NULL")(setup, context);
			await store(HISTORY, wasConnectedTo(PERSON))(setup, context);
			return store(LINKS, `DELETE FROM ${LINKS}`)(setup, context);
		},
	],
	[
		"nobody has claimed it, and it was sent to the person's verified address",
		unclaimed(signedInWith("Person@Example.test")),
	],
];

const NOT_PERSONS: [string, Change][] = [
	["its claim names somebody else", claimedAs(`claim_identity_id = '${OTHER}'`)],
	[
		"the claiming account isn't connected to anybody",
		claimedAs("claim_identity_id = NULL, claim_subject = 'subject-new'"),
	],
	[
		"the claiming account was also connected to somebody else",
		async (setup, context) => {
			await claimedAs("claim_identity_id = NULL")(setup, context);
			return store(HISTORY, wasConnectedTo(OTHER))(setup, context);
		},
	],
	["it was sent to another address", unclaimed(signedInWith("another@example.test"))],
	[
		"the person's address isn't verified",
		unclaimed(signedInWith("person@example.test", { verified: 0 })),
	],
	["the address was also verified for somebody else", sharedAddress],
	[
		"the person's account was revoked",
		unclaimed(signedInWith("person@example.test"), `UPDATE ${LINKS} SET revoked_at_ms = 2`),
	],
	["it has expired", claimedAs(`created_at = '${AT}', expires_at = '2026-01-02T00:00:00.000Z'`)],
	["it is of the earlier storage version", claimedAs("version = 1")],
	["it is another group's", claimedAs("group_id = 'open'")],
];

function registerWhose(run: Run) {
	it.each(PERSONS)("cancels an invitation when %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const id = (await change(setup, context)) ?? context.id;
			// The prepared invitation is claimed by the person too.
			const all = id === context.id ? 1 : 2;
			// Another Team of the group, because approval refuses after a removal from any of them.
			const { status, invitations, removal } = await remove(context, OTHER_TEAM);
			expect([status, invitations]).toEqual(["created", cancels(all)]);
			expect(await row(setup.query, id)).toMatchObject({
				...PERSON_CLEARED,
				state: "cancelled",
				cancelled_at: removal.removed_at,
			});
		}),
	);

	it.each(NOT_PERSONS)("leaves an invitation alone when %s", (_name, change) =>
		run(async (setup) => {
			const context = await prepare(setup);
			const id = (await change(setup, context)) ?? context.id;
			const before = await row(setup.query, id);
			const { invitations } = await remove(context);
			expect(invitations).toEqual(cancels(id === context.id ? 0 : 1));
			expect(await row(setup.query, id)).toEqual(before);
		}),
	);
}

const REVIEW_COLUMNS = `invitation_id, approval_id, identity_id, approved_by_device_id,
 approved_by_key_id, review_digest, claimed_at, approved_at, expires_at`;

function registerUnderWay(run: Run) {
	it("ends the sign-ins under way, and a claim that an admin has already reviewed", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await claimedAs("claim_identity_id = NULL")(setup, context);
			const hash = "a".repeat(64);
			await setup.query(`INSERT INTO coordinator_invitation_link_reviews (${REVIEW_COLUMNS})
			 SELECT invitation_id, 'approval', 'identity-new', 'device-admin', '${hash}', '${hash}',
			  claimed_at, claimed_at, expires_at FROM ${INVITATIONS} WHERE state = 'claimed'`);
			await setup.query(signedInWith("person@example.test"));
			const waiting = await invite(context.t);
			await toProvider(context.t, waiting.token, newDevice("device-new"));
			expect(await signInsOf(setup.query, waiting.id)).toHaveLength(1);

			expect((await remove(context)).invitations).toEqual(cancels(2));
			expect(await signInsOf(setup.query, waiting.id)).toEqual([]);
			expect(await stateOf(context, context.id)).toBe("cancelled");
			expect(
				await setup.query(`SELECT 1 FROM coordinator_invitation_link_reviews r
				 JOIN ${INVITATIONS} p ON p.invitation_id = r.invitation_id AND p.state = 'claimed'`),
			).toEqual([]);
		}));

	it("doesn't cancel an approved invitation, and nothing reopens a cancelled one", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await setup.query(signedInWith("person@example.test"));
			const waiting = await invite(context.t);
			const preview = await context.approvals((o) => o.preview(context.request));
			if (preview.kind !== "preview") throw new Error(preview.reason);
			const { digest, reviewedProjects } = preview;
			const commit = { ...context.request, digest, reviewedProjects, adminDevicesUpgraded: true };
			expect(await context.approvals((o) => o.commit(commit))).toMatchObject({ kind: "approved" });

			expect((await remove(context)).invitations).toEqual(cancels(1));
			expect(await stateOf(context, context.id)).toBe("approved");
			// Access of their own, given back after the removal.
			await setup.query(`INSERT INTO coordinator_space_audience_entries
			 VALUES ('space-active', 'identity', '${PERSON}', NULL, NULL)`);
			expect(await stateOf(context, waiting.id)).toBe("cancelled");
			await expect(
				setup.query(`UPDATE ${INVITATIONS} SET state = 'invited' WHERE state = 'cancelled'`),
			).rejects.toThrow();
		}));
}

function registerRepeated(run: Run) {
	it("leaves a newer invitation alone when the removal is repeated", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await setup.query(signedInWith("person@example.test"));
			expect((await remove(context)).invitations).toEqual(cancels(1));
			const { id } = await invite(context.t);
			// Somebody else's removal since doesn't make the invitation older than this one.
			await removeWithoutCancelling(setup, memberOf(TEAM, "identity-gone"));
			expect(await remove(context)).toMatchObject({ status: "existing", invitations: cancels(0) });
			expect(await stateOf(context, id)).toBe("invited");
			// A removal from another Team is a new one, which comes after the invitation.
			expect((await remove(context, OTHER_TEAM)).invitations).toEqual(cancels(1));
			expect(await stateOf(context, id)).toBe("cancelled");
		}));

	it("leaves an invitation to the later removal from another Team that it came before", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await setup.query(signedInWith("person@example.test"));
			expect((await remove(context)).invitations).toEqual(cancels(1));
			const { id } = await invite(context.t);
			await removeWithoutCancelling(setup, memberOf(OTHER_TEAM));
			expect((await remove(context)).invitations).toEqual(cancels(0));
			expect(await stateOf(context, id)).toBe("invited");
			expect((await remove(context, OTHER_TEAM)).invitations).toEqual(cancels(1));
			expect(await stateOf(context, id)).toBe("cancelled");
		}));

	it("cancels on a repeat what an earlier removal left open", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await removeWithoutCancelling(setup, memberOf(TEAM));
			expect(await stateOf(context, context.id)).toBe("claimed");
			expect(await remove(context)).toMatchObject({ status: "existing", invitations: cancels(1) });
			expect(await stateOf(context, context.id)).toBe("cancelled");
		}));
}

const TO_SPACE = `destination_kind = 'space', destination_id = 'space-active'`;

const SPACE_REQUEST = { destinationKind: "space", destinationId: "space-active" } as const;
const removedEarlier = (setup: Setup) => removeWithoutCancelling(setup, memberOf(OTHER_TEAM));

/** The invitation, whether the person was removed since, and what repeating the removal cancels. */
const DESTINATIONS = [
	["a Team invitation from before the removal", {}, "since", cancels(1)],
	["a Space invitation from before the removal", SPACE_REQUEST, "since", cancels(1)],
	["a Team invitation from after the removal", {}, "earlier", cancels(0)],
	["a Space invitation from after the removal", SPACE_REQUEST, "earlier", cancels(0)],
] as const;

function registerSameAsApproval(run: Run) {
	// Approval and cancelling must agree. Approving Space invitations, or changing which removals
	// approval looks at, has to change what a removal cancels, and the other way round.
	it.each(DESTINATIONS)(
		"cancels %s only if approval refuses it for that removal",
		(_name, destination, removed, expected) =>
			run(async (setup) => {
				const context = await prepare(setup, removed === "earlier" ? removedEarlier : undefined);
				if ("destinationKind" in destination) await claimedAs(TO_SPACE)(setup, context);
				if (removed === "since") await removedEarlier(setup);
				const request = { ...context.request, ...destination };
				const approval =
					"destinationKind" in destination
						? await withStore(setup, async (store) =>
								store.personSpaceApprovals?.preview({ ...request, ...SPACE_REQUEST }),
							)
						: await context.approvals((operations) => operations.preview(request));

				expect((await remove(context, OTHER_TEAM)).invitations).toEqual(expected);
				const refusedForRemoval =
					approval !== undefined &&
					"reason" in approval &&
					approval.reason === "access_removed_after_invitation";
				expect((await stateOf(context, context.id)) === "cancelled").toBe(refusedForRemoval);
			}),
	);

	it("cancels the person's Space invitations with their Team invitations", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await setup.query(signedInWith("person@example.test"));
			await setup.query(
				`INSERT INTO coordinator_invitation_team_names VALUES ('${context.id}', 'Core')`,
			);
			const { invitation } = await admin(context.t, "", {
				destination_kind: "space",
				destination_id: "space-active",
				intended_email: "person@example.test",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			});
			expect((await remove(context)).invitations).toEqual(cancels(2));
			expect(await stateOf(context, invitation.invitation_id)).toBe("cancelled");
			// The same write drops the name kept for the Team invitation that it cancels.
			const names = await setup.query("SELECT * FROM coordinator_invitation_team_names");
			expect(names).toEqual([]);
		}));
}

const foreignTrigger = (table: string) =>
	`CREATE TRIGGER foreign_trigger AFTER UPDATE ON ${table} BEGIN SELECT 1; END`;

function registerNotChecked(run: Run) {
	it.each([INVITATIONS, "coordinator_team_member_removals"])(
		"records the removal, and says so, when %s was altered",
		(table) =>
			run(async (setup) => {
				const context = await prepare(setup);
				await setup.query(foreignTrigger(table));
				expect(await remove(context)).toMatchObject({
					status: "created",
					access: { ended: 0 },
					invitations: NOT_CHECKED,
				});
				expect(await stateOf(context, context.id)).toBe("claimed");
			}),
	);

	it("cancels nothing when a removal in the history has no copy", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			await forced(
				"coordinator_team_membership_events",
				`INSERT INTO coordinator_team_membership_events (group_id, team_id, identity_id, kind,
				 removal_seq, occurred_at) VALUES ('adopted', '${TEAM}', '${OTHER}', 'removed', NULL, '${AT}')`,
			)(setup, context);
			expect((await remove(context)).invitations).toEqual(NOT_CHECKED);
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));

	it("records the removal without the invitations when cancelling fails", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const result = await withStore(setup, async (opened) => {
				const backend = opened.personInvitations?.storage().backend;
				if (!backend) throw new Error("The store has no person invitations");
				const batches: boolean[] = [];
				const failing: typeof backend = {
					...backend,
					all: (statement) => backend.all(statement),
					batch: async (statements) => {
						const cancelling = statements.some(({ sql }) =>
							sql.includes(`UPDATE main.${INVITATIONS}`),
						);
						batches.push(cancelling);
						const broken = { sql: "SELECT json('broken')", values: [], read: true as const };
						return backend.batch(cancelling ? [...statements, broken] : statements);
					},
				};
				const invitations = removalInvitationOperations(failing);
				const recorded = await new TeamMemberRemovalOperations(failing, Date.now, {
					invitations,
				}).recordTeamMemberRemoval(memberOf(TEAM));
				return { recorded, batches };
			});
			expect(result.batches).toEqual([true, false]);
			expect(result.recorded).toMatchObject({ status: "created", invitations: NOT_CHECKED });
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));
}

export function registerRemovalInvitationTests(run: Run) {
	registerWhose(run);
	registerUnderWay(run);
	registerRepeated(run);
	registerSameAsApproval(run);
	registerNotChecked(run);
}
