/**
 * A save of a Space's audience that takes a person out, and the invitations it cancels, on both
 * coordinator stores. Each case runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import { admin, row, type Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import type { PersonSpaceApprovalOperations } from "./coordinator-person-invitation-space-approval.js";
import {
	type Context,
	prepare,
	stored,
	withStore,
} from "./coordinator-person-invitation-team-approval-test-harness.js";
import type { AudienceCommit } from "./coordinator-space-audience-commit.js";
import {
	type SpaceAudienceOperations,
	spaceAudienceOperations,
} from "./coordinator-space-audience-operations.js";
import { showAddressTwice } from "./coordinator-team-member-removal-invitations-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

const PERSON = "identity-normal";
const TARGET = { groupId: "adopted", scopeId: "space-active" };
const ENTRY: CoordinatorAudienceEntry = { kind: "identity", identityId: PERSON };

const audiences = <T>(
	{ setup }: Context,
	use: (operations: SpaceAudienceOperations) => Promise<T>,
) =>
	withStore(setup, (store) => {
		if (!store.spaceAudiences) throw new Error("The store has no Space audiences");
		return use(store.spaceAudiences);
	});

/** The edit that adds or takes out the person, and the request that saves it. */
async function edit(context: Context, change: "add" | "take out") {
	const now = await audiences(context, (ops) => ops.read(TARGET));
	if (now.kind !== "audience") throw new Error(`refused: ${now.reason}`);
	const others = now.entries.filter(
		(entry) => !(entry.kind === "identity" && entry.identityId === PERSON),
	);
	const entries = change === "add" ? [...others, ENTRY] : others;
	const request = { ...TARGET, revision: now.revision, entries };
	const preview = await audiences(context, (ops) => ops.preview(request));
	if (preview.kind !== "plan") throw new Error(`refused: ${preview.reason}`);
	const { digest } = preview;
	const { signedBy } = context.request;
	return { preview, commit: { ...request, digest, signedBy, adminDevicesUpgraded: true } };
}

async function save(context: Context, change: "add" | "take out") {
	const { preview, commit } = await edit(context, change);
	const committed = await audiences(context, (ops) => ops.commit(commit));
	return { preview, committed };
}

/** An invitation to the Space for an address that no account shows. */
async function inviteStranger(context: Context, email = "stranger@example.test") {
	const { invitation } = await admin(context.t, "", {
		destination_kind: "space",
		destination_id: TARGET.scopeId,
		intended_email: email,
		expires_at: new Date(Date.now() + 3_600_000).toISOString(),
	});
	return invitation.invitation_id as string;
}

/** The person has a claimed invitation to the Space, and a stranger an unclaimed one. */
async function invited(setup: Setup) {
	const context = await prepare(setup, undefined, { kind: "space", id: TARGET.scopeId });
	return { context, stranger: await inviteStranger(context) };
}

const stateOf = async ({ setup }: Context, id: string) => (await row(setup.query, id))?.state;

const withoutDevices = ({ sql }: Context) =>
	sql(`UPDATE enrolled_devices SET enabled = 0 WHERE identity_id = '${PERSON}'`);

const foreignTrigger = ({ sql }: Context) =>
	sql(`CREATE TRIGGER foreign_trigger AFTER UPDATE ON coordinator_person_invitations
	 BEGIN SELECT 1; END`);

const counted = (cancelled: number, mayBeOthers = false) => ({
	checked: true,
	cancelled,
	may_be_others: mayBeOthers,
});

