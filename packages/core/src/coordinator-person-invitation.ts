/**
 * The admin's invitations that name a person by email, and their opaque links. An invitation
 * gives no access and admits no device. A link holds only a random token, so it names no
 * account, device or destination.
 *
 * Only the token's digest and a sealed copy for re-copying are stored, under the invitation token
 * keys but apart from `coordinator_invites`.
 */
import type { Context, Hono } from "hono";
import type { DeviceAuthLinkDeps } from "./coordinator-device-auth-link.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	deleteEndedTeamNames,
	invitationTeamNamesPresent,
} from "./coordinator-invitation-team-name.js";
import {
	base64UrlEncode,
	type InviteTokenKeyInput,
	InviteTokenKeyring,
} from "./coordinator-invite-token-seal.js";
import {
	PERSON_INVITATION_ENDED_COLUMNS,
	PERSON_INVITATION_PRESENT_SQL,
	SQLITE_PERSON_INVITATION_PRESENT_SQL,
} from "./coordinator-person-invitation-schema.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import {
	TEAM_MEMBERSHIP_HISTORY_HEAD,
	teamMembershipHistoryInstalled,
	teamMembershipHistoryTrusted,
} from "./coordinator-team-membership-history-read.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

/** The version of the requests, responses and links. */
export const PERSON_INVITATION_VERSION = 1;
/**
 * The stored `version` of a new invitation, which never changes after the insert. Its
 * `issued_after_removal_seq` is the newest membership event, from history that the issuing
 * statement trusted. A row of version 1 holds that or the newest legacy removal number, and
 * nothing tells which, so it can never be approved.
 */
export const PERSON_INVITATION_STORAGE_VERSION = 2;
/** The rows this build lists, signs in and ends. A row of any other version is left alone. */
export const KNOWN_STORAGE_VERSIONS = `version IN (1, ${PERSON_INVITATION_STORAGE_VERSION})`;
export const PERSON_INVITATIONS_PATH = "/v1/admin/person-invitations";
export const PERSON_INVITATION_INSPECT_PATH = "/v1/person-invitations/inspect";
/** The path of a link. The token follows in the fragment, which no server receives. */
export const PERSON_INVITATION_LINK_PATH = "/person-invitations/v1";

export interface PersonInvitationInput {
	groupId: string;
	destinationKind: "team" | "space";
	destinationId: string;
	intendedEmail: string;
	expiresAt: string;
}

export interface PersonInvitation {
	invitation_id: string;
	group_id: string;
	destination_kind: string;
	destination_id: string;
	/** Null once the invitation has ended. */
	intended_email: string | null;
	state: "invited" | "claimed" | "approved" | "cancelled";
	created_at: string;
	expires_at: string;
	cancelled_at: string | null;
}

export type PersonInvitationRefusal =
	| "person_invitations_off"
	| "person_invitations_unavailable"
	| "destination_unavailable"
	| "invalid_expires_at"
	| "invitation_not_found"
	| "invitation_approved"
	| "invitation_link_unavailable";

interface Refused {
	kind: "refused";
	reason: PersonInvitationRefusal;
}
const refuse = (reason: PersonInvitationRefusal): Refused => ({ kind: "refused", reason });

const PENDING = "state IN ('invited', 'claimed')";
const TABLE = "main.coordinator_person_invitations";

const SELECT_SQL = `SELECT invitation_id, group_id, destination_kind, destination_id, intended_email,
 state, created_at, expires_at, cancelled_at FROM ${TABLE}
 WHERE ${KNOWN_STORAGE_VERSIONS} AND group_id = ?`;

/** Ends an invitation and keeps nothing about the person. Takes the current time. */
const END_SQL = `UPDATE ${TABLE} SET state = 'cancelled', cancelled_at = ?,
 ${PERSON_INVITATION_ENDED_COLUMNS.map((column) => `${column} = NULL`).join(", ")}`;
/** Ends pending invitations of a group. Takes the current time, then the group. */
export const END_PENDING_SQL = `${END_SQL}
 WHERE ${KNOWN_STORAGE_VERSIONS} AND group_id = ? AND ${PENDING}`;
const CANCEL_SQL = `${END_PENDING_SQL} AND invitation_id = ?`;
/** Runs first in every admin list, create and cancel of a group. */
const EXPIRE_SQL = `${END_PENDING_SQL} AND expires_at <= ?`;

