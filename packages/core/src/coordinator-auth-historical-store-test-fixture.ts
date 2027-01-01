import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
	BetterSqliteCoordinatorStore,
	initializeBaseSchema,
} from "./better-sqlite-coordinator-store.js";
import { AUTH_ONLY_PREDECESSOR_MIGRATION_NAMES } from "./coordinator-auth-historical-migration-test-fixture.js";
import {
	type HistoricalAccountOptions,
	type HistoricalAccountPins,
	prepareHistoricalAccountDatabase,
} from "./coordinator-auth-historical-test-fixture.js";
import { COORDINATOR_AUTH_STAGE_MIGRATIONS } from "./coordinator-auth-schema-stage.js";
import {
	type Backend,
	type Fixture,
	type Store,
	sqliteD1,
} from "./coordinator-auth-store-test-fixtures.js";
import { D1CoordinatorStore } from "./d1-coordinator-store.js";

const callerMigrationNames = Object.freeze([
	"0001_init.sql",
	"0002_add_reciprocal_approvals.sql",
	"0003_harden_reciprocal_approval_pending_pairs.sql",
	"0004_add_group_archival.sql",
	"0005_add_scope_memberships.sql",
	"0006_add_scope_membership_audit_log.sql",
	"0007_add_invite_project_intent_reference.sql",
	"0008_add_project_invite_acceptance.sql",
	"0009_add_recipient_invite_kinds.sql",
	"0010_add_scope_membership_effect_receipts.sql",
	"0011_add_recipient_reviewed_intent.sql",
	"0012_add_enrolled_device_identity.sql",
	"0013_add_invite_assigned_identity.sql",
	"0014_add_legacy_team_completions.sql",
	"0014_add_request_nonces_created_at_index.sql",
	"0015_add_coordinator_invites_group_created_index.sql",
	"0026_add_identity_group_grants.sql",
	"0027_add_device_revocations.sql",
	"0028_add_device_ownership_bindings.sql",
	"0039_guard_device_ownership_rowid.sql",
	"0048_add_device_removals.sql",
	"0049_add_enrollment_removal_triggers.sql",
	"0050_add_boundary_readiness.sql",
	"0052_add_team_member_removals.sql",
	"0053_add_team_group_bindings.sql",
	"0054_add_coordinator_metadata.sql",
	"0055_seal_invite_tokens.sql",
	"0056_add_readiness_preparations.sql",
	"0057_bind_boundary_readiness.sql",
	"0058_add_project_moves.sql",
	"0059_add_project_inventory.sql",
	"0060_add_source_attachments.sql",
]);
const excludedOwnerMigrationNames = [
	"0030_add_owner_enrollment_attempts.sql",
	"0031_add_owner_enrollment_audit_log.sql",
	"0034_add_owner_admission_pin.sql",
	"0035_add_owner_enrollment_qualifications.sql",
	"0036_add_owner_attempt_qualification_pin.sql",
	"0037_add_legacy_owner_resolutions.sql",
	"0038_add_device_rebind.sql",
	"0040_allow_device_self_bind.sql",
	"0043_add_headless_account_linking.sql",
	"0044_add_rebind_start_authority.sql",
	"0051_add_device_rejoin.sql",
];
// Relay admission storage is neither caller nor auth history; replaying it adds no caller tables.
const excludedRelayAdmissionMigrationNames = [
	"0041_add_relay_admission_metadata.sql",
	"0042_add_admission_budgets.sql",
];

