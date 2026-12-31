import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const packages = join(import.meta.dirname, "../..");
const isTest = (path: string) =>
	/(\.test\.|test-(harness|fixtures?|helper|setup|utils)|test-schema|fixtures?\.|harness)/.test(
		path,
	);

/** The modules that own the access tables and answer from them. Schema files only define them. */
const OWNERS = new Set([
	"core/src/delivery-decision.ts",
	"core/src/project-space-cache.ts",
	"core/src/scope-membership-cache-read.ts",
	"core/src/scope-membership-cache.ts",
	"core/src/scope-membership-evidence.ts",
	"core/src/schema.ts",
	"core/src/schema-bootstrap.ts",
	"core/src/schema-migrations.ts",
]);

/** Source files of every package, without tests, test support and the owning modules. */
function sourcesOutsideOwners() {
	return readdirSync(packages).flatMap((name) => {
		const src = join(packages, name, "src");
		let files: string[];
		try {
			files = readdirSync(src, { recursive: true, encoding: "utf8" });
		} catch {
			return [];
		}
		return files
			.filter((file) => /\.tsx?$/.test(file) && !isTest(file))
			.map((file) => join(src, file))
			.map((path) => ({ path: relative(packages, path), text: readFileSync(path, "utf8") }))
			.filter(({ path }) => !OWNERS.has(path));
	});
}

/** How many times each file matches. A new match anywhere changes the result. */
function countByFile(pattern: RegExp) {
	const found: Record<string, number> = {};
	for (const { path, text } of sourcesOutsideOwners()) {
		const count = [...text.matchAll(pattern)].length;
		if (count > 0) found[path] = count;
	}
	return found;
}

/*
 * A send or an accept should ask `deliveryDecision` or the cache modules who may have what.
 * The lists below are what still reads around them. They may only shrink: use those modules
 * in new code, and lower or delete an entry when you remove a read. A query that builds its table
 * name at run time is not seen.
 */

it("lists every read of the membership, proof and Project record tables", () => {
	const tables = [
		"replication_scopes",
		"scope_memberships",
		"scope_membership_authorization_evidence",
		"scope_membership_cache_state",
		"scope_membership_removal_state",
		"project_space_records",
		"project_space_cache_state",
		"project_space_removals",
	].join("|");
	const builderTables = "replicationScopes|scopeMemberships";
	const reads = new RegExp(
		`(?<!\\bDELETE\\s+)\\b(?:FROM|JOIN)\\s+(?:main\\.)?["\`]?(?:${tables})\\b` +
			`|(?:\\.from|[Jj]oin)\\(\\s*(?:schema\\.)?(?:${builderTables})\\b`,
		"g",
	);
	expect(countByFile(reads)).toEqual({
		"cli/src/commands/sync.ts": 2,
		"core/src/boundary-readiness-inventory.ts": 1,
		"core/src/coordinator-history.ts": 3,
		"core/src/coordinator-runtime.ts": 3,
		"core/src/export-import.ts": 3,
		"core/src/filters.ts": 4,
		"core/src/legacy-memory-scope.ts": 1,
		"core/src/legacy-recipient-policy-projection.ts": 3,
		"core/src/legacy-team-candidate.ts": 3,
		"core/src/legacy-team-setup-activation.ts": 4,
		"core/src/legacy-team-setup-completion-manifest.ts": 6,
		"core/src/legacy-team-setup-diagnosis.ts": 1,
		"core/src/legacy-team-setup-draft.ts": 6,
		"core/src/maintenance/scan-secrets.ts": 1,
		"core/src/managed-incremental-transfer.ts": 1,
		"core/src/managed-snapshot-page.ts": 1,
		"core/src/managed-snapshot-receiver.ts": 1,
		"core/src/memory-copies.ts": 1,
		"core/src/memory-correction-audience.ts": 1,
		"core/src/peer-project-filter-management.ts": 2,
		"core/src/project-relabel.ts": 1,
		"core/src/project-scope-settings.ts": 3,
		"core/src/project-space-refile.ts": 3,
		// When the exchange reads a Space again, because a Project came back to it. Grants nothing.
		"core/src/project-space-returns.ts": 2,
		"core/src/project-split-review.ts": 1,
		"core/src/project-withdrawal-state.ts": 2,
		"core/src/recipient-policy-onboarding.ts": 5,
		"core/src/recipient-policy-reconciler.ts": 2,
		"core/src/recipient-policy-reconciliation.ts": 1,
		"core/src/scope-backfill.ts": 1,
		"core/src/scope-visibility.ts": 3,
		"core/src/share-provisioning.ts": 2,
		"core/src/space-access-change.ts": 3,
		"core/src/space-content-hold.ts": 1,
		"core/src/space-hold-report.ts": 2,
		"core/src/space-placement-projection.ts": 2,
		"core/src/stale-groups.ts": 1,
		"core/src/store.ts": 1,
		"core/src/sync-replication.ts": 5,
		"core/src/sync-scope-protocol.ts": 1,
		// Which Spaces a Team review on this device would change. Grants nothing.
		"core/src/team-device-choices.ts": 1,
		"core/src/team-recovery-devices.ts": 1,
		"core/src/team-recovery-projects.ts": 1,
		"core/src/unapplied-changes-status.ts": 1,
		"viewer-server/src/routes/project-records.ts": 1,
		"viewer-server/src/routes/stats.ts": 7,
		"viewer-server/src/routes/sync.ts": 6,
		"viewer-server/src/routes/team-setup.ts": 3,
	});
});

