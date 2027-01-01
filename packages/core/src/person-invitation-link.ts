/** Reading a Team invitation link that a person pastes into codemem. */
import { createHash } from "node:crypto";
import { PERSON_INVITATION_LINK_PATH } from "./coordinator-person-invitation.js";
import { coordinatorUrlRefusal } from "./coordinator-url-policy.js";

/** Whether this codemem accepts these links. It stays off until the whole flow has been tested. */
export const PERSON_INVITATION_LINKS_ACCEPTED: boolean = false;

export interface PersonInvitationLink {
	/** The coordinator's address. */
	readonly origin: string;
	/** A secret. Never log it or put it into an error. */
	readonly token: string;
}

/**
 * Null for anything else, such as an older invitation or a pairing code. It contacts nobody. An
 * address that this device must not use as a coordinator isn't a link either.
 */
export function parsePersonInvitationLink(value: unknown): PersonInvitationLink | null {
	if (typeof value !== "string" || value.length > 2048) return null;
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return null;
	}
	const token = url.hash.slice(1);
	if (url.pathname !== PERSON_INVITATION_LINK_PATH || url.search) return null;
	if (!/^[A-Za-z0-9_-]{43}$/u.test(token) || coordinatorUrlRefusal(url.href)) return null;
	return { origin: url.origin, token };
}

/** Names an invitation on this device without its secret. */
export const personInvitationKey = ({ origin, token }: PersonInvitationLink): string =>
	createHash("sha256")
		.update(JSON.stringify(["codemem-accepted-invitation-v1", origin, token]))
		.digest("hex");