/** Closed fixture inputs only: unknown, missing or duplicate migrations require review. */
export function historicalCallerMigrationNames(available: readonly string[]): readonly string[] {
	const classified = [
		...AUTH_ONLY_PREDECESSOR_MIGRATION_NAMES,
		...callerMigrationNames,
		...excludedOwnerMigrationNames,
		...excludedRelayAdmissionMigrationNames,
		// Roster and managed scope storage are independent of caller and auth history.
		"0061_add_team_rosters.sql",
		"0062_add_managed_scope_storage.sql",
		"0063_add_managed_transfer_windows.sql",
		"0064_add_managed_member_approvals.sql",
		"0065_add_managed_transfer_drain.sql",
		"0066_add_project_space_records.sql",
		"0067_add_space_audiences.sql",
		"0068_add_person_invitations.sql",
		"0069_add_team_membership_history.sql",
		"0070_gate_team_readmission.sql",
		"0071_add_kept_access.sql",
		"0072_add_invitation_link_reviews.sql",
		"0073_add_invitation_team_names.sql",
		"0074_allow_space_invitation_reviews.sql",
		// Auth stage migrations move a database past the V2 history this fixture builds.
		...Object.values(COORDINATOR_AUTH_STAGE_MIGRATIONS),
	];
	const known = new Set(classified);
	if (
		known.size !== classified.length ||
		new Set(available).size !== available.length ||
		available.some((name) => !known.has(name)) ||
		classified.some((name) => !available.includes(name))
	) {
		throw new Error("historical_auth_fixture_migration_inventory_requires_review");
	}
	return callerMigrationNames;
}

/** Historical reader fixtures only; never rebuild history through a constructor. */
export function setupHistoricalStore(
	backend: Backend,
	options: {
		history: HistoricalAccountOptions;
		authClock?: () => number;
		/** SQLite only: `v2` leaves the file as a V2 release opened it, without account management. */
		accountSchema?: "current" | "v2";
	},
): Fixture & { history: HistoricalAccountPins; close(): void } {
	const migrations = new URL("../../cloudflare-coordinator-worker/migrations/", import.meta.url);
	const callerMigrations = historicalCallerMigrationNames(
		readdirSync(migrations).filter((name) => name.endsWith(".sql")),
	);
	const directory =
		backend === "SQLite" ? mkdtempSync(join(tmpdir(), "historical-auth-store-")) : undefined;
	const path = directory ? join(directory, "fixture.sqlite") : ":memory:";
	let db = new Database(path);
	try {
		const history = prepareHistoricalAccountDatabase(db, options.history);
		// Caller tables are explicit; excluded owner/relay admission storage and future auth DDL are not replayed.
		db.transaction(() => {
			for (const name of callerMigrations) db.exec(readFileSync(new URL(name, migrations), "utf8"));
		})();
		seedHistoricalControllerReview(db, history);
		// Atomic V3 activation: explicitly call upgradeAuthLifecycleSchema(db) here,
		// after seeding and before either current store opens. V2 intentionally stays V2 now.
		let store: Store;
		if (backend === "SQLite") {
			const v2 = options.accountSchema === "v2";
			if (v2) {
				db.pragma("journal_mode = WAL");
				initializeBaseSchema(db);
			}
			db.close();
			store = new BetterSqliteCoordinatorStore(path, { ...options, existingOnly: v2 });
			db = store.db;
		} else store = new D1CoordinatorStore(sqliteD1(db), options);
		return {
			store,
			db,
			history,
			close: () => {
				if (db.open) db.close();
				if (directory) rmSync(directory, { recursive: true });
			},
		};
	} catch (error) {
		if (db.open) db.close();
		if (directory) rmSync(directory, { recursive: true });
		throw error;
	}
}

/**
 * The controller review a historical controller-attested link was finalized under.
 * Coordinators never delete reviews, so a link that names one always has its row.
 */
function seedHistoricalControllerReview(db: Database.Database, p: HistoricalAccountPins): void {
	if (!p.controllerAttestationId) return;
	db.prepare(`INSERT INTO coordinator_auth_controller_attestations
 (attestation_id,coordinator_id,identity_id,group_id,device_id,public_key,fingerprint,review_receipt_id,evidence_digest,created_at)
 VALUES (?,?,?,?,?,?,?,'historical-review',?,?)`).run(
		p.controllerAttestationId,
		p.config.coordinatorId,
		p.identityId,
		p.groupId,
		p.deviceId,
		p.publicKey,
		p.fingerprint,
		"e".repeat(64),
		new Date(p.bornAtMs - 1000).toISOString(),
	);
}