it("lists every write to the tables that say who may have a Space", () => {
	// A stored refusal is lifted by what these tables hold, so a new writer has to check
	// `scope_membership_removal_state` as `scope-membership-cache.ts` does, or grant nothing.
	const tables = "replication_scopes|scope_memberships|scope_membership_[a-z_]+|space_read_denials";
	const builderTables = "replicationScopes|scopeMemberships";
	const writes = new RegExp(
		`\\b(?:INTO|UPDATE|DELETE\\s+FROM)\\s+(?:main\\.)?["\`]?(?:${tables})\\b` +
			`|\\.(?:insert|update|delete)\\(\\s*(?:schema\\.)?(?:${builderTables})\\b`,
		"g",
	);
	expect(countByFile(writes)).toEqual({
		// Creates the local Spaces, which no coordinator grants.
		"core/src/legacy-memory-scope.ts": 1,
		"core/src/space-read-denials.ts": 2,
	});
});

it("lists every mention of a paired device's Project filters", () => {
	expect(countByFile(/\bprojects_(?:include|exclude)_json\b/g)).toEqual({
		"core/src/coordinator-group-preferences.ts": 10,
		"core/src/db.ts": 2,
		"core/src/peer-project-filter-retention.ts": 20,
		"core/src/share-provisioning.ts": 2,
		"core/src/sync-discovery.ts": 2,
		"core/src/sync-replication.ts": 8,
		"core/src/types.ts": 2,
		"viewer-server/src/application/sync-status.ts": 2,
		"viewer-server/src/routes/sync.ts": 16,
	});
});

it("lists every place device code asks a coordinator to give access", () => {
	// Calls only: the definitions and the package's re-exports have no opening parenthesis
	// after the name, or are preceded by `function`.
	// A grant that an admin makes by hand goes through `coordinatorDirectGrantAction`, which asks
	// this device's sharing records first.
	const calls =
		/(?<!function )\bcoordinator(?:DirectGrant|GrantScopeMembership|GrantIdentityGroup)Action\(/g;
	expect(countByFile(calls)).toEqual({
		"cli/src/commands/coordinator-grant-identity-group.ts": 1,
		"cli/src/commands/this-device-db.ts": 1,
		"core/src/coordinator-actions.ts": 1,
		"viewer-server/src/routes/coordinator-device-check.ts": 1,
		"viewer-server/src/routes/sync.ts": 3,
	});
});
