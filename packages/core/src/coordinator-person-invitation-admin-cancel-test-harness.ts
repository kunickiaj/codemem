/**
 * The admin client's cancel against the writer that approves a linked person's Team invitation, on
 * both coordinator stores. The client's requests go to the coordinator's own routes.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
	coordinatorCancelPersonInvitationAction,
	coordinatorListPersonInvitationsAction,
} from "./coordinator-person-invitation-admin-client.js";
import { SIGN_IN_ORIGIN } from "./coordinator-person-invitation-app-test-harness.js";
import { PERSON_INVITATION_ENDED_COLUMNS } from "./coordinator-person-invitation-schema.js";
import { invite, row, type Setup } from "./coordinator-person-invitation-sign-in-test-harness.js";
import {
	type Context,
	prepare,
	racing,
	reviewed,
	stored,
	WRITTEN,
} from "./coordinator-person-invitation-team-approval-test-harness.js";

type Run = (test: (setup: Setup) => Promise<void>) => Promise<void>;

/** Sends the client's requests to the coordinator, after anything that happens on the way. */
function connect({ t }: Context, onTheWay: () => Promise<unknown> = async () => {}) {
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		await onTheWay();
		// Without the client's redirect setting, which workerd can't build a request with.
		const { method, headers, body } = init;
		return t.app.request(url, { method, headers, body });
	});
	return { remoteUrl: SIGN_IN_ORIGIN, adminSecret: t.secret };
}

const cancel = (context: Context, invitationId = context.id, onTheWay?: () => Promise<unknown>) =>
	coordinatorCancelPersonInvitationAction(connect(context, onTheWay), {
		groupId: "adopted",
		invitationId,
	});

const states = async (context: Context) => {
	const listed = await coordinatorListPersonInvitationsAction(connect(context), {
		groupId: "adopted",
	});
	return Object.fromEntries(listed.map((item) => [item.invitation_id, item.state]));
};

/** Everything that an approval writes apart from the invitation and its sign-ins. */
const access = async (context: Context) =>
	(await stored(context)).filter(
		(_rows, index) => !WRITTEN[index]?.startsWith("coordinator_person_invitation"),
	);

async function expectCancelled({ setup }: Context, id: string) {
	const ended = await row(setup.query, id);
	const gone = [...PERSON_INVITATION_ENDED_COLUMNS, "approved_at", "approval_commit_id"];
	expect(ended).toMatchObject({
		state: "cancelled",
		cancelled_at: expect.any(String),
		approved_identity_id: null,
		...Object.fromEntries(gone.map((column) => [column, null])),
	});
	expect(
		await setup.query(
			`SELECT 1 FROM coordinator_person_invitation_sign_ins WHERE invitation_id = '${id}'`,
		),
	).toEqual([]);
}

function registerRaces(run: Run) {
	it("leaves only the cancellation when an admin cancels while the approval is being written", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			const before = await access(context);
			let cancelled: unknown;
			let afterCancel: unknown;
			const change = async () => {
				cancelled = await cancel(context);
				afterCancel = await stored(context);
			};
			expect(await racing(context, change, commit)).toMatchObject({
				kind: "refused",
				reason: "claim_not_approvable",
				alone: "aborted",
			});
			expect(cancelled).toMatchObject({ status: "cancelled" });
			expect(await stored(context)).toEqual(afterCancel);
			expect(await access(context)).toEqual(before);
			await expectCancelled(context, context.id);
		}));

	it("keeps the approval's receipt when it lands before the cancel does", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const commit = await reviewed(context);
			let approved: unknown;
			let afterApproval: unknown;
			const outcome = await cancel(context, context.id, async () => {
				approved = await context.approvals((operations) => operations.commit(commit));
				afterApproval = await stored(context);
			});
			expect(approved).toMatchObject({ kind: "approved" });
			expect(outcome).toEqual({ status: "approved" });
			expect(await stored(context)).toEqual(afterApproval);
			expect(await row(setup.query, context.id)).toMatchObject({
				state: "approved",
				approval_commit_id: (approved as { commitId: string }).commitId,
				cancelled_at: null,
			});
			expect(await states(context)).toEqual({ [context.id]: "approved" });
		}));
}

export function registerPersonInvitationAdminCancelTests(run: Run) {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	registerRaces(run);

	it("cancels an open invitation and a waiting one, and writes no access", () =>
		run(async (setup) => {
			const context = await prepare(setup);
			const open = await invite(context.t);
			const before = await access(context);
			expect(await states(context)).toEqual({ [context.id]: "claimed", [open.id]: "invited" });
			for (const id of [open.id, context.id]) {
				const first = await cancel(context, id);
				expect(first).toMatchObject({ status: "cancelled", invitation: { intended_email: null } });
				expect(await cancel(context, id)).toEqual(first);
				await expectCancelled(context, id);
			}
			expect(await states(context)).toEqual({ [context.id]: "cancelled", [open.id]: "cancelled" });
			expect(await cancel(context, "no-such-invitation")).toEqual({ status: "not_found" });
			expect(await access(context)).toEqual(before);
		}));
}
