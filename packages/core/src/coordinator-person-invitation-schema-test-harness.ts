/** What the person invitation storage accepts and refuses, the same in both coordinator stores. */
import { expect } from "vitest";

export type PersonInvitationQuery = (sql: string) => Promise<Record<string, unknown>[]>;
type Query = PersonInvitationQuery;
type Values = Record<string, string | number | null>;

const TABLE = "coordinator_person_invitations";
const SIGN_INS = "coordinator_person_invitation_sign_ins";
const SEEDED = "2026-01-01T00:00:00Z";
const CREATED = "2026-01-01T00:00:00.000Z";
const EXPIRES = "2026-01-02T00:00:00.000Z";

/**
 * An adopted group and an open group, each with a rostered Team. The adopted group also has a
 * managed Space, and Teams and a Space that lack what makes them shareable.
 */
export const PERSON_INVITATION_SEED = [
	...["adopted", "open"].flatMap((group) => [
		`INSERT INTO groups (group_id, created_at) VALUES ('${group}', '${SEEDED}')`,
		`INSERT INTO coordinator_team_group_bindings VALUES ('team-${group}', '${group}', '${SEEDED}', 'admin')`,
	]),
	...["team-unrostered", "team-unfinished"].map(
		(team) =>
			`INSERT INTO coordinator_team_group_bindings VALUES ('${team}', 'adopted', '${SEEDED}', 'admin')`,
	),
	// Revision 0 is a roster that isn't finished, as the audience readers see it.
	...[
		["team-adopted", 7],
		["team-open", 7],
		["team-unfinished", 0],
	].map(
		([team, revision]) => `INSERT INTO coordinator_teams (team_id, revision, device_mode,
		 adopted_by_device_id, adopted_at) VALUES ('${team}', ${revision}, 'person_all_devices', 'admin-device', '${SEEDED}')`,
	),
	`INSERT INTO coordinator_group_access (group_id, state, coordinator_id, frozen_by_device_id, frozen_at)
	 VALUES ('adopted', 'frozen', 'coordinator', 'admin-device', '${SEEDED}')`,
	`UPDATE coordinator_group_access SET state = 'adopted', adopted_by_device_id = 'admin-device',
	 adopted_at = '${SEEDED}', plan_digest = '${"a".repeat(64)}'`,
	...["active", "revoked", "unmanaged"].map(
		(name) => `INSERT INTO coordinator_scopes (scope_id, label, group_id, coordinator_id, status,
		 created_at, updated_at) VALUES ('space-${name}', 'Space', 'adopted', 'coordinator',
		 '${name === "revoked" ? "revoked" : "active"}', '${SEEDED}', '${SEEDED}')`,
	),
	...["space-active", "space-revoked"].map(
		(
			space,
		) => `INSERT INTO coordinator_managed_scopes (scope_id, coordinator_id, group_id, revision)
		 VALUES ('${space}', 'coordinator', 'adopted', 5)`,
	),
];

/** The fields a claim can leave empty, such as the Identity of a first-time recipient. */
const OPTIONAL_CLAIM: Values = {
	claim_identity_id: "identity",
	claim_display_name: "Person",
	claim_device_display_name: "Laptop",
};
const REQUIRED_CLAIM: Values = {
	claim_issuer: "issuer",
	claim_subject: "subject",
	claim_email: "person@example.test",
	claim_auth_config_revision: "revision",
	claim_device_id: "device",
	claim_public_key: "public-key",
	claim_key_fingerprint: "fingerprint",
};
export const PERSON_CLAIM: Values = {
	state: "claimed",
	claimed_at: CREATED,
	...REQUIRED_CLAIM,
	...OPTIONAL_CLAIM,
};
/** Everything an invitation that has ended must no longer hold. */
export const PERSON_CLEARED: Values = Object.fromEntries(
	[
		"intended_email",
		"token_ciphertext",
		"token_key_id",
		...Object.keys(REQUIRED_CLAIM),
		...Object.keys(OPTIONAL_CLAIM),
	].map((column) => [column, null]),
);
const CANCEL: Values = { state: "cancelled", cancelled_at: CREATED, ...PERSON_CLEARED };
const APPROVE: Values = {
	state: "approved",
	approved_at: CREATED,
	approval_commit_id: "commit",
	approved_identity_id: "identity",
	...PERSON_CLEARED,
};

const literal = (value: string | number | null) => {
	if (value === null) return "NULL";
	return typeof value === "number" ? String(value) : `'${value}'`;
};
const insertSql = (table: string, row: Values) =>
	`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(literal).join(", ")})`;
