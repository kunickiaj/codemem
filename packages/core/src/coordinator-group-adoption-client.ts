import type { RefusalExport } from "./adoption-refusal-export.js";
import {
	ask,
	audienceEntry,
	count,
	type Fields,
	groupPath,
	list,
	object,
	rosterContents,
	same,
	text,
	textOrNull,
	texts,
} from "./coordinator-access-edit-client.js";
import type { CoordinatorAudienceEntry } from "./coordinator-audience-derivation.js";
import type { AccessAdminTarget } from "./coordinator-signed-admin-request.js";
import type { TeamRosterContents } from "./coordinator-team-roster.js";

/**
 * Something that stops an adoption. The coordinator can be newer than this device, so the kind can
 * be one that it doesn't know. That still is a stop.
 */
export interface AdoptionStopAnswer {
	readonly kind: string;
	readonly scopeId?: string;
	/** The first of the `count` Spaces that an export lacks. */
	readonly scopeIds?: readonly string[];
	readonly deviceId?: string;
	readonly teamId?: string;
	readonly teamIds?: readonly string[];
	readonly reason?: string;
	readonly exportedByDeviceId?: string;
	readonly coordinatorId?: string;
	readonly what?: string;
	readonly count?: number;
	readonly limit?: number;
}

export interface AdoptionPreviewAnswer {
	readonly groupId: string;
	/** The coordinator's own ID. */
	readonly coordinatorId: string | null;
	readonly stops: readonly AdoptionStopAnswer[];
	readonly spaces: readonly {
		readonly scopeId: string;
		readonly entries: readonly CoordinatorAudienceEntry[];
		readonly endings: readonly {
			readonly deviceId: string;
			readonly reason: string;
			readonly teamIds: readonly string[];
		}[];
		readonly deniedForGood: readonly string[];
		readonly waitingForReview: readonly string[];
	}[];
	readonly teams: readonly {
		readonly teamId: string;
		/** Null when the Team gets no roster. `withoutRoster` then says why. */
		readonly contents: TeamRosterContents | null;
		readonly withoutRoster: string | null;
		readonly peopleLeftOff: readonly { readonly identityId: string; readonly reason: string }[];
		readonly reviewsLeftOff: readonly string[];
		readonly deniedForGood: readonly string[];
	}[];
	readonly archivedSpaces: number;
	readonly digest: string;
	/** The whole answer as the coordinator sent it. */
	readonly answer: Fields;
}

const ERRORS = [
	"adoption_invalid",
	"adoption_unavailable",
	"adoption_too_large",
	"group_already_adopted",
	"group_partly_managed",
	"group_archived",
	"group_frozen_for_other_coordinator",
	"space_unusable",
	"adoption_plan_changed",
	"adoption_stopped",
];

const optional = <T>(value: unknown, read: (value: unknown) => T): T | undefined =>
	value === undefined ? undefined : read(value);

function stop(value: unknown): AdoptionStopAnswer {
	const fields = object(value);
	return {
		kind: text(fields.kind),
		scopeId: optional(fields.scope_id, text),
		scopeIds: optional(fields.scope_ids, texts),
		deviceId: optional(fields.device_id, text),
		teamId: optional(fields.team_id, text),
		teamIds: optional(fields.team_ids, texts),
		reason: optional(fields.reason, text),
		exportedByDeviceId: optional(fields.exported_by_device_id, text),
		coordinatorId: optional(fields.coordinator_id, text),
		what: optional(fields.what, text),
		count: optional(fields.count, count),
		limit: optional(fields.limit, count),
	};
}

function space(value: unknown): AdoptionPreviewAnswer["spaces"][number] {
	const fields = object(value);
	return {
		scopeId: text(fields.scope_id),
		entries: list(fields.entries, audienceEntry),
		endings: list(fields.endings, (item) => {
			const ending = object(item);
			return {
				deviceId: text(ending.device_id),
				reason: text(ending.reason),
				teamIds: texts(ending.team_ids),
			};
		}),
		deniedForGood: texts(fields.denied_for_good),
		waitingForReview: texts(fields.waiting_for_review),
	};
}

function team(value: unknown): AdoptionPreviewAnswer["teams"][number] {
	const fields = object(value);
	return {
		teamId: text(fields.team_id),
		contents: fields.contents === null ? null : rosterContents(object(fields.contents)),
		withoutRoster: textOrNull(fields.without_roster),
		peopleLeftOff: list(fields.people_left_off, (item) => {
			const person = object(item);
			return { identityId: text(person.identity_id), reason: text(person.reason) };
		}),
		reviewsLeftOff: texts(fields.reviews_left_off),
		deniedForGood: list(fields.denied_for_good, (item) => text(object(item).device_id)),
	};
}

/** Previews what adopting the group would change. The coordinator stores nothing. */
export function coordinatorPreviewGroupAdoptionAction(
	target: AccessAdminTarget,
	{ groupId, exports }: { groupId: string; exports: readonly RefusalExport[] },
): Promise<AdoptionPreviewAnswer> {
	return ask(target, {
		method: "POST",
		path: `${groupPath(groupId)}/adoption/preview`,
		body: { exports },
		errorCodes: ERRORS,
		read: ({ request_nonce: _nonce, ...answer }) => ({
			groupId: same(answer.group_id, groupId),
			coordinatorId: textOrNull(answer.coordinator_id),
			stops: list(answer.stops, stop),
			spaces: list(answer.spaces, space),
			teams: list(answer.teams, team),
			archivedSpaces: count(answer.archived_spaces),
			digest: text(answer.digest),
			answer,
		}),
	});
}

/**
 * Adopts the group exactly as the preview with this digest showed it. The coordinator refuses when
 * anything has changed since, and then stores nothing. This can't be undone.
 */
export function coordinatorCommitGroupAdoptionAction(
	target: AccessAdminTarget,
	input: { groupId: string; exports: readonly RefusalExport[]; digest: string },
): Promise<{ commitId: string }> {
	const { groupId, exports, digest } = input;
	return ask(target, {
		method: "POST",
		path: `${groupPath(groupId)}/adoption`,
		body: { exports, digest },
		write: true,
		errorCodes: ERRORS,
		read: (answer) => {
			same(answer.group_id, groupId);
			same(answer.digest, digest);
			return { commitId: text(answer.commit_id) };
		},
	});
}
