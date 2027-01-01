/** The table of the Team invitations that someone accepted on this device. */
import type { Database } from "./db.js";

export const ACCEPTED_INVITATION_STATES = [
	/** The person still has to sign in. */
	"sign_in_needed",
	/** A sign-in from this device ended, but not with the invited account. */
	"wrong_account",
	"waiting",
	/** An admin approved. The person has to sign in once more. */
	"approved",
	/** The person is on the Team, and this device is set up for it. */
	"joined",
	"cancelled",
	"expired",
	/** The link can't be used, and this device never got further than that. */
	"unavailable",
] as const;
export type AcceptedInvitationState = (typeof ACCEPTED_INVITATION_STATES)[number];

/** Nothing more happens with these, so their link is deleted. */
export const ENDED_INVITATION_STATES: readonly AcceptedInvitationState[] = [
	"joined",
	"cancelled",
	"expired",
	"unavailable",
];
const sqlList = (states: readonly string[]) => states.map((state) => `'${state}'`).join(", ");
export const ENDED_INVITATIONS_SQL = sqlList(ENDED_INVITATION_STATES);

/** Step 60 of the device store's schema. */
export function addAcceptedInvitationSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS accepted_person_invitations (
			invitation_key TEXT PRIMARY KEY,
			origin TEXT NOT NULL,
			token TEXT,
			state TEXT NOT NULL CHECK (state IN (${sqlList(ACCEPTED_INVITATION_STATES)})),
			coordinator_id TEXT,
			invitation_id TEXT,
			expires_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			CHECK ((state IN (${ENDED_INVITATIONS_SQL})) = (token IS NULL))
		) STRICT;
		-- A link doesn't say what it is for, and a device uses one coordinator. So one is open at a time.
		CREATE UNIQUE INDEX IF NOT EXISTS idx_accepted_person_invitations_open
			ON accepted_person_invitations ((1)) WHERE token IS NOT NULL;
	`);
}