/** The pending invitations of every group whose time is up. */
const EXPIRED = `FROM ${TABLE} WHERE ${KNOWN_STORAGE_VERSIONS} AND ${PENDING} AND expires_at <= ?`;
const COUNT_EXPIRED_SQL = `SELECT count(*) AS expired ${EXPIRED}`;
/** Takes the current time twice, then how many to end at most, the longest expired first. */
const EXPIRE_ANY_GROUP_SQL = `${END_SQL} WHERE invitation_id IN (
 SELECT invitation_id ${EXPIRED} ORDER BY expires_at, invitation_id LIMIT ?)`;

const ADOPTED_GROUP = `main.groups g JOIN main.coordinator_group_access a
  ON a.group_id = g.group_id AND a.state = 'adopted' AND g.archived_at IS NULL`;

/**
 * The revision of a destination that the group `g`, adopted as `a`, can share, and null for any
 * other. A Team needs a finished roster: the audience readers treat revision 0 as unfinished. A
 * Space needs an active coordinator Space with a managed audience.
 */
const shareableRevision = (kind: string, destinationId: string) => `CASE ${kind}
  WHEN 'team' THEN (SELECT t.revision FROM main.coordinator_team_group_bindings b
   JOIN main.coordinator_teams t ON t.team_id = b.team_id AND t.revision > 0
   WHERE b.team_id = ${destinationId} AND b.group_id = g.group_id)
  ELSE (SELECT m.revision FROM main.coordinator_managed_scopes m
   JOIN main.coordinator_scopes s ON s.scope_id = m.scope_id AND s.group_id = m.group_id
    AND s.coordinator_id = m.coordinator_id
   WHERE m.scope_id = ${destinationId} AND m.group_id = g.group_id
    AND m.coordinator_id = a.coordinator_id
    AND s.status = 'active' AND s.authority_type = 'coordinator')
 END`;

/** Whether the destination of the invitation `p` can still be shared. */
export const DESTINATION_ACTIVE = `EXISTS (SELECT 1 FROM ${ADOPTED_GROUP}
 WHERE g.group_id = p.group_id AND a.coordinator_id = p.coordinator_id
 AND ${shareableRevision("p.destination_kind", "p.destination_id")} IS NOT NULL)`;

// Writes only while the destination can be shared and the history can be trusted. The `issued_`
// values order the invitation against later removals and edits, in the same statement that issues it.
const insertSql = (
	trusted: string,
) => `INSERT INTO ${TABLE} (invitation_id, version, group_id, destination_kind,
 destination_id, coordinator_id, intended_email, token_digest, token_ciphertext, token_key_id,
 state, issued_after_removal_seq, issued_after_membership_event_id, issued_destination_revision,
 created_at, expires_at)
 SELECT i.invitation_id, ${PERSON_INVITATION_STORAGE_VERSION}, g.group_id, i.kind, i.destination_id,
  a.coordinator_id, i.email, i.token_digest, i.ciphertext, i.key_id, 'invited',
  ${TEAM_MEMBERSHIP_HISTORY_HEAD},
  (SELECT COALESCE(max(event_id), 0) FROM main.coordinator_scope_membership_audit_log),
  ${shareableRevision("i.kind", "i.destination_id")}, i.created_at, i.expires_at
 FROM (SELECT json_extract(value, '$[0]') AS invitation_id, json_extract(value, '$[1]') AS group_id,
   json_extract(value, '$[2]') AS kind, json_extract(value, '$[3]') AS destination_id,
   json_extract(value, '$[4]') AS email, json_extract(value, '$[5]') AS token_digest,
   json_extract(value, '$[6]') AS ciphertext, json_extract(value, '$[7]') AS key_id,
   json_extract(value, '$[8]') AS created_at, json_extract(value, '$[9]') AS expires_at,
   json_extract(value, '$[10]') AS coordinator_id
   FROM json_each(?)) i
 JOIN ${ADOPTED_GROUP} AND g.group_id = i.group_id
 WHERE a.coordinator_id = i.coordinator_id
  AND ${shareableRevision("i.kind", "i.destination_id")} IS NOT NULL
  AND ${trusted}`;

