import { expect, it } from "vitest";
import {
	type RevocationFixture,
	revocationInput,
} from "./coordinator-device-revocation-test-harness.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { UNRELATED_PUBLIC_KEY } from "./coordinator-enrollment-revocation-test-harness.js";
import {
	type ClosedState,
	closeGroup,
	refusalCode,
} from "./coordinator-group-access-gate-test-harness.js";
import type { FenceFixture } from "./coordinator-legacy-membership-fence-test-harness.js";
import { projectInvite } from "./coordinator-project-revocation-test-harness.js";
import { recipientInvite } from "./coordinator-recipient-revocation-test-harness.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

type WithFixture = (use: (f: FenceFixture) => Promise<void>) => Promise<void>;
type Act = (store: CoordinatorStore) => Promise<unknown>;
interface Subject {
	groupId: string;
	deviceId: string;
	scopeId: string;
}

const device = (deviceId: string, publicKey = CANONICAL_PUBLIC_KEY) => ({
	deviceId,
	publicKey,
	fingerprint: fingerprintPublicKey(publicKey),
});

const inviteFixture = (f: FenceFixture, { groupId, deviceId }: Subject): RevocationFixture => ({
	store: f.store as RevocationFixture["store"],
	input: { ...revocationInput(), groupId, deviceId },
	exec: f.exec,
	rows: (table) => f.rows(`SELECT * FROM ${table}`),
});

const olderInvite = (f: FenceFixture, groupId: string, policy: string) =>
	f.store.createInvite({ groupId, policy, expiresAt: "2099-01-01T00:00:00Z" });

async function joinRequest(f: FenceFixture, { groupId, deviceId }: Subject): Promise<Act> {
	const invite = await olderInvite(f, groupId, "approval_required");
	const request = await f.store.createJoinRequest({
		...device(deviceId),
		groupId,
		inviteId: invite.invite_id,
		token: invite.token,
	});
	return (store) => store.reviewJoinRequest({ requestId: request.request_id, approved: true });
}

/** Every change that can make a stored membership count again, up to the change itself. */
export const RESTORING_CHANGES: Record<string, (f: FenceFixture, s: Subject) => Promise<Act>> = {
	"an admin turning a device on": async (f, { groupId, deviceId }) => {
		await f.store.enrollDevice(groupId, device(deviceId));
		await f.store.setDeviceEnabled(groupId, deviceId, false);
		return (store) => store.setDeviceEnabled(groupId, deviceId, true);
	},
	"an admin enrolling a device": async (_f, { groupId, deviceId }) => {
		return (store) => store.enrollDevice(groupId, device(deviceId));
	},
	"an admin replacing a device's key": async (f, { groupId, deviceId }) => {
		await f.store.enrollDevice(groupId, device(deviceId));
		return (store) => store.enrollDevice(groupId, device(deviceId, UNRELATED_PUBLIC_KEY));
	},
	"an older invitation": async (f, { groupId, deviceId }) => {
		const { invite_id: inviteId } = await olderInvite(f, groupId, "auto_admit");
		return (store) => store.enrollDevice(groupId, device(deviceId), { inviteId });
	},
	"an approved join request": joinRequest,
	"an approved join request with another key": async (f, s) => {
		await f.store.enrollDevice(s.groupId, device(s.deviceId, UNRELATED_PUBLIC_KEY));
		return joinRequest(f, s);
	},
	"a Team member invitation": async (f, s) => {
		const { input } = await recipientInvite(inviteFixture(f, s), "team_member");
		return (store) => store.consumeRecipientInvite(input);
	},
	"an add-device invitation": async (f, s) => {
		const { input } = await recipientInvite(inviteFixture(f, s), "add_device");
		return (store) => store.consumeRecipientInvite(input);
	},
	"a Project invitation": async (f, s) => {
		const { input } = await projectInvite(
			inviteFixture(f, s),
			`share_${Buffer.from(s.groupId).toString("hex").padStart(40, "0").slice(-40)}`,
		);
		const recipientActorId = `${s.deviceId}-owner`;
		return (store) => store.consumeProjectInvite({ ...input, recipientActorId });
	},
	"an inactive Space turning active": async (f, { scopeId }) => {
		await f.store.updateScope({ scopeId, status: "inactive" });
		return (store) => store.updateScope({ scopeId, status: "active" });
	},
	"unarchiving the group": async (f, { groupId }) => {
		await f.store.archiveGroup(groupId);
		return (store) => store.unarchiveGroup(groupId);
	},
};
export const CHANGES = Object.keys(RESTORING_CHANGES);
const STATES: ClosedState[] = ["frozen", "adopted"];

/** The subject with a membership that is stored but may not count, and the change that is next. */
export async function arrangeRestoringChange(f: FenceFixture, change: string, prefix: string) {
	const base = `${prefix}-${CHANGES.indexOf(change)}`;
	const subject = {
		groupId: `${base}-group`,
		deviceId: `${base}-device`,
		scopeId: `${base}-space`,
	};
	const { groupId, deviceId, scopeId } = subject;
	await f.store.createGroup(groupId);
	await f.store.createScope({ scopeId, label: "Space", groupId, coordinatorId: "coordinator" });
	await f.exec(
		`INSERT INTO coordinator_scope_memberships
		(scope_id, device_id, status, coordinator_id, group_id, updated_at)
		VALUES (?, ?, 'active', 'coordinator', ?, 'then')`,
		scopeId,
		deviceId,
		groupId,
	);
	const act = await RESTORING_CHANGES[change]?.(f, subject);
	if (!act) throw new Error(`No such change: ${change}`);
	return { ...subject, act };
}

