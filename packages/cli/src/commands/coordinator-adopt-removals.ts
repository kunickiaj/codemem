import {
	coordinatorListTeamMemberRemovalsAction,
	coordinatorRecordTeamMemberRemovalAction,
} from "@codemem/core";
import { type AdoptionNames, nameOf } from "./adoption-preview-text.js";
import { ExportError, runAgain } from "./coordinator-export-refusals.js";
import type { requestPreview } from "./coordinator-preview-adoption.js";

/*
 * Removals from a Team that an admin device knows and the coordinator doesn't. Only the adoption
 * can put a removed person on a Team's roster, where they keep their unreviewed devices out. So
 * these removals have to be on record before it. A Team that gets no roster now can get one later,
 * and then only the record keeps the person off it.
 */

export interface MissingRemoval {
	readonly teamId: string;
	readonly identityId: string;
}

type Previewed = Awaited<ReturnType<typeof requestPreview>>;

/** The preview names nobody for a Team without a roster, so these come from the admin devices. */
async function missingWithoutRoster({
	groupId,
	target: { remoteUrl, adminSecret },
	exports,
	preview,
}: Previewed): Promise<MissingRemoval[]> {
	// The preview lists this group's Teams, also one that only the coordinator knows to be in it.
	const withoutRoster = new Set(
		preview.teams.filter((team) => team.withoutRoster !== null).map(({ teamId }) => teamId),
	);
	const known = new Map<string, MissingRemoval>();
	for (const { teamId, removedIdentityIds } of exports.flatMap(({ teams }) => teams)) {
		if (!withoutRoster.has(teamId)) continue;
		for (const identityId of removedIdentityIds)
			known.set(JSON.stringify([teamId, identityId]), { teamId, identityId });
	}
	if (known.size === 0) return [];
	const recorded = await coordinatorListTeamMemberRemovalsAction({
		groupId,
		remoteUrl,
		adminSecret,
	});
	for (const { team_id, identity_id } of recorded)
		known.delete(JSON.stringify([team_id, identity_id]));
	return [...known.values()];
}

export async function missingRemovals(previewed: Previewed): Promise<MissingRemoval[]> {
	const named = previewed.preview.teams.flatMap(({ teamId, peopleLeftOff }) =>
		peopleLeftOff
			.filter(({ reason }) => reason === "removal_not_recorded")
			.map(({ identityId }) => ({ teamId, identityId })),
	);
	return [...named, ...(await missingWithoutRoster(previewed))];
}

export function missingRemovalsText(
	removals: readonly MissingRemoval[],
	{ people, teams }: AdoptionNames,
): string {
	return [
		"An admin device has these people as removed, but the coordinator doesn't:",
		...removals.map(
			({ teamId, identityId }) =>
				`  ${nameOf(people, identityId)}, from Team "${nameOf(teams, teamId)}"`,
		),
	].join("\n");
}

/** Recording a removal again changes nothing, so a run that stopped halfway can be repeated. */
export async function recordMissingRemovals(
	{ groupId, target }: Previewed,
	removals: readonly MissingRemoval[],
): Promise<void> {
	const { remoteUrl, adminSecret, device } = target;
	for (const removal of removals) {
		try {
			await coordinatorRecordTeamMemberRemovalAction(
				{ remoteUrl, adminSecret },
				{ groupId, ...removal, removedByDeviceId: device.deviceId },
			);
		} catch (error) {
			throw new ExportError(
				"removals_not_recorded",
				`The coordinator didn't confirm every removal, so it may have only some of them on record. The group isn't adopted. ${runAgain(error)}`,
			);
		}
	}
}
