/**
 * Sets this device up after the coordinator put its person on a Team: the local person becomes the
 * one that the coordinator knows, and the config names the coordinator and the group. Each step can
 * run again, so a stop in the middle is finished by the next try, or by the start of the Viewer.
 */
import {
	prepareStoreForJoin,
	readInviteConfig,
	updateInviteConfig,
} from "./coordinator-actions.js";
import {
	applyLocalIdentitySwitch,
	completeLocalIdentitySwitch,
	markLocalIdentitySwitchBound,
	readOpenLocalIdentitySwitch,
	recordLocalIdentitySwitch,
} from "./local-identity-switch.js";
import type { AcceptedInvitation } from "./person-invitation-store.js";
import type { MemoryStore } from "./store.js";
import { loadPublicKey } from "./sync-identity.js";

/** The codemem installation that the person accepts on. */
export interface InvitedInstallation {
	readonly store: MemoryStore;
	readonly keysDir?: string;
	readonly configPath?: string;
}

const NO_REVIEW = "person-invitation";

export const joiningDevice = ({ store, keysDir }: InvitedInstallation) => ({
	deviceId: store.deviceId,
	dbPath: store.dbPath,
	keysDir,
});

function switchPerson(
	{ store, keysDir, configPath }: InvitedInstallation,
	{ key, origin, createdAt }: AcceptedInvitation,
	{ groupId, identityId }: { groupId: string; identityId: string },
): void {
	const { db, deviceId } = store;
	const attemptId = `person-invitation:${key}`;
	const context = { configPath };
	if (readOpenLocalIdentitySwitch(db)?.attemptId !== attemptId) {
		if (store.actorId === identityId) return;
		const people = { deviceId, previousIdentityId: store.actorId, targetIdentityId: identityId };
		// The coordinator has already saved this, so the switch never waits for an answer.
		db.transaction(() => {
			recordLocalIdentitySwitch(
				db,
				{
					...people,
					attemptId,
					coordinatorOrigin: origin,
					groupId,
					reviewDigest: NO_REVIEW,
					// Nothing expires here. A repeat has to record the same value.
					expiresAtMs: Date.parse(createdAt),
				},
				context,
			);
			markLocalIdentitySwitchBound(db, {
				...people,
				attemptId,
				bindingId: attemptId,
				enrollmentCount: 1,
				finalizedAtMs: Date.now(),
			});
		}).immediate();
	}
	const expectedPublicKey = loadPublicKey(keysDir) ?? "";
	applyLocalIdentitySwitch(
		db,
		{ attemptId, displayName: store.actorDisplayName, expectedPublicKey },
		context,
	);
	completeLocalIdentitySwitch(db, { attemptId, configPath });
	if (!store.refreshPersistedLocalIdentity(identityId))
		throw new Error("person_invitation_person_not_switched");
}

/** Throws when something on this device is in the way. What the coordinator saved stays saved. */
export function setUpJoinedDevice(
	installation: InvitedInstallation,
	invitation: AcceptedInvitation,
	joined: { groupId: string; identityId: string },
): void {
	// The person agreed to this when they opened the link. It waits until now, because an invitation
	// that nobody approves must not turn off sync with the devices that are paired today.
	prepareStoreForJoin({
		device: joiningDevice(installation),
		confirmed: true,
		config: readInviteConfig(installation.configPath),
	});
	switchPerson(installation, invitation, joined);
	updateInviteConfig({
		configPath: installation.configPath,
		coordinatorUrl: invitation.origin,
		groupId: joined.groupId,
		enableSync: true,
	});
}