function registerCancels(run: Run) {
	it("cancels nothing when the save takes nobody out", () =>
		run(async (setup) => {
			const { context, stranger } = await invited(setup);

			const { preview, committed } = await save(context, "add");

			expect(preview).not.toHaveProperty("invitations");
			expect(committed).not.toHaveProperty("invitations");
			expect(await stateOf(context, context.id)).toBe("claimed");
			expect(await stateOf(context, stranger)).toBe("invited");
		}));

	it("cancels the person's own invitation to the Space when their devices lose it", () =>
		run(async (setup) => {
			const { context, stranger } = await invited(setup);
			await save(context, "add");

			const { preview, committed } = await save(context, "take out");

			expect(preview).toMatchObject({ invitations: counted(1) });
			expect(committed).toMatchObject({ kind: "committed", invitations: counted(1) });
			expect(await stateOf(context, context.id)).toBe("cancelled");
			expect(await stateOf(context, stranger)).toBe("invited");
		}));

	it.each([
		["cancels", "no device", "cancelled"],
		["spares", "a device", "invited"],
	])(
		"%s an invitation to an address the person shares with another account when %s loses the Space",
		(_verb, devices, expected) =>
			run(async (setup) => {
				const { context } = await invited(setup);
				await showAddressTwice(setup, context);
				const shared = await inviteStranger(context, "person@example.test");
				if (devices === "no device") await withoutDevices(context);
				await save(context, "add");

				await save(context, "take out");

				expect(await stateOf(context, shared)).toBe(expected);
			}),
	);

	it("also cancels unclaimed invitations of others when no device loses the Space", () =>
		run(async (setup) => {
			const { context, stranger } = await invited(setup);
			await withoutDevices(context);
			await save(context, "add");

			const { preview, committed } = await save(context, "take out");

			expect(preview).toMatchObject({ invitations: counted(2, true) });
			expect(committed).toMatchObject({ kind: "committed", invitations: counted(2, true) });
			expect(await stateOf(context, context.id)).toBe("cancelled");
			expect(await stateOf(context, stranger)).toBe("cancelled");
		}));
}

type Write = () => Promise<unknown>;

/** Commits with `around` in place of the batch that writes the save and cancels invitations. */
const commitWith = (
	{ setup }: Context,
	around: (write: Write) => Promise<unknown>,
	commit: AudienceCommit,
) =>
	withStore(setup, async (store) => {
		if (!store.personInvitations) throw new Error("The store has no person invitations");
		const ledger = store.personInvitations.storage().backend;
		const readBatch = async (statements: AuthLinkStatement[]) => {
			const results = await ledger.batch(statements.map((s) => ({ ...s, read: true })));
			return results.map((result) => (result as { results: unknown[] }).results);
		};
		const rows = async (statement: AuthLinkStatement) => (await readBatch([statement]))[0] ?? [];
		const backend = {
			first: async (statement: AuthLinkStatement) => (await rows(statement))[0] ?? null,
			all: async (statement: AuthLinkStatement) => ({ results: await rows(statement) }),
			readBatch,
			batch: async (statements: AuthLinkStatement[]) => {
				const write = () => ledger.batch(statements);
				const cancels = statements.some(({ sql }) => sql.includes("SET state = 'cancelled'"));
				return cancels ? around(write) : write();
			},
		};
		return spaceAudienceOperations(backend as never).commit(commit);
	});

function registerCounts(run: Run) {
	it("answers with what the write cancelled, also an invitation made after the count", () =>
		run(async (setup) => {
			const { context } = await invited(setup);
			await withoutDevices(context);
			await save(context, "add");
			const { preview, commit } = await edit(context, "take out");
			let later = "";
			const inviteNow = async () => {
				later = await inviteStranger(context, "other@example.test");
			};

			const committed = await commitWith(
				context,
				async (write) => {
					await inviteNow();
					return write();
				},
				commit,
			);

			expect(preview).toMatchObject({ invitations: counted(2, true) });
			expect(committed).toMatchObject({ invitations: counted(3, true) });
			expect(await stateOf(context, later)).toBe("cancelled");
		}));
}

