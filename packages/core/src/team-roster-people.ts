import { askWithin } from "./admin-work.js";
import type { TeamRosterAccessView } from "./coordinator-access-edit-client.js";
import { coordinatorListDevicesAction } from "./coordinator-actions.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { Database } from "./db.js";
import { isHumanPresentationName } from "./project-invite-identity.js";
import { isTeamMemberRemoved } from "./team-member-removal-lookup.js";
import { isOwned } from "./team-roster-devices.js";

/*
 * The people on a Team's roster whom this admin device doesn't know. Someone who joins by email
 * signs in with the coordinator, so nothing else brings them here. Without a record of the person
 * an admin can't see who they are, remove them, or add them to another Team.
 *
 * The record is a name for the coordinator's ID. It isn't a membership, and it gives no device or
 * memory to the person.
 */

const FALLBACK_NAME = "Team member";

/** Leaves room for the ID behind a name that is taken. Other names can have 120 characters. */
const MAX_NAME_LENGTH = 80;

const isKnown = (db: Database, identityId: string) =>
	db.prepare("SELECT 1 FROM actors WHERE actor_id = ?").get(identityId) !== undefined;

/** Members without a record here who have a device that the coordinator confirms as theirs. */
function unknownMembers(db: Database, view: TeamRosterAccessView): string[] {
	const removed = new Set(view.removedIdentityIds);
	const confirmed = new Set(view.devices.filter(isOwned).map(({ identityId }) => identityId));
	return (view.contents?.memberIdentityIds ?? []).filter(
		(identityId) =>
			confirmed.has(identityId) &&
			!removed.has(identityId) &&
			!isTeamMemberRemoved(db, view.teamId, identityId) &&
			!isKnown(db, identityId),
	);
}

/** What the coordinator calls each device, by its ID. */
export type DeviceNames = ReadonlyMap<string, string | null>;

/**
 * Asks for the devices' names, which the roster doesn't have, and only when somebody new needs one.
 * Null when the coordinator doesn't say. Nobody is recorded then, and the next turn asks again.
 */
export async function namesForNewPeople(
	{ db, target }: { readonly db: Database; readonly target: AccessAdminTarget },
	view: TeamRosterAccessView,
): Promise<DeviceNames | null> {
	if (unknownMembers(db, view).length === 0) return null;
	const { remoteUrl, adminSecret, work } = target;
	const { groupId } = view;
	try {
		const enrolled = await askWithin(work, () =>
			coordinatorListDevicesAction({ groupId, remoteUrl, adminSecret, includeDisabled: true }),
		);
		return new Map(enrolled.map((row) => [row.device_id, row.display_name]));
	} catch {
		return null;
	}
}

/** Somebody else chose the device's name, so it can't hide characters or fill the page. */
function readableName(deviceName: string | null | undefined): string {
	const shown = (deviceName ?? "")
		.normalize("NFKC")
		.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
		.replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	const name = [...shown].slice(0, MAX_NAME_LENGTH).join("").trim();
	return /[\p{L}\p{N}]/u.test(name) && isHumanPresentationName(name) ? name : FALLBACK_NAME;
}

const comparable = (name: string) =>
	name
		.normalize("NFKC")
		.replace(/[\p{C}\p{Default_Ignorable_Code_Point}\s]/gu, "")
		.toLowerCase();

/** The name, with the start of the person's ID behind it when somebody here has the same name. */
function nameNobodyHas(db: Database, identityId: string, name: string): string {
	const names = db.prepare("SELECT display_name FROM actors").pluck().all() as string[];
	const taken = new Set(names.map(comparable));
	if (!taken.has(comparable(name))) return name;
	const id = identityId.replace(/^(?:identity-invited-|identity-|local:)/u, "");
	let length = 8;
	const withId = () => `${name} (${id.slice(0, length)})`;
	while (taken.has(comparable(withId())) && length < id.length) length += 1;
	return withId();
}

/**
 * Records each new person of the Team, named after one of their devices until an admin renames them.
 * Call it in the transaction that records the roster. It reads again who is new and who was removed,
 * because both can have changed since the coordinator was asked. It never touches a record that exists.
 */
export function recordNewPeople(
	db: Database,
	view: TeamRosterAccessView,
	names: DeviceNames,
): void {
	for (const identityId of unknownMembers(db, view)) {
		const [device] = view.devices
			.filter((each) => isOwned(each) && each.identityId === identityId && names.has(each.deviceId))
			.toSorted(
				(a, b) => Number(b.enabled) - Number(a.enabled) || (a.deviceId < b.deviceId ? -1 : 1),
			);
		// The device was enrolled after the names were read. The next turn has it.
		if (!device) continue;
		const now = new Date().toISOString();
		db.prepare(
			`INSERT INTO actors(actor_id, display_name, is_local, status, merged_into_actor_id,
			 created_at, updated_at) VALUES (?, ?, 0, 'active', NULL, ?, ?)
			 ON CONFLICT(actor_id) DO NOTHING`,
		).run(
			identityId,
			nameNobodyHas(db, identityId, readableName(names.get(device.deviceId))),
			now,
			now,
		);
	}
}
