/**
 * What has to hold for an admin to approve a person invitation to a Team, as one statement: the
 * reviewed claim, the admin, the sign-in settings, the removal evidence, the linked account with
 * its provenance, and the device. Each condition reads its values from one JSON value named `q.j`.
 */
import { authLinkLiveGenerationSql } from "./coordinator-auth-link-liveness.js";
import { authAccountLinkProvenanceSql } from "./coordinator-auth-link-provenance.js";
import {
	DESTINATION_ACTIVE,
	PERSON_INVITATION_STORAGE_VERSION,
} from "./coordinator-person-invitation.js";
import { removalEvidenceConditions } from "./coordinator-person-invitation-removal-checks.js";

const value = (name: string) => `json_extract(q.j, '$.${name}')`;

/** The reviewed claim, which the write has to find unchanged. Null fields stay null. */
const CLAIM_COLUMNS = [
	"group_id",
	"destination_kind",
	"destination_id",
	"coordinator_id",
	"intended_email",
	"created_at",
	"expires_at",
	"issued_after_removal_seq",
	"issued_after_membership_event_id",
	"issued_destination_revision",
	"claimed_at",
	"claim_issuer",
	"claim_subject",
	"claim_email",
	"claim_auth_config_revision",
	"claim_device_id",
	"claim_public_key",
	"claim_key_fingerprint",
	"claim_identity_id",
	"claim_display_name",
	"claim_device_display_name",
];

const CLAIM = `EXISTS (SELECT 1 FROM main.coordinator_person_invitations p
 WHERE p.version = ${PERSON_INVITATION_STORAGE_VERSION} AND p.invitation_id = ${value("invitation_id")}
  AND p.state = 'claimed' AND p.claim_email = p.intended_email AND p.expires_at > ${value("now")}
  AND json_array(${CLAIM_COLUMNS.map((column) => `p.${column}`).join(", ")})
   IS json_array(${CLAIM_COLUMNS.map(value).join(", ")})
  AND ${DESTINATION_ACTIVE})`;

const SETTINGS = `${value("coordinator_id")} IS ${value("config_coordinator_id")}
 AND ${value("claim_issuer")} IS ${value("config_issuer")}
 AND ${value("claim_auth_config_revision")} IS ${value("config_revision")}`;

const SIGNER = `EXISTS (SELECT 1 FROM main.enrolled_devices e
 WHERE e.group_id = ${value("group_id")} AND e.device_id = ${value("admin_device_id")}
  AND e.public_key = ${value("admin_public_key")} AND e.key_id = ${value("admin_key_id")}
  AND e.enabled = 1 AND NOT EXISTS (SELECT 1 FROM main.coordinator_device_revocations r
   WHERE (r.subject_kind = 'device_id' AND r.subject_value = e.device_id)
    OR (r.subject_kind = 'ed25519_key' AND r.subject_value = e.key_id)))`;

const OF_ACCOUNT = `l.coordinator_id = ${value("coordinator_id")}
 AND l.issuer = ${value("claim_issuer")} AND l.subject = ${value("claim_subject")}`;

const CURRENT_LINK = `SELECT 1 FROM main.coordinator_auth_account_links l
 WHERE ${OF_ACCOUNT} AND l.identity_id = ${value("claim_identity_id")}`;

const LINK_LIVE = `EXISTS (${CURRENT_LINK}
  AND ${authLinkLiveGenerationSql({ link: "l", connections: true, storedTables: true })})`;
/** No ended link to another Identity. The schema allows an account one current link. */
const ONE_IDENTITY = `NOT EXISTS (SELECT 1 FROM main.coordinator_auth_account_connection_history l
 WHERE ${OF_ACCOUNT} AND l.identity_id IS NOT ${value("claim_identity_id")})`;

const DEVICE_OWNED = `EXISTS (SELECT 1 FROM main.enrolled_devices e
 JOIN main.coordinator_device_ownership_bindings b
  ON b.device_id = e.device_id AND b.key_id = e.key_id AND b.identity_id = e.identity_id
 WHERE e.group_id = ${value("group_id")} AND e.device_id = ${value("claim_device_id")}
  AND e.public_key = ${value("claim_public_key")} AND e.key_id = ${value("key_id")}
  AND e.identity_id = ${value("claim_identity_id")} AND e.enabled = 1
  AND b.coordinator_id = ${value("coordinator_id")})`;

/** What a first-time invitation needs too. */
export const TEAM_APPROVAL_SHARED_CONDITIONS = { claim: CLAIM, settings: SETTINGS, signer: SIGNER };

/** In the order that a refusal reports them. */
function conditionsOf(checkTemp: boolean) {
	return [
		["claim_not_approvable", CLAIM],
		["sign_in_settings_changed", SETTINGS],
		["signer_not_current", SIGNER],
		...removalEvidenceConditions(checkTemp),
		["account_not_linked", ONE_IDENTITY],
		["account_not_linked", LINK_LIVE],
		["device_not_eligible", DEVICE_OWNED],
	] as const;
}

export type TeamApprovalConditionRefusal = ReturnType<typeof conditionsOf>[number][0];

const INPUT = "(SELECT ? AS j) q";

/**
 * The statement that a write is guarded by, and the read that says why it failed. Each part is a
 * `FROM` subquery, which stays out of the outer expression tree: D1 limits that tree's depth, and
 * the link's provenance nearly fills it. As in the provenance itself, there is no `WITH`.
 */
export function teamApprovalAuthorization(json: string, checkTemp: boolean) {
	const conditions = conditionsOf(checkTemp);
	// One result per condition, because one AND chain would nest too deep.
	const held = `json_array(${conditions.map(([, sql]) => `(${sql}) IS 1`).join(", ")})`;
	// `LIMIT` and `count` keep SQLite from merging these into the outer query.
	const from = `(SELECT ${held} AS held FROM ${INPUT} LIMIT 1) c,
 (SELECT count(*) AS proven FROM ${INPUT}, main.coordinator_auth_account_links l
  WHERE ${OF_ACCOUNT} AND l.identity_id = ${value("claim_identity_id")}
   AND ${authAccountLinkProvenanceSql("l", { connections: true })}) p`;
	const all = JSON.stringify(conditions.map(() => 1));
	return {
		guard: {
			sql: `EXISTS (SELECT 1 FROM ${from} WHERE c.held IS ? AND p.proven = 1)`,
			values: [json, json, all],
		},
		read: { sql: `SELECT c.held, p.proven FROM ${from}`, values: [json, json] },
		/** Why the row that `read` returned doesn't authorize, or null when it does. */
		reason({ held: found, proven }: { held: string; proven: number }) {
			const results = JSON.parse(found) as number[];
			const failed = conditions[results.findIndex((result) => result !== 1)]?.[0];
			return failed ?? (proven === 1 ? null : "account_not_linked");
		},
	};
}