const hex = (bytes: ArrayBuffer) =>
	Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Its own digest domain, so no lookup of another kind of invitation can match this token. */
export async function personTokenDigest(token: string): Promise<string> {
	const input = new TextEncoder().encode(`codemem-person-invitation-v1:${token}`);
	return hex(await crypto.subtle.digest("SHA-256", input));
}

const sealContext = (invitationId: string) => `person-invitation:${invitationId}`;

export const randomText = () => base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));

const rowsOf = <T>(result: unknown) => (result as { results: T[] }).results;

/** Internal storage capability. The caller authenticates the admin. */
export class PersonInvitationOperations {
	constructor(
		private readonly backend: DeviceRemovalBackend,
		private readonly keys: () => InviteTokenKeyInput,
		private readonly options: { checkTemp?: true; clock?: () => number } = {},
	) {}

	private now(): string {
		return new Date((this.options.clock ?? Date.now)()).toISOString();
	}

	/** False before migration 0068, or while its storage isn't exactly as shipped. */
	private async ready(): Promise<boolean> {
		const sql = this.options.checkTemp
			? SQLITE_PERSON_INVITATION_PRESENT_SQL
			: PERSON_INVITATION_PRESENT_SQL;
		const [row] = rowsOf<{ present: number }>(await this.backend.all({ sql, values: [] }));
		return row?.present === 1;
	}

	/** For the recipient's sign-in, which shares this storage and its readiness check. */
	storage() {
		return {
			backend: this.backend,
			ready: () => this.ready(),
			clock: this.options.clock ?? Date.now,
			endedNames: (now: string) => this.endedNames(now),
		};
	}

	/** False before migrations 0052 and 0069, or while their storage isn't exactly as shipped. */
	private async historyInstalled(): Promise<boolean> {
		const sql = `SELECT ${teamMembershipHistoryInstalled(this.options.checkTemp === true)} AS present`;
		const [row] = rowsOf<{ present: number }>(await this.backend.all({ sql, values: [] }));
		return row?.present === 1;
	}

	/** The rest of a write that ends invitations. Nothing on a coordinator without 0073. */
	private async endedNames(now: string) {
		const sql = `SELECT ${invitationTeamNamesPresent(this.options.checkTemp)} AS present`;
		const [row] = rowsOf<{ present: number }>(await this.backend.all({ sql, values: [] }));
		return row?.present === 1 ? [deleteEndedTeamNames(now)] : [];
	}

	/**
	 * For scheduled work: ends the expired invitations of every group, as the next admin request in a
	 * group would, and deletes every Team name that an ended invitation left. `more` says that some
	 * are left for the next run. Null without the storage of 0068.
	 */
	async endExpired({
		limit = 256,
		maxBatches = 4,
	} = {}): Promise<{ ended: number; more: boolean } | null> {
		if (!(await this.ready())) return null;
		const now = this.now();
		const names = await this.endedNames(now);
		const count = { sql: COUNT_EXPIRED_SQL, values: [now], read: true as const };
		let ended = 0;
		for (let batch = 1; ; batch += 1) {
			const results = await this.backend.batch([
				count,
				{ sql: EXPIRE_ANY_GROUP_SQL, values: [now, now, limit] },
				count,
				...names,
			]);
			const [before = 0, after = 0] = [results[0], results[2]].map(
				(result) => rowsOf<{ expired: number }>(result)[0]?.expired,
			);
			ended += before - after;
			if (after === 0 || batch >= maxBatches) return { ended, more: after > 0 };
		}
	}

	private expire(groupId: string, now: string) {
		return { sql: EXPIRE_SQL, values: [now, groupId, now] };
	}