const TABLES = [
	"groups",
	"enrolled_devices",
	"coordinator_invites",
	"coordinator_join_requests",
	"coordinator_scopes",
];
const groupRows = (f: FenceFixture, { groupId, scopeId }: Omit<Subject, "deviceId">) =>
	Promise.all([
		...TABLES.map((table) => f.rows(`SELECT * FROM ${table} WHERE group_id = ?`, groupId)),
		f.rows("SELECT * FROM coordinator_scope_memberships WHERE scope_id = ?", scopeId),
	]);

const outcome = (change: Promise<unknown>) =>
	change.then(
		() => "done",
		(error: { code?: string; message: string }) => error.code ?? error.message,
	);

/** The rules that both stores share. `prefix` keeps IDs apart in a database shared by tests. */
export function registerRestoredAccessContract(withFixture: WithFixture, prefix: string) {
	registerRefusals(withFixture, prefix);
	registerAllowedChanges(withFixture, prefix);
	registerRepeats(withFixture, prefix);
}

function registerRefusals(withFixture: WithFixture, prefix: string) {
	for (const state of STATES)
		it.each(CHANGES)(`refuses %s in a group that is ${state}, until access has ended`, (change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-${state}`);
				await closeGroup(f.exec, s.groupId, state);
				const before = await groupRows(f, s);

				expect(await outcome(s.act(f.store))).toBe(refusalCode(state));
				expect(await groupRows(f, s)).toEqual(before);

				const { scopeId, deviceId } = s;
				await f.store.revokeScopeMembership({ effectId: `${scopeId}-end`, scopeId, deviceId });
				expect(await outcome(s.act(f.store))).toBe("done");
				expect(await groupRows(f, s)).not.toEqual(before);
			}),
		);
}

function registerAllowedChanges(withFixture: WithFixture, prefix: string) {
	it.each(CHANGES)("allows %s in an open group, and after a freeze is cancelled", (change) =>
		withFixture(async (f) => {
			const open = await arrangeRestoringChange(f, change, `${prefix}-open`);
			expect(await outcome(open.act(f.store))).toBe("done");

			const cancelled = await arrangeRestoringChange(f, change, `${prefix}-cancelled`);
			await closeGroup(f.exec, cancelled.groupId, "frozen");
			expect(await outcome(cancelled.act(f.store))).toBe("group_access_frozen");
			await f.exec("DELETE FROM coordinator_group_access WHERE group_id = ?", cancelled.groupId);
			expect(await outcome(cancelled.act(f.store))).toBe("done");
		}),
	);

	it("unarchives a group whose archive time is empty", () =>
		withFixture(async (f) => {
			const groupId = `${prefix}-empty-time`;
			await f.store.createGroup(groupId);
			await f.store.archiveGroup(groupId, "");

			expect(await f.store.unarchiveGroup(groupId)).toBe(true);
			expect(await f.store.getGroup(groupId)).toMatchObject({ archived_at: null });
			expect(await f.store.unarchiveGroup(groupId)).toBe(false);
			expect(await f.store.unarchiveGroup(`${groupId}-missing`)).toBe(false);
		}));

	it("doesn't count a membership of another device or in another group", () =>
		withFixture(async (f) => {
			const other = await arrangeRestoringChange(
				f,
				"an admin enrolling a device",
				`${prefix}-other`,
			);
			const groupId = `${prefix}-elsewhere`;
			await f.store.createGroup(groupId);
			await closeGroup(f.exec, groupId, "frozen");
			await closeGroup(f.exec, other.groupId, "frozen");

			await f.store.enrollDevice(groupId, device(other.deviceId));
			await f.store.enrollDevice(other.groupId, device(`${prefix}-newcomer`));

			expect(await f.store.getEnrollment(groupId, other.deviceId)).toMatchObject({ enabled: 1 });
		}));
}

function registerRepeats(withFixture: WithFixture, prefix: string) {
	it.each(["a Team member invitation", "an add-device invitation", "a Project invitation"])(
		"answers a repeated acceptance of %s in a closed group",
		(change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-repeat`);
				await s.act(f.store);
				await closeGroup(f.exec, s.groupId, "frozen");

				expect(await s.act(f.store)).toMatchObject({ status: "existing" });
			}),
	);

	it("still enrolls a device that is on with the same key, and turns it off", () =>
		withFixture(async (f) => {
			const s = await arrangeRestoringChange(f, "an admin enrolling a device", `${prefix}-same`);
			await s.act(f.store);
			await closeGroup(f.exec, s.groupId, "frozen");

			await f.store.enrollDevice(s.groupId, { ...device(s.deviceId), displayName: "Renamed" });
			expect(await f.store.getEnrollment(s.groupId, s.deviceId)).toMatchObject({
				display_name: "Renamed",
			});
			expect(await f.store.setDeviceEnabled(s.groupId, s.deviceId, false)).toBe(true);
			expect(await f.store.archiveGroup(s.groupId)).toBe(true);
		}));
}

/** D1 reads before its batch, so the group can close in between. `racing` runs the change then. */
export function registerRestoredAccessRaces(
	withFixture: WithFixture,
	racing: (f: FenceFixture, beforeBatch: () => Promise<void>) => CoordinatorStore,
	prefix: string,
) {
	for (const state of STATES)
		it.each(CHANGES)(`writes nothing for %s when the group becomes ${state} first`, (change) =>
			withFixture(async (f) => {
				const s = await arrangeRestoringChange(f, change, `${prefix}-race-${state}`);
				const before = await groupRows(f, s);
				const store = racing(f, () => closeGroup(f.exec, s.groupId, state));

				expect(await outcome(s.act(store))).toBe(refusalCode(state));
				expect(await groupRows(f, s)).toEqual(before);
			}),
		);
}
