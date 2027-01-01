/**
 * A save of a Space's audience that takes a person out, and the invitations it cancels, on both
 * coordinator stores. Each case runs on an empty database: `run` gives it one.
 */
import { expect, it } from "vitest";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { AuthLinkStatement } from "./coordinator-auth-link.js";
import {
	cookieJar,
	finish,
	toProvider,
} from "./coordinator-person-invitation-claim-test-harness.js";
import {
	admin,
	invite,
	row,
	type Setup,
} from "./coordinator-person-invitation-sign-in-test-harness.js";
import type { PersonSpaceApprovalOperations } from "./coordinator-person-invitation-space-approval.js";
import {
	type Context,
	cancel,
	enroll,
	forced,
	membership,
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
import { fingerprintPublicKey } from "./sync-fingerprint.js";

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
		(entry) =>
			entry.kind !== "device" && !(entry.kind === "identity" && entry.identityId === PERSON),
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

const OWN = "person@example.test";
const STRANGER = "stranger@example.test";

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

			const own = { ...counted(1), addresses: [OWN] };
			expect(preview).toMatchObject({ invitations: own });
			expect(committed).toMatchObject({ kind: "committed", invitations: own });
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

			const both = { ...counted(2, true), addresses: [OWN, STRANGER] };
			expect(preview).toMatchObject({ invitations: both });
			expect(committed).toMatchObject({ kind: "committed", invitations: both });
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
	{ breaks, before }: { breaks?: string; before?: [string, () => Promise<void>] } = {},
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
			first: async (statement: AuthLinkStatement) => {
				if (breaks && statement.sql.includes(breaks)) throw new Error("injected failure");
				if (before && statement.sql.includes(before[0])) await before[1]();
				return (await rows(statement))[0] ?? null;
			},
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

/** Both invitations are cancelled, because the person has no device. */
async function takingOutWithoutDevices(setup: Setup) {
	const { context } = await invited(setup);
	await withoutDevices(context);
	await save(context, "add");
	return { context, ...(await edit(context, "take out")) };
}

function registerCounts(run: Run) {
	const LATER = "other@example.test";
	const asIs = (write: Write) => write();

	it.each([
		["before the addresses are read", "AS open", [LATER, OWN, STRANGER]],
		["after the addresses are read, which leaves its own unlisted", "", [OWN, STRANGER]],
	])("answers with what the write cancelled, also one made %s", (_when, query, addresses) =>
		run(async (setup) => {
			const { context, preview, commit } = await takingOutWithoutDevices(setup);
			let later = "";
			const inviteNow = async () => {
				later = await inviteStranger(context, LATER);
			};
			const inviteFirst = async (write: Write) => {
				await inviteNow();
				return write();
			};

			const committed = query
				? await commitWith(context, asIs, commit, { before: [query, inviteNow] })
				: await commitWith(context, inviteFirst, commit);

			expect(preview).toMatchObject({ invitations: counted(2, true) });
			expect(committed).toMatchObject({ invitations: { ...counted(3, true), addresses } });
			expect(await stateOf(context, later)).toBe("cancelled");
		}),
	);

	it("lists no address when it can't read what the write cancelled", () =>
		run(async (setup) => {
			const { context, commit } = await takingOutWithoutDevices(setup);

			const committed = await commitWith(context, asIs, commit, { breaks: "AS ended" });

			expect(committed).toHaveProperty("invitations", counted(2, true));
		}));

	it("saves, and counts without addresses, when they can't be read before the write", () =>
		run(async (setup) => {
			const { context, commit } = await takingOutWithoutDevices(setup);

			const committed = await commitWith(context, asIs, commit, { breaks: "AS open" });

			const unlisted = { ...counted(2, true), addresses: [] };
			expect(committed).toMatchObject({ kind: "committed", invitations: unlisted });
		}));
}

const DEVICE = "device-claimant";
/** A device that the coordinator never enrolled, so nothing records an owner. */
const UNKNOWN = "device-unknown";

/** Part of the read that finds the invitations to cancel. */
const MATCHING = "json_group_array(intended_email)";

const removeDevices = ({ setup }: Context) =>
	withStore(setup, async (store) => {
		await store.removeDevice("adopted", DEVICE);
		await store.removeDevice("adopted", "device-second");
	});

/** Changes that the tables' own triggers wouldn't allow. */
const force = ({ setup, t }: Context, table: string, statement: string) =>
	forced(table, statement)(setup, { t } as never);

const DROP_BINDINGS = `DELETE FROM coordinator_device_ownership_bindings
 WHERE device_id IN ('${DEVICE}', 'device-second')`;

/** The Space lists a device that is no longer in the group, and no other entry of its owner. */
async function listsRemovedDevice(
	setup: Setup,
	remove: (context: Context) => Promise<unknown>,
	device = DEVICE,
) {
	const { context, stranger } = await invited(setup);
	await context.sql(`INSERT INTO coordinator_space_audience_entries
	 VALUES ('${TARGET.scopeId}', 'device', '${device}', '${"a".repeat(64)}', NULL)`);
	await remove(context);
	return { context, stranger };
}

/** The binding and the removal record of the device name these. */
async function namedAs(context: Context, binding: string, record: string) {
	await removeDevices(context);
	await force(
		context,
		"coordinator_device_ownership_bindings",
		`UPDATE coordinator_device_ownership_bindings SET identity_id = '${binding}'
		 WHERE device_id IN ('${DEVICE}', 'device-second')`,
	);
	await force(
		context,
		"coordinator_device_removals",
		`UPDATE coordinator_device_removals SET identity_id = '${record}'`,
	);
}

const OWNERS: [string, (context: Context) => Promise<unknown>][] = [
	["its binding and removal record name", removeDevices],
	[
		"only its binding names",
		(context) =>
			force(
				context,
				"enrolled_devices",
				`DELETE FROM enrolled_devices WHERE identity_id = '${PERSON}'`,
			),
	],
	[
		"only its removal record names",
		async (context) => {
			await force(context, "coordinator_device_ownership_bindings", DROP_BINDINGS);
			await removeDevices(context);
		},
	],
	["only its binding of two records names", (context) => namedAs(context, PERSON, "identity-x")],
	["only its removal record of two names", (context) => namedAs(context, "identity-x", PERSON)],
];

function registerRemovedDevices(run: Run) {
	it.each(OWNERS)(
		"takes the owner %s for a person without a device, when their removed device's entry goes",
		(_owner, remove) =>
			run(async (setup) => {
				const { context, stranger } = await listsRemovedDevice(setup, remove);

				const { preview, committed } = await save(context, "take out");

				expect(preview).toMatchObject({ invitations: counted(2, true) });
				expect(committed).toMatchObject({ invitations: counted(2, true) });
				expect(await stateOf(context, context.id)).toBe("cancelled");
				expect(await stateOf(context, stranger)).toBe("cancelled");
			}),
	);

	it("cancels the unclaimed invitations when nothing names a removed device's owner", () =>
		run(async (setup) => {
			const keep = async () => {};
			const { context, stranger } = await listsRemovedDevice(setup, keep, UNKNOWN);
			await showAddressTwice(setup, context);
			const maybeTheirs = await inviteStranger(context, "person@example.test");

			const { preview, committed } = await save(context, "take out");

			expect(preview).toMatchObject({ invitations: counted(2, true) });
			expect(committed).toMatchObject({ invitations: counted(2, true) });
			expect(await stateOf(context, stranger)).toBe("cancelled");
			expect(await stateOf(context, maybeTheirs)).toBe("cancelled");
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));

	it("cancels the unclaimed invitations when a removed device's records name two others", () =>
		run(async (setup) => {
			const two = (context: Context) => namedAs(context, "identity-x", "identity-y");
			const { context } = await listsRemovedDevice(setup, two);
			await showAddressTwice(setup, context);
			// Neither of the two shows this address, so only the unknown owner can reach it.
			const maybeTheirs = await inviteStranger(context, "person@example.test");

			await save(context, "take out");

			expect(await stateOf(context, maybeTheirs)).toBe("cancelled");
			expect(await stateOf(context, context.id)).toBe("claimed");
		}));
}

function registerUnknownOwners(run: Run) {
	it("cancels the unclaimed invitations when a removed device's records name nobody", () =>
		run(async (setup) => {
			const nameless = async (context: Context) => {
				await force(context, "coordinator_device_ownership_bindings", DROP_BINDINGS);
				await removeDevices(context);
				const erase = "UPDATE coordinator_device_removals SET identity_id = NULL";
				await force(context, "coordinator_device_removals", erase);
			};
			const { context, stranger } = await listsRemovedDevice(setup, nameless);

			const { committed } = await save(context, "take out");

			expect(committed).toMatchObject({ invitations: { checked: true, may_be_others: true } });
			expect(await stateOf(context, stranger)).toBe("cancelled");
		}));

	it("keeps an invitation to an address of a person the Space still names", () =>
		run(async (setup) => {
			const keep = async () => {};
			const { context } = await listsRemovedDevice(setup, keep, UNKNOWN);
			await showAddressTwice(setup, context);
			const theirs = await inviteStranger(context, "person@example.test");

			const { preview, committed } = await save(context, "add");

			expect(preview).toMatchObject({ invitations: counted(1, true) });
			expect(committed).toMatchObject({ invitations: counted(1, true) });
			expect(await stateOf(context, theirs)).toBe("invited");
		}));

	it("doesn't save when a removed device's owner can't be looked up", () =>
		run(async (setup) => {
			const { context } = await listsRemovedDevice(setup, removeDevices);
			const { commit } = await edit(context, "take out");
			const before = await stored(context);
			const write = (apply: Write) => apply();

			const committed = await commitWith(context, write, commit, {
				breaks: "UNION SELECT device_id",
			});

			expect(committed).toEqual({ kind: "refused", reason: "audience_invitations_unchecked" });
			expect(await stored(context)).toEqual(before);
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
	it("doesn't save after a failed read, also when no invitation was pending at the time", () =>
		run(async (setup) => {
			const { context, stranger } = await invited(setup);
			await withoutDevices(context);
			await save(context, "add");
			for (const id of [context.id, stranger]) await cancel(setup, { ...context, id });
			const { commit } = await edit(context, "take out");
			const before = await stored(context);
			let later = "";
			const inviteFirst = async (write: Write) => {
				later = await inviteStranger(context);
				return write();
			};

			const committed = await commitWith(context, inviteFirst, commit, { breaks: MATCHING });

			expect(committed).toEqual({ kind: "refused", reason: "audience_invitations_unchecked" });
			expect(later).toBe("");
			expect(await stored(context)).toEqual(before);
		}));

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

const LEGACY = "device-legacy";

/** An enrolled device with no recorded owner has its own entry, and access through it. */
async function listsOwnerless(setup: Setup) {
	const { context, stranger } = await invited(setup);
	const device = await enroll(setup, LEGACY, null);
	await context.sql(`INSERT INTO coordinator_space_audience_entries VALUES
	 ('${TARGET.scopeId}', 'device', '${LEGACY}', '${fingerprintPublicKey(device.publicKey)}', NULL)`);
	await membership(setup, TARGET.scopeId, LEGACY);
	return { context, stranger, device };
}

const accessOf = async ({ sql }: Context, deviceId: string) =>
	(
		await sql(
			`SELECT status FROM coordinator_scope_memberships WHERE device_id = '${deviceId}'
			 AND scope_id = '${TARGET.scopeId}'`,
		)
	).map((found) => found.status);

function registerOwnerless(run: Run) {
	it.each([["checked"], ["unchecked"]])(
		"ends an ownerless device's access and cancels nothing, with invitations %s",
		(invitations) =>
			run(async (setup) => {
				const { context, stranger } = await listsOwnerless(setup);
				if (invitations === "unchecked") await foreignTrigger(context);

				const { preview, committed } = await save(context, "take out");

				expect(preview).not.toHaveProperty("invitations");
				expect(committed).toMatchObject({ kind: "committed" });
				expect(committed).not.toHaveProperty("invitations");
				expect(await accessOf(context, LEGACY)).toEqual(["revoked"]);
				expect(await stateOf(context, context.id)).toBe("claimed");
				expect(await stateOf(context, stranger)).toBe("invited");
			}),
	);

	it("refuses the approval of an earlier invitation claimed on that device afterwards", () =>
		run(async (setup) => {
			const { context, device } = await listsOwnerless(setup);
			const open = await invite(context.t, 3_600_000, { kind: "space", id: TARGET.scopeId });
			await save(context, "take out");
			const pending = await toProvider(context.t, open.token, device, cookieJar(), "Old laptop");
			await finish(context.t, pending, { sub: "subject-linked-normal" });
			const request = { ...context.request, invitationId: open.id };

			const preview = await approval(context, (ops) => ops.preview(request));

			const reason = "access_removed_after_invitation";
			expect(preview).toMatchObject({ kind: "refused", reason });
		}));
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
	registerOwnerless(run);
	registerRemovedDevices(run);
	registerUnknownOwners(run);
}