	/** `coordinatorId` is the one whose sign-in settings the link will be opened with. */
	async create(input: PersonInvitationInput, coordinatorId: string) {
		const createdAt = this.now();
		const expires = new Date(input.expiresAt);
		// Only the stored format: 24 characters, as `Date.toISOString` writes a four-digit year.
		const canonical =
			input.expiresAt.length === 24 &&
			!Number.isNaN(expires.getTime()) &&
			expires.toISOString() === input.expiresAt;
		if (!canonical || input.expiresAt <= createdAt) return refuse("invalid_expires_at");
		if (!(await this.ready())) return refuse("person_invitations_unavailable");
		// Its own write, because what has expired ends even when nothing can be issued. It needs only
		// 0068, so a missing or changing history can't roll it back.
		await this.backend.batch([
			this.expire(input.groupId, createdAt),
			...(await this.endedNames(createdAt)),
		]);
		const invitationId = randomText();
		const token = randomText();
		const keyring = await InviteTokenKeyring.from(this.keys());
		const sealed = await keyring.seal(token, sealContext(invitationId));
		if (!(await this.historyInstalled())) return refuse("person_invitations_unavailable");
		const row = JSON.stringify([
			[
				invitationId,
				input.groupId,
				input.destinationKind,
				input.destinationId,
				input.intendedEmail,
				await personTokenDigest(token),
				sealed.ciphertext,
				sealed.keyId,
				createdAt,
				input.expiresAt,
				coordinatorId,
			],
		]);
		const trusted = teamMembershipHistoryTrusted(this.options.checkTemp === true);
		const results = await this.backend.batch([
			{ sql: insertSql(trusted), values: [row] },
			{
				sql: `${SELECT_SQL} AND invitation_id = ?`,
				values: [input.groupId, invitationId],
				read: true,
			},
			{ sql: `SELECT ${trusted} AS trusted`, values: [], read: true },
		]);
		const [invitation] = rowsOf<PersonInvitation>(results[1]);
		if (!invitation) {
			const [history] = rowsOf<{ trusted: number }>(results[2]);
			return refuse(
				history?.trusted === 1 ? "destination_unavailable" : "person_invitations_unavailable",
			);
		}
		return { kind: "created" as const, invitation, token };
	}

	async list(groupId: string) {
		if (!(await this.ready())) return refuse("person_invitations_unavailable");
		const now = this.now();
		const results = await this.backend.batch([
			this.expire(groupId, now),
			{
				sql: `${SELECT_SQL} ORDER BY created_at DESC, invitation_id`,
				values: [groupId],
				read: true,
			},
			...(await this.endedNames(now)),
		]);
		return { kind: "listed" as const, items: rowsOf<PersonInvitation>(results[1]) };
	}

	/** The token of a pending, unexpired invitation, for its link. */
	async copy(groupId: string, invitationId: string, coordinatorId: string) {
		if (!(await this.ready())) return refuse("person_invitations_unavailable");
		const result = await this.backend.all({
			sql: `SELECT CASE WHEN ${PENDING} AND expires_at > ? AND coordinator_id = ?
			 AND ${DESTINATION_ACTIVE} THEN token_ciphertext END AS ciphertext, token_key_id AS keyId FROM ${TABLE} p
			 WHERE ${KNOWN_STORAGE_VERSIONS} AND invitation_id = ? AND group_id = ?`,
			values: [this.now(), coordinatorId, invitationId, groupId],
		});
		const [row] = rowsOf<{ ciphertext: string | null; keyId: string | null }>(result);
		if (!row) return refuse("invitation_not_found");
		if (!row.ciphertext || !row.keyId) return refuse("invitation_link_unavailable");
		const keyring = await InviteTokenKeyring.from(this.keys());
		const sealed = { ciphertext: row.ciphertext, keyId: row.keyId };
		return {
			kind: "copied" as const,
			token: await keyring.open(sealed, sealContext(invitationId)),
		};
	}

	/** Cancels a pending invitation and drops its personal data in the same statement. */
	async cancel(groupId: string, invitationId: string) {
		if (!(await this.ready())) return refuse("person_invitations_unavailable");
		const now = this.now();
		const results = await this.backend.batch([
			this.expire(groupId, now),
			{ sql: CANCEL_SQL, values: [now, groupId, invitationId] },
			{ sql: `${SELECT_SQL} AND invitation_id = ?`, values: [groupId, invitationId], read: true },
			...(await this.endedNames(now)),
		]);
		const [invitation] = rowsOf<PersonInvitation>(results[2]);
		if (!invitation) return refuse("invitation_not_found");
		if (invitation.state === "approved") return refuse("invitation_approved");
		return { kind: "cancelled" as const, invitation };
	}