const randomDigest = () =>
	[...crypto.getRandomValues(new Uint8Array(32))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

async function invite(query: Query, fields: Values = {}): Promise<string> {
	const id = crypto.randomUUID();
	await query(
		insertSql(TABLE, {
			invitation_id: id,
			version: 1,
			group_id: "adopted",
			destination_kind: "team",
			destination_id: "team-adopted",
			coordinator_id: "coordinator",
			intended_email: "person@example.test",
			token_digest: randomDigest(),
			token_ciphertext: "ciphertext",
			token_key_id: "key",
			state: "invited",
			issued_after_removal_seq: 3,
			issued_after_membership_event_id: 4,
			issued_destination_revision: 5,
			created_at: CREATED,
			expires_at: EXPIRES,
			...fields,
		}),
	);
	return id;
}

export function updateInvitation(query: Query, id: string, values: Values) {
	const set = Object.entries(values).map(([column, value]) => `${column} = ${literal(value)}`);
	return query(`UPDATE ${TABLE} SET ${set.join(", ")} WHERE invitation_id = '${id}'`);
}

async function stored(query: Query, id: string) {
	const [row] = await query(`SELECT * FROM ${TABLE} WHERE invitation_id = '${id}'`);
	return row;
}

export async function startSignIn(
	query: Query,
	invitationId: string,
	times: { created: number; expires: number } = { created: 1000, expires: 9_000_000 },
): Promise<string> {
	const id = crypto.randomUUID();
	await query(
		insertSql(SIGN_INS, {
			sign_in_id: id,
			invitation_id: invitationId,
			device_id: "device",
			public_key: "public-key",
			key_fingerprint: randomDigest(),
			browser_start_hash: randomDigest(),
			state: "started",
			issuer: "issuer",
			auth_config_revision: randomDigest(),
			redirect_uri: "https://coordinator.example.test/callback",
			created_at_ms: times.created,
			expires_at_ms: times.expires,
		}),
	);
	return id;
}

/** A stored expiry that is not a timestamp never counts as live. Needs CHECKs off. */
export async function checkSignInUnreadableExpiry(query: Query) {
	for (const expiresAt of ["later", "2027-01-01T00:00:00Z", "2027-02-30T00:00:00.000Z"]) {
		const id = await invite(query, { expires_at: expiresAt });
		await refused(startSignIn(query, id));
		expect(await signInsOf(query, id)).toEqual([]);
	}
}

export async function signInsOf(query: Query, invitationId: string): Promise<string[]> {
	const rows = await query(
		`SELECT sign_in_id FROM ${SIGN_INS} WHERE invitation_id = '${invitationId}'`,
	);
	return rows.map((row) => String(row.sign_in_id)).sort();
}

const refused = (run: Promise<unknown>) =>
	expect(run).rejects.toThrow(
		/CHECK constraint|person_invitation_(immutable|sign_in_unavailable)/u,
	);

/** Every end must clear each personal field it still holds, and keeps the receipt. */
async function checkEnd(query: Query, from: "invited" | "claimed", end: Values) {
	const id = await invite(query);
	if (from === "claimed") await updateInvitation(query, id, PERSON_CLAIM);
	const before = await stored(query, id);
	for (const column of Object.keys(PERSON_CLEARED)) {
		if (before?.[column] === null) continue;
		const { [column]: _kept, ...incomplete } = end;
		await refused(updateInvitation(query, id, incomplete));
	}
	await refused(updateInvitation(query, id, { ...end, claimed_at: EXPIRES }));
	await updateInvitation(query, id, end);
	expect(await stored(query, id)).toEqual({ ...before, ...end });
}

async function checkPendingFields(query: Query) {
	// An insert passes the transition trigger, so only the CHECKs refuse these.
	await refused(invite(query, { intended_email: null }));
	await refused(invite(query, { token_ciphertext: null, token_key_id: null }));
	for (const [column, value] of Object.entries({ ...REQUIRED_CLAIM, ...OPTIONAL_CLAIM }))
		await refused(invite(query, { [column]: value }));
	const id = await invite(query);
	for (const column of ["intended_email", "token_ciphertext"]) {
		await refused(updateInvitation(query, id, { [column]: null }));
		await refused(updateInvitation(query, id, { ...PERSON_CLAIM, [column]: null }));
		await refused(updateInvitation(query, id, { ...PERSON_CLAIM, [column]: "other" }));
	}
	await refused(updateInvitation(query, id, { ...PERSON_CLAIM, token_key_id: "other" }));
	for (const column of Object.keys(REQUIRED_CLAIM))
		await refused(updateInvitation(query, id, { ...PERSON_CLAIM, [column]: null }));
	for (const [column, value] of Object.entries(OPTIONAL_CLAIM))
		await refused(updateInvitation(query, id, { [column]: value }));
	const firstTime = Object.fromEntries(Object.keys(OPTIONAL_CLAIM).map((name) => [name, null]));
	await updateInvitation(query, id, { ...PERSON_CLAIM, ...firstTime });
	for (const column of ["intended_email", "claim_email", "claimed_at", "token_ciphertext"]) {
		await refused(updateInvitation(query, id, { [column]: null }));
		await refused(updateInvitation(query, id, { [column]: "other" }));
	}
}

async function checkSignInsEnd(query: Query) {
	for (const end of [CANCEL, APPROVE]) {
		const [ending, live] = [await invite(query), await invite(query)];
		await startSignIn(query, ending);
		const kept = await startSignIn(query, live);
		await updateInvitation(query, ending, PERSON_CLAIM);
		expect(await signInsOf(query, ending)).toHaveLength(1);
		await updateInvitation(query, ending, end);
		expect(await signInsOf(query, ending)).toEqual([]);
		expect(await signInsOf(query, live)).toEqual([kept]);
	}
}

async function checkSignInStartPurges(query: Query) {
	const [first, second] = [await invite(query), await invite(query)];
	await startSignIn(query, first, { created: 1000, expires: 2000 });
	await startSignIn(query, second, { created: 1000, expires: 5000 });
	const live = await startSignIn(query, first, { created: 1500, expires: 6000 });
	// A start at 5000 ends the rows that expired by then, of every invitation.
	const started = await startSignIn(query, second, { created: 5000, expires: 9000 });
	expect(await signInsOf(query, first)).toEqual([live]);
	expect(await signInsOf(query, second)).toEqual([started]);
}

/** A start needs a pending invitation that is unexpired then, and a sign-in never moves. */
async function checkSignInGuard(query: Query) {
	const expiresAt = "2026-01-02T00:00:00.500Z";
	const expiry = Date.parse(expiresAt);
	const at = (created: number) => ({ created, expires: expiry + 60_000 });
	const pending = await invite(query, { expires_at: expiresAt });
	const [cancelled, approved, unrelated] = [
		await invite(query),
		await invite(query),
		await invite(query),
	];
	await updateInvitation(query, cancelled, CANCEL);
	await updateInvitation(query, approved, PERSON_CLAIM);
	await updateInvitation(query, approved, APPROVE);
	// Expired by the time of the late starts, which must not purge it when they are refused.
	const stale = await startSignIn(query, unrelated, { created: 1000, expires: 2000 });
	for (const ended of [cancelled, approved, "missing"]) await refused(startSignIn(query, ended));
	for (const late of [expiry, expiry + 1]) await refused(startSignIn(query, pending, at(late)));
	expect(await signInsOf(query, unrelated)).toEqual([stale]);

	const kept = await startSignIn(query, unrelated, at(1500));
	const first = await startSignIn(query, pending, at(expiry - 1));
	await updateInvitation(query, pending, PERSON_CLAIM);
	const refreshed = await startSignIn(query, pending, at(expiry - 1));
	for (const parent of [cancelled, approved, unrelated])
		await refused(
			query(`UPDATE ${SIGN_INS} SET invitation_id = '${parent}' WHERE sign_in_id = '${first}'`),
		);
	expect(await signInsOf(query, pending)).toEqual([first, refreshed].sort());
	// The starts that succeeded purged the stale row and left the live one.
	expect(await signInsOf(query, unrelated)).toEqual([kept]);
}

async function checkTimestamps(query: Query) {
	const invalid = [
		"2027-01-01T00:00:00Z",
		"2027-01-01T00:00:00.000+00:00",
		"2027-01-01 00:00:00.000Z",
		"2027-01-01",
		"2027-02-30T00:00:00.000Z",
		"2027-01-01T24:00:00.000Z",
		"later",
	];
	for (const value of invalid) {
		await refused(invite(query, { expires_at: value }));
		await refused(invite(query, { created_at: value, expires_at: "2028-01-01T00:00:00.000Z" }));
	}
	await refused(invite(query, { expires_at: CREATED }));
	await refused(invite(query, { expires_at: "2025-12-31T23:59:59.999Z" }));
	await invite(query, { expires_at: "2026-01-01T00:00:00.001Z" });
}

/** Run each against storage that holds `PERSON_INVITATION_SEED`. */
export const PERSON_INVITATION_RULES: readonly (readonly [
	string,
	(query: Query) => Promise<void>,
])[] = [
	[
		"a cancelled invitation that nobody claimed keeps no personal data",
		(q) => checkEnd(q, "invited", CANCEL),
	],
	["a cancelled claim keeps no personal data", (q) => checkEnd(q, "claimed", CANCEL)],
	["an approved claim keeps only its receipt", (q) => checkEnd(q, "claimed", APPROVE)],
	["pending fields can't be cleared or changed", checkPendingFields],
	["an ending invitation deletes only its own sign-ins", checkSignInsEnd],
	["a new sign-in deletes the expired ones and keeps the rest", checkSignInStartPurges],
	["a sign-in needs a live pending invitation and keeps it", checkSignInGuard],
	["timestamps are canonical and expiry follows creation", checkTimestamps],
];
