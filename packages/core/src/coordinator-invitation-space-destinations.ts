/**
 * Migration 0074 lets the review and name storage of a first-time invitation hold Space invitations
 * too. It changes one condition in one trigger of each, and nothing else.
 */
export const INVITATION_SPACE_MIGRATION = "0074_allow_space_invitation_reviews.sql";

/** A trigger's definition as 0074 stores it. Other definitions are returned as they are. */
export const forSpacesToo = (sql: string) =>
	sql.replace("p.destination_kind = 'team'", "p.destination_kind IN ('team', 'space')");