	/** Whether a link can still be signed in with. It tells nothing else about the invitation. */
	async isOpen(token: string): Promise<boolean> {
		if (!(await this.ready())) return false;
		const result = await this.backend.all({
			sql: `SELECT 1 AS open FROM ${TABLE} p WHERE ${KNOWN_STORAGE_VERSIONS}
			 AND token_digest = ? AND ${PENDING} AND expires_at > ? AND ${DESTINATION_ACTIVE}`,
			values: [await personTokenDigest(token), this.now()],
		});
		return rowsOf(result).length === 1;
	}
}

interface PersonInvitationRouteDeps
	extends Pick<DeviceAuthLinkDeps, "rateLimitedResponse" | "parseJsonObject"> {
	storeFactory(): CoordinatorStore;
	authorizeAdmin(secret: string | undefined): { ok: boolean; error: string };
	/**
	 * Where a link can be signed in with, from the static sign-in settings and never from a request.
	 * Null while the browser sign-in isn't offered, which stops links being issued or copied.
	 */
	signIn: { origin: string; coordinatorId: string } | null;
	/** Nobody could finish an invitation here, so none is created. Listing and cancelling still work. */
	refusesNew: boolean;
	/** True unless Space invitations are on too. Then no new one is created. */
	refusesSpaces: boolean;
	readRequestBytes(c: Context, maxBytes: number): Promise<Uint8Array | null>;
}

const REFUSAL_STATUS = {
	person_invitations_off: 409,
	person_invitations_unavailable: 503,
	destination_unavailable: 409,
	invalid_expires_at: 400,
	invitation_not_found: 404,
	invitation_approved: 409,
	invitation_link_unavailable: 409,
} as const satisfies Record<PersonInvitationRefusal, number>;

type Fields = Record<string, unknown>;

/**
 * The fields of a request of this protocol version: exactly `version` and `names`. Any other
 * version is refused, and nothing falls back to another kind of invitation.
 */
async function versionedBody(
	c: Context,
	deps: PersonInvitationRouteDeps,
	names: readonly string[],
): Promise<Fields | Response> {
	const raw = await deps.readRequestBytes(c, 4096);
	if (raw == null) return c.json({ error: "body_too_large" }, 413);
	const data = deps.parseJsonObject(raw);
	if (!data) return c.json({ error: "invalid_json" }, 400);
	if (data.version !== PERSON_INVITATION_VERSION)
		return c.json({ error: "unsupported_version" }, 400);
	const exact =
		Object.keys(data).length === names.length + 1 &&
		names.every((name) => typeof data[name] === "string");
	return exact ? data : c.json({ error: "invalid_input" }, 400);
}

function inputFrom(data: Fields): PersonInvitationInput | null {
	const { group_id: groupId, destination_kind: destinationKind } = data;
	const { destination_id: destinationId, expires_at: expiresAt } = data;
	const intendedEmail = String(data.intended_email).trim().toLowerCase();
	if (!isStrictRecipientPolicyId(groupId) || !isStrictRecipientPolicyId(destinationId)) return null;
	if (destinationKind !== "team" && destinationKind !== "space") return null;
	if (
		intendedEmail.length > 320 ||
		!/^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+$/u.test(intendedEmail)
	)
		return null;
	return {
		groupId,
		destinationKind,
		destinationId,
		intendedEmail,
		expiresAt: String(expiresAt),
	};
}

const linkFor = (origin: string, token: string) =>
	`${origin}${PERSON_INVITATION_LINK_PATH}#${token}`;

const signInUnavailable = (c: Context) =>
	c.json({ error: "person_invitation_sign_in_unavailable" }, 503);

const refused = (c: Context, { reason }: Refused) =>
	c.json({ error: reason }, REFUSAL_STATUS[reason]);

type Answer = (c: Context, operations: PersonInvitationOperations) => Promise<Response>;

async function withOperations(c: Context, deps: PersonInvitationRouteDeps, answer: Answer) {
	c.header("Cache-Control", "no-store");
	const store = deps.storeFactory();
	try {
		const operations = store.personInvitations;
		if (!operations) return refused(c, refuse("person_invitations_unavailable"));
		return await answer(c, operations);
	} finally {
		await store.close();
	}
}

async function serveAdmin(c: Context, deps: PersonInvitationRouteDeps, answer: Answer) {
	const auth = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!auth.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: auth.error }, 401)
		);
	const limited = deps.rateLimitedResponse(c, "admin", { authenticated: true });
	return limited ?? withOperations(c, deps, answer);
}

