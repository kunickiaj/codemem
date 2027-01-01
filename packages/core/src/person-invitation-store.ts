/**
 * The Team invitations that someone accepted on this device. An admin can take days to approve, so
 * the link has to outlive a restart. The Team's name is never stored here: this device learns it
 * only from the answer that says it joined.
 */
import type { Database } from "./db.js";
import { type PersonInvitationLink, personInvitationKey } from "./person-invitation-link.js";
import {
	type AcceptedInvitationState,
	ENDED_INVITATIONS_SQL as ENDED,
} from "./person-invitation-store-schema.js";

export interface AcceptedInvitation {
	readonly key: string;
	readonly origin: string;
	/** A secret. Null once the invitation ended in any way, because nothing needs the link any more. */
	readonly token: string | null;
	readonly state: AcceptedInvitationState;
	readonly coordinatorId: string | null;
	readonly invitationId: string | null;
	readonly expiresAt: string | null;
	readonly createdAt: string;
}

const COLUMNS = `invitation_key AS key, origin, token, state, coordinator_id AS coordinatorId,
 invitation_id AS invitationId, expires_at AS expiresAt, created_at AS createdAt`;

export const readAcceptedInvitation = (db: Database, key: string): AcceptedInvitation | null =>
	(db
		.prepare(`SELECT ${COLUMNS} FROM accepted_person_invitations WHERE invitation_key = ?`)
		.get(key) as AcceptedInvitation | undefined) ?? null;

/** Newest first. */
export const listAcceptedInvitations = (db: Database): AcceptedInvitation[] =>
	db
		.prepare(
			`SELECT ${COLUMNS} FROM accepted_person_invitations ORDER BY created_at DESC, invitation_key`,
		)
		.all() as AcceptedInvitation[];

/** The one that this device still follows. */
export const readOpenInvitation = (db: Database): AcceptedInvitation | null =>
	listAcceptedInvitations(db).find(({ token }) => token !== null) ?? null;

/** Another invitation is open. The person has to say whether the new link takes its place. */
export class InvitationReplacementRequiredError extends Error {
	constructor() {
		super("invitation_replacement_required");
		this.name = "InvitationReplacementRequiredError";
	}
}

/**
 * Keeps the row of a link that was opened before, with how far it got. One that ended without a join
 * starts over, because the coordinator's answer can change: it also refuses a device whose clock is
 * wrong. Another open one is only forgotten on this device when `replaceOpen` says so.
 */
export function saveAcceptedInvitation(
	db: Database,
	link: PersonInvitationLink,
	{ replaceOpen }: { readonly replaceOpen: boolean },
): AcceptedInvitation {
	const key = personInvitationKey(link);
	return db
		.transaction(() => {
			const known = readAcceptedInvitation(db, key);
			if (known && (known.token !== null || known.state === "joined")) return known;
			const open = readOpenInvitation(db);
			if (open && !replaceOpen) throw new InvitationReplacementRequiredError();
			if (known) forgetAcceptedInvitation(db, key);
			if (open) forgetAcceptedInvitation(db, open.key);
			const now = new Date().toISOString();
			db.prepare(
				`INSERT INTO accepted_person_invitations (invitation_key, origin, token, state,
				 created_at, updated_at) VALUES (?, ?, ?, 'sign_in_needed', ?, ?)`,
			).run(key, link.origin, link.token, now, now);
			const saved = readAcceptedInvitation(db, key);
			if (!saved) throw new Error("accepted_invitation_not_saved");
			return saved;
		})
		.immediate();
}

export type AcceptedInvitationProgress = Pick<AcceptedInvitation, "state"> &
	Partial<Pick<AcceptedInvitation, "coordinatorId" | "invitationId" | "expiresAt">>;

/** Saves how far the invitation is. What an answer leaves out stays. An ended one doesn't go back. */
export function updateAcceptedInvitation(
	db: Database,
	key: string,
	progress: AcceptedInvitationProgress,
): AcceptedInvitation | null {
	db.prepare(
		`UPDATE accepted_person_invitations SET state = ?, token = CASE WHEN ? IN (${ENDED}) THEN NULL ELSE token END,
		 coordinator_id = coalesce(?, coordinator_id), invitation_id = coalesce(?, invitation_id),
		 expires_at = coalesce(?, expires_at), updated_at = ?
		 WHERE invitation_key = ? AND token IS NOT NULL`,
	).run(
		progress.state,
		progress.state,
		progress.coordinatorId ?? null,
		progress.invitationId ?? null,
		progress.expiresAt ?? null,
		new Date().toISOString(),
		key,
	);
	return readAcceptedInvitation(db, key);
}

/** Removes it from this device only. The coordinator isn't told. */
export const forgetAcceptedInvitation = (db: Database, key: string): boolean =>
	db.prepare("DELETE FROM accepted_person_invitations WHERE invitation_key = ?").run(key)
		.changes === 1;

const KEPT_MS = 30 * 86_400_000;

/**
 * Deletes ended rows after 30 days. An open link goes 30 days after it expired, or after it was
 * opened when nobody knows when it expires, even if the coordinator never said how it ended.
 */
export function clearOldInvitations(db: Database, now: number): void {
	const before = new Date(now - KEPT_MS).toISOString();
	db.prepare(
		`DELETE FROM accepted_person_invitations WHERE CASE WHEN token IS NULL THEN updated_at
		 ELSE coalesce(expires_at, created_at) END <= ?`,
	).run(before);
}
