import {
	connectReadOnly,
	coordinatorListDevicesAction,
	coordinatorListTeamMemberRemovalsAction,
	devicesOfRemovedPeople,
	resolveDbPath,
} from "@codemem/core";
import { resolveDbOpt } from "../shared-options.js";
import { type AdoptionNames, nameOf } from "./adoption-preview-text.js";
import type { AdoptionOptions, requestPreview } from "./coordinator-preview-adoption.js";

/*
 * Devices of people who were removed from a Team, and that the adoption gives an entry of their
 * own. Until the adoption, an admin device can refuse them. Afterwards the coordinator's member
 * list decides, so the admin has to say yes to each of them first.
 */

export interface RemovedPersonsAccess {
	readonly deviceId: string;
	readonly identityId: string;
	readonly scopeIds: readonly string[];
}

/** Throws when the coordinator can't say who was removed, or whose devices these are. */
export async function removedPeoplesAccess(
	{ groupId, target, exports, preview }: Awaited<ReturnType<typeof requestPreview>>,
	options: AdoptionOptions,
): Promise<RemovedPersonsAccess[]> {
	const { remoteUrl, adminSecret } = target;
	const from = { groupId, remoteUrl, adminSecret };
	const enrolled = await coordinatorListDevicesAction({ ...from, includeDisabled: true });
	const recorded = await coordinatorListTeamMemberRemovalsAction(from);
	const removed = [
		...recorded.map(({ identity_id }) => identity_id),
		// A preview doesn't record the removals that only an admin device knows.
		...exports.flatMap(({ teams }) => teams.flatMap((team) => team.removedIdentityIds)),
	];
	const db = connectReadOnly(resolveDbPath(resolveDbOpt(options)));
	try {
		const owners = devicesOfRemovedPeople(
			db,
			enrolled,
			removed.map((identity_id) => ({ identity_id, removed_at: "any" })),
		);
		const spacesOf = (deviceId: string) =>
			preview.spaces
				.filter(({ entries }) =>
					entries.some((entry) => entry.kind === "device" && entry.deviceId === deviceId),
				)
				.map(({ scopeId }) => scopeId);
		return [...owners]
			.map(([deviceId, { identityId }]) => ({ deviceId, identityId, scopeIds: spacesOf(deviceId) }))
			.filter(({ scopeIds }) => scopeIds.length > 0)
			.sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
	} finally {
		db.close();
	}
}

/** An ID that every shell passes on as it is. A command with another one could run something else. */
const PLAIN = /^\w[\w.:@/+=-]*$/u;

/** Which options the admin has to repeat, because the command would use other files without them. */
function repeatOptionsText({ db, dbPath, config, keysDir }: AdoptionOptions): string[] {
	const given = [
		...(db || dbPath ? ["--db-path"] : []),
		...(config ? ["--config"] : []),
		...(keysDir ? ["--keys-dir"] : []),
	];
	if (given.length === 0) return [];
	const names = new Intl.ListFormat("en").format(given);
	return [
		`    Run it with the same ${names} ${given.length > 1 ? "options" : "option"} as this one.`,
	];
}

/** Access that nobody was asked about, with the command that ends it. */
export function unconfirmedAccessText(
	groupId: string,
	access: readonly RemovedPersonsAccess[],
	{ devices, people, spaces }: AdoptionNames,
	options: AdoptionOptions,
): string {
	const repeat = repeatOptionsText(options);
	const lines = access.flatMap(({ deviceId, identityId, scopeIds }) =>
		scopeIds.flatMap((scopeId) => {
			const isPlain = [groupId, scopeId, deviceId].every((id) => PLAIN.test(id));
			const [group, space, device] = isPlain
				? [groupId, scopeId, deviceId]
				: ["<group>", "<Space ID>", "<device ID>"];
			return [
				`  ${nameOf(devices, deviceId)}, of ${nameOf(people, identityId)}: "${nameOf(spaces, scopeId)}"`,
				`    To end the access: codemem coordinator domain access ${group} ${space} --remove-device ${device}`,
				...repeat,
			];
		}),
	);
	return [
		"Something changed while the group was adopted. You weren't asked about these devices of people who were removed from a Team, and they have access:",
		...lines,
	].join("\n");
}

export function removedPeoplesAccessText(
	access: readonly RemovedPersonsAccess[],
	{ devices, people, spaces }: AdoptionNames,
): string {
	const lines = access.map(({ deviceId, identityId, scopeIds }) => {
		const names = scopeIds.map((id) => `"${nameOf(spaces, id)}"`).join(", ");
		return `  ${nameOf(devices, deviceId)}, of ${nameOf(people, identityId)}: ${names}`;
	});
	return [
		"These devices belong to people who were removed from a Team, and would have access after the adoption:",
		...lines,
	].join("\n");
}