const isOff = (deps: PersonInvitationRouteDeps, { destinationKind }: PersonInvitationInput) =>
	deps.refusesNew || (deps.refusesSpaces && destinationKind === "space");

function registerCreateAndList(app: Hono, deps: PersonInvitationRouteDeps): void {
	const names = ["group_id", "destination_kind", "destination_id", "intended_email", "expires_at"];
	app.post(PERSON_INVITATIONS_PATH, (c) =>
		serveAdmin(c, deps, async (_c, operations) => {
			const data = await versionedBody(c, deps, names);
			if (data instanceof Response) return data;
			const input = inputFrom(data);
			if (!input) return c.json({ error: "invalid_input" }, 400);
			if (!deps.signIn) return signInUnavailable(c);
			if (isOff(deps, input)) return refused(c, refuse("person_invitations_off"));
			const { origin, coordinatorId } = deps.signIn;
			const result = await operations.create(input, coordinatorId);
			if (result.kind === "refused") return refused(c, result);
			const { invitation, token } = result;
			return c.json({ version: 1, invitation, link: linkFor(origin, token) });
		}),
	);
	app.get(PERSON_INVITATIONS_PATH, (c) =>
		serveAdmin(c, deps, async (_c, operations) => {
			if (c.req.query("version") !== String(PERSON_INVITATION_VERSION))
				return c.json({ error: "unsupported_version" }, 400);
			const groupId = c.req.query("group_id");
			if (!isStrictRecipientPolicyId(groupId)) return c.json({ error: "invalid_input" }, 400);
			const result = await operations.list(groupId);
			if (result.kind === "refused") return refused(c, result);
			return c.json({ version: 1, items: result.items });
		}),
	);
}

type Named = (
	c: Context,
	operations: PersonInvitationOperations,
	groupId: string,
	invitationId: string,
) => Promise<Response>;

/** `copy` and `cancel` name one invitation of one group. */
function registerOneInvitation(
	app: Hono,
	deps: PersonInvitationRouteDeps,
	action: "copy" | "cancel",
	answer: Named,
): void {
	app.post(`${PERSON_INVITATIONS_PATH}/${action}`, (c) =>
		serveAdmin(c, deps, async (_c, operations) => {
			const data = await versionedBody(c, deps, ["group_id", "invitation_id"]);
			if (data instanceof Response) return data;
			const { group_id: groupId, invitation_id: invitationId } = data;
			if (!isStrictRecipientPolicyId(groupId) || !isStrictRecipientPolicyId(invitationId))
				return c.json({ error: "invalid_input" }, 400);
			return answer(c, operations, groupId, invitationId);
		}),
	);
}

function registerCopyAndCancel(app: Hono, deps: PersonInvitationRouteDeps): void {
	registerOneInvitation(app, deps, "copy", async (c, operations, groupId, invitationId) => {
		if (!deps.signIn) return signInUnavailable(c);
		const { origin, coordinatorId } = deps.signIn;
		const result = await operations.copy(groupId, invitationId, coordinatorId);
		if (result.kind === "refused") return refused(c, result);
		return c.json({ version: 1, link: linkFor(origin, result.token) });
	});
	registerOneInvitation(app, deps, "cancel", async (c, operations, groupId, invitationId) => {
		const result = await operations.cancel(groupId, invitationId);
		if (result.kind === "refused") return refused(c, result);
		return c.json({ version: 1, invitation: result.invitation });
	});
}

/** The admin's create, list, copy and cancel routes, and the redacted look at a link. */
export function registerCoordinatorPersonInvitationRoutes(
	app: Hono,
	deps: PersonInvitationRouteDeps,
): void {
	registerCreateAndList(app, deps);
	registerCopyAndCancel(app, deps);
	app.post(PERSON_INVITATION_INSPECT_PATH, async (c) => {
		const limited = deps.rateLimitedResponse(c, c.req.path, { authenticated: false });
		if (limited) return limited;
		return withOperations(c, deps, async (_c, operations) => {
			const data = await versionedBody(c, deps, ["token"]);
			if (data instanceof Response) return data;
			return (await operations.isOpen(String(data.token)))
				? c.json({ version: 1, status: "sign_in_required" })
				: c.json({ error: "invitation_unavailable" }, 404);
		});
	});
}
