/**
 * Sets this device up after the coordinator put its person on a Team: the local person becomes the
 * one that the coordinator knows, and the config names the coordinator and the group. Each step can
 * run again, so a stop in the middle is finished by the next try, or by the start of the Viewer.
 */
import {
	assertInviteConfigCompatibility,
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
import { type AcceptedInvitation, readAcceptedInvitation } from "./person-invitation-store.js";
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

/**
 * Has to come before each request that can add this device's key to the coordinator: its answer can
 * get lost. The person agreed to it when they opened the link. Throws when this device can't join.
 */
export function prepareToJoin(
	installation: InvitedInstallation,
	{ origin }: AcceptedInvitation,
): void {
	const config = readInviteConfig(installation.configPath);
	assertInviteConfigCompatibility(config, { coordinatorUrl: origin });
	prepareStoreForJoin({ device: joiningDevice(installation), confirmed: true, config });
}

type Joined = { readonly groupId: string; readonly identityId: string };
const attemptOf = ({ key }: AcceptedInvitation) => `person-invitation:${key}`;

/**
 * False when this device already has the right person. Names the coordinator in the config and
 * records the switch together, so a config that changed meanwhile leaves this device as it was. Once
 * both are saved, the setup finishes even if the link is removed in between: the coordinator has put
 * the person on the Team, so removing the link is then the same as removing it after joining.
 */
function startSwitch(
	{ store, configPath }: InvitedInstallation,
	invitation: AcceptedInvitation,
	{ groupId, identityId }: Joined,
): boolean {
	const { db, deviceId } = store;
	const { key, origin, createdAt } = invitation;
	const attemptId = attemptOf(invitation);
	const context = { configPath };
	const people = { deviceId, previousIdentityId: store.actorId, targetIdentityId: identityId };
	return db
		.transaction(() => {
			// Another process may have removed or replaced the link since the coordinator was asked.
			if (!readAcceptedInvitation(db, key)?.token) throw new Error("person_invitation_removed");
			const nameCoordinator = () =>
				updateInviteConfig({ configPath, coordinatorUrl: origin, groupId, enableSync: true });
			if (store.actorId === identityId) {
				nameCoordinator();
				return false;
			}
			// The coordinator has already saved this, so the switch never waits for an answer.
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
			// Comes last, because a rollback doesn't undo the file.
			nameCoordinator();
			return true;
		})
		.immediate();
}

function switchPerson(
	installation: InvitedInstallation,
	invitation: AcceptedInvitation,
	joined: Joined,
): void {
	const { store, keysDir, configPath } = installation;
	const { db } = store;
	const { identityId } = joined;
	const attemptId = attemptOf(invitation);
	const started = readOpenLocalIdentitySwitch(db)?.attemptId === attemptId;
	if (!started && !startSwitch(installation, invitation, joined)) return;
	const expectedPublicKey = loadPublicKey(keysDir) ?? "";
	applyLocalIdentitySwitch(
		db,
		{ attemptId, displayName: store.actorDisplayName, expectedPublicKey },
		{ configPath },
	);
	completeLocalIdentitySwitch(db, { attemptId, configPath });
	if (!store.refreshPersistedLocalIdentity(identityId))
		throw new Error("person_invitation_person_not_switched");
}

/** Throws when something on this device is in the way. What the coordinator saved stays saved. */
export function setUpJoinedDevice(
	installation: InvitedInstallation,
	invitation: AcceptedInvitation,
	joined: Joined,
): void {
	// Checks the config too, before anything here changes.
	prepareToJoin(installation, invitation);
	switchPerson(installation, invitation, joined);
}
