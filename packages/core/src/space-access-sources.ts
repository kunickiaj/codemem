/* What gives a device access to a Space besides its own entry, and which command ends that. */

import {
	coordinatorReadTeamRosterAction,
	type SpaceAudienceView,
} from "./coordinator-access-edit-client.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { CoordinatorEnrollment } from "./coordinator-store-contract.js";
import type { Database } from "./db.js";
import { teamDevices } from "./team-roster-devices.js";

export interface AccessSource {
	readonly kind: "team" | "person";
	readonly id: string;
}

/** How to end access that was found. `instead` says why there is no command. */
export interface AccessEnding {
	/** What gives the access and what else the command ends. Null for a device's own entry. */
	readonly through?: string | null;
	readonly command: string | null;
	readonly instead: string | null;
}

/** Names come from other devices and reach a terminal. */
export const printable = (value: string) =>
	value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ");

/** A value that every shell passes on as it is, and no command reads as an option. */
const PLAIN = /^\w[\w.:@/+=-]*$/u;

export const isPlain = (...ids: readonly string[]) => ids.every((id) => PLAIN.test(id));

export const NO_COMMAND =
	"No command is shown, because one of its IDs holds characters that a shell could read differently.";

/**
 * The Team or person that admits each device. A Team comes first, because excluding a device from
 * a Team ends its access whichever entry gives it.
 */
export async function readAccessSources(
	target: AccessAdminTarget,
	{ groupId, entries }: Pick<SpaceAudienceView, "groupId" | "entries">,
	enrolled: readonly CoordinatorEnrollment[],
): Promise<ReadonlyMap<string, AccessSource>> {
	const sources = new Map<string, AccessSource>();
	const people = new Set(entries.flatMap((e) => (e.kind === "identity" ? [e.identityId] : [])));
	for (const { device_id: deviceId, ownership_identity_id: id } of enrolled)
		if (id && people.has(id)) sources.set(deviceId, { kind: "person", id });
	for (const entry of entries) {
		if (entry.kind !== "team") continue;
		const { teamId } = entry;
		const roster = await coordinatorReadTeamRosterAction(target, { groupId, teamId });
		if (!roster.contents) continue;
		for (const { deviceId, state } of teamDevices(roster, roster.contents).devices)
			if (state === "included") sources.set(deviceId, { kind: "team", id: teamId });
	}
	return sources;
}

const NAME_SQL = {
	team: "SELECT display_name FROM policy_teams WHERE team_id = ?",
	person: "SELECT display_name FROM actors WHERE actor_id = ?",
};

function nameOf(db: Database, { kind, id }: AccessSource): string {
	const name = db.prepare(NAME_SQL[kind]).pluck().get(id);
	return name && name !== id ? `"${printable(String(name))}" (${printable(id)})` : printable(id);
}

/** Both commands show who loses access and ask before they save. */
export function howToEndSharedAccess(
	db: Database,
	{ groupId, scopeId, deviceId }: { groupId: string; scopeId: string; deviceId: string },
	source: AccessSource,
	{ hasOwnEntry }: { readonly hasOwnEntry: boolean },
): AccessEnding {
	const { kind, id } = source;
	const name = nameOf(db, source);
	const gives =
		kind === "team"
			? `It has access through Team ${name}.`
			: `It has access because the Space is shared with its owner, ${name}.`;
	if (!isPlain(groupId, scopeId, deviceId, id))
		return { through: gives, command: null, instead: NO_COMMAND };
	if (kind === "team")
		return {
			through: `${gives} The command excludes the device from the Team, which ends its access to every Space shared with that Team.`,
			command: `codemem coordinator team exclude ${id} ${deviceId}`,
			instead: null,
		};
	const own = hasOwnEntry ? ` --remove-device ${deviceId}` : "";
	return {
		through: `${gives} The command stops sharing the Space with this person, which also ends access for their other devices. To keep one, add --add-device <device-id>.`,
		command: `codemem coordinator domain access ${groupId} ${scopeId} --remove-person ${id}${own}`,
		instead: null,
	};
}

export function endingText({ through, command, instead }: AccessEnding): string {
	const how = command ? `To end the access: ${command}` : instead;
	return through ? `${through} ${how}` : String(how);
}