/** The person has a device, so the save records that they were taken out. */
function registerFailedWrites(run: Run) {
	const takingOut = async (setup: Setup) => {
		const { context } = await invited(setup);
		await save(context, "add");
		const { commit } = await edit(context, "take out");
		return { context, commit };
	};

	it("saves without the invitations when the write that cancels them fails", () =>
		run(async (setup) => {
			const { context, commit } = await takingOut(setup);
			const fail = async () => {
				throw new Error("injected failure");
			};

			const committed = await commitWith(context, fail, commit);

			const unchecked = { checked: false, may_be_others: false };
			expect(committed).toMatchObject({ kind: "committed", invitations: unchecked });
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));

	it("doesn't call a written save refused when only its answer was lost", () =>
		run(async (setup) => {
			const { context, commit } = await takingOut(setup);
			const lose = async (write: Write) => {
				await write();
				throw new Error("answer lost");
			};

			// The route answers an error with `503 audience_unavailable`: read the audience again.
			await expect(commitWith(context, lose, commit)).rejects.toThrow("answer lost");

			expect(await stateOf(context, context.id)).toBe("cancelled");
		}));
}

function registerUnchecked(run: Run) {
	it("saves without cancelling when the removal is on record but invitations can't be checked", () =>
		run(async (setup) => {
			const { context } = await invited(setup);
			await save(context, "add");
			await foreignTrigger(context);

			const { preview, committed } = await save(context, "take out");

			const unchecked = { checked: false, may_be_others: false };
			expect(preview).toMatchObject({ invitations: unchecked });
			expect(committed).toMatchObject({ kind: "committed", invitations: unchecked });
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));

	it("doesn't save when nothing would record the removal and invitations can't be checked", () =>
		run(async (setup) => {
			const { context } = await invited(setup);
			await withoutDevices(context);
			await save(context, "add");
			await foreignTrigger(context);
			const before = await stored(context);

			const { preview, committed } = await save(context, "take out");

			expect(preview).toMatchObject({ invitations: { checked: false, may_be_others: true } });
			expect(committed).toEqual({ kind: "refused", reason: "audience_invitations_unchecked" });
			expect(await stored(context)).toEqual(before);
		}));
}

const approval = <T>(
	{ setup, request }: Context,
	use: (operations: PersonSpaceApprovalOperations, asked: typeof request) => Promise<T>,
) =>
	withStore(setup, (store) => {
		if (!store.personSpaceApprovals) throw new Error("The store has no Space approvals");
		return use(store.personSpaceApprovals, request);
	});

async function reviewedApproval(context: Context) {
	const found = await approval(context, (ops, request) => ops.preview(request));
	if (found.kind !== "preview") throw new Error(`refused: ${found.reason}`);
	const { digest, reviewedProjects, returning } = found;
	const reviewed = { digest, reviewedProjects, returning, adminDevicesUpgraded: true };
	return { ...context.request, ...reviewed };
}

/** Whichever of a save and an approval writes first counts. */
function registerRaces(run: Run) {
	it("refuses an approval reviewed before the save that took the person out", () =>
		run(async (setup) => {
			const { context } = await invited(setup);
			await save(context, "add");
			const reviewed = await reviewedApproval(context);
			await save(context, "take out");

			const result = await approval(context, (ops) => ops.commit(reviewed));

			expect(result).toMatchObject({ kind: "refused" });
			expect(await stateOf(context, context.id)).toBe("cancelled");
		}));

	it("refuses a save reviewed before an approval, and cancels nothing approved", () =>
		run(async (setup) => {
			const { context } = await invited(setup);
			const { commit } = await edit(context, "add");
			const reviewed = await reviewedApproval(context);
			await approval(context, (ops) => ops.commit(reviewed));

			const result = await audiences(context, (ops) => ops.commit(commit));

			expect(result).toMatchObject({ kind: "refused", reason: "audience_revision_conflict" });
			await save(context, "take out");
			expect(await stateOf(context, context.id)).toBe("approved");
		}));
}

export function registerSpaceSaveInvitationTests(run: Run) {
	registerCancels(run);
	registerCounts(run);
	registerUnchecked(run);
	registerFailedWrites(run);
	registerRaces(run);
}
