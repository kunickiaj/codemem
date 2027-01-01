/**
 * The text of migration 0074, and whether a store has what it installs. A Space invitation's
 * first-time approval needs it. Team invitations work with or without it. SQLite startup runs it on
 * storage that it installed earlier.
 */
import {
	INVITATION_LINK_REVIEW_SPACE_TRIGGERS_SQL,
	INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL,
	SQLITE_INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL,
} from "./coordinator-invitation-link-review-schema.js";
import {
	INVITATION_TEAM_NAME_SPACE_TRIGGERS_SQL,
	INVITATION_TEAM_NAME_SPACES_PRESENT_SQL,
	SQLITE_INVITATION_TEAM_NAME_SPACES_PRESENT_SQL,
} from "./coordinator-invitation-team-name.js";

const both = (reviews: string, names: string) =>
	`(SELECT present FROM (${reviews})) IS 1 AND (SELECT present FROM (${names})) IS 1`;

/** True only while the review and name storage both accept Space invitations, exactly as shipped. */
export const invitationSpacesPresent = (checkTemp: boolean | undefined) =>
	checkTemp
		? both(
				SQLITE_INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL,
				SQLITE_INVITATION_TEAM_NAME_SPACES_PRESENT_SQL,
			)
		: both(INVITATION_LINK_REVIEW_SPACES_PRESENT_SQL, INVITATION_TEAM_NAME_SPACES_PRESENT_SQL);

/** The last statement fails the migration unless both tables end as shipped. */
export const INVITATION_SPACE_MIGRATION_SQL = `-- A first-time approval's review and name can be for a Space invitation too. Only these two
-- triggers change, each in one condition. No table and no row changes.
${INVITATION_LINK_REVIEW_SPACE_TRIGGERS_SQL}

${INVITATION_TEAM_NAME_SPACE_TRIGGERS_SQL}

SELECT CASE WHEN ${invitationSpacesPresent(false)}
 THEN 1 ELSE json('invitation_space_schema_conflict') END AS installed;
`;
