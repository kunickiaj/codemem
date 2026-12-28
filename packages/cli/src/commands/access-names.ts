/** Display names of devices, people and Teams, as this device and the coordinator know them. */
import { connectReadOnly, coordinatorListDevicesAction, resolveDbPath } from "@codemem/core";
import { resolveDbOpt } from "../shared-options.js";
import { coordinatorTarget, type Options } from "./coordinator-export-refusals.js";

type Names = ReadonlyMap<string, string>;

export interface AccessNames {
	readonly devices: Names;
	readonly people: Names;
	readonly teams: Names;
}

export const plain = (value: string) =>
	value.replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " ").trim() || "(no name)";

/** The name, with the ID when there is one, because the commands take IDs. */
export function nameWithId(names: Names, id: string): string {
	const name = names.get(id);
	return name && name !== id ? `${plain(name)} (${plain(id)})` : plain(id);
}

/** A device's name on the coordinator comes before the one that this device gave it. */
export async function readAccessNames(groupId: string, options: Options): Promise<AccessNames> {
	const enrolled = await coordinatorListDevicesAction({
		groupId,
		includeDisabled: true,
		...coordinatorTarget(options),
	});
	const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
	const read = (sql: string) => new Map(db.prepare(sql).raw().all() as [string, string][]);
	try {
		const devices = read("SELECT peer_device_id, name FROM sync_peers WHERE name IS NOT NULL");
		for (const { device_id, display_name } of enrolled)
			if (display_name) devices.set(device_id, display_name);
		return {
			devices,
			people: read("SELECT actor_id, display_name FROM actors"),
			teams: read("SELECT team_id, display_name FROM policy_teams"),
		};
	} finally {
		db.close();
	}
}

/** A Project's name in quotes, so that it can't pass for a list or for the words around it. */
export const quotedProject = ({ projectName }: { readonly projectName: string }) =>
	JSON.stringify(plain(projectName));
