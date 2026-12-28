import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { hash, identifier } from "./coordinator-device-ownership-evidence-classify.js";
import {
	MAX_PAIR_VETOES,
	type ManagedCurrentScopeInput,
	managedCurrentScopeStatements,
} from "./coordinator-managed-current-scope-queries.js";
import {
	isCurrentScopeMember,
	MEMBERSHIP_FIELDS,
	requireScopeAuthorizationRecord,
	SCOPE_FIELDS,
	scopeAuthorizationError,
} from "./coordinator-scope-authorization.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import {
	type EnrollmentDenial,
	type EvidenceRecord as Row,
	requireEvidence,
	verifyEnrollment,
} from "./coordinator-verified-enrollment.js";
import {
	isManagedRevision,
	type ManagedTransferDevicePin,
	type ManagedTransferScope,
} from "./managed-transfer-permission-contract.js";

export type { ManagedCurrentScopeInput } from "./coordinator-managed-current-scope-queries.js";

type ScopeDenial = "space_inactive" | "group_archived";
type PeerDenial = "membership_revoked" | EnrollmentDenial;

export type ManagedCurrentScopeResult =
	| {
			readonly kind: "current";
			readonly scope: ManagedTransferScope;
			readonly authorityRevision: number;
			readonly membershipEpoch: number;
			readonly sender: ManagedTransferDevicePin;
			readonly receiver: ManagedTransferDevicePin;
	  }
	| { readonly kind: "denied"; readonly reason: ScopeDenial | PeerDenial | "preserved_scope_veto" }
	| { readonly kind: "unavailable" };

type ScopeRow = CoordinatorScope & Row;
type ReadBatch = NonNullable<AuthLinkBackend["readBatch"]>;

const unavailable = { kind: "unavailable" } as const;
const denied = (reason: Extract<ManagedCurrentScopeResult, { kind: "denied" }>["reason"]) =>
	({ kind: "denied", reason }) as const;

function captureInput(raw: ManagedCurrentScopeInput): ManagedCurrentScopeInput {
	const { coordinatorId, groupId, scopeId, senderDeviceId, receiverDeviceId } = raw;
	requireEvidence(
		[coordinatorId, groupId, scopeId, senderDeviceId, receiverDeviceId].every(identifier) &&
			senderDeviceId !== receiverDeviceId,
	);
	return { coordinatorId, groupId, scopeId, senderDeviceId, receiverDeviceId };
}

function validatedScope(rows: Row[], input: ManagedCurrentScopeInput) {
	requireEvidence(rows.length === 1);
	const scope = rows[0] as ScopeRow;
	requireScopeAuthorizationRecord(scope, SCOPE_FIELDS);
	requireEvidence(
		scope.scope_id === input.scopeId &&
			scope.coordinator_id === input.coordinatorId &&
			scope.group_id === input.groupId &&
			scope.found_group_id === scope.group_id &&
			scope.space_kind === 1 &&
			scope.managed_scope_id === scope.scope_id &&
			scope.managed_coordinator_id === scope.coordinator_id &&
			scope.managed_group_id === scope.group_id &&
			isManagedRevision(scope.revision) &&
			(scope.archived_at === null || identifier(scope.archived_at)),
	);
	const error = scopeAuthorizationError(scope, input.groupId);
	requireEvidence(error === null || (error === "scope_inactive" && scope.status === "removed"));
	return { scope, revision: scope.revision };
}

function isPairDevice(value: unknown, input: ManagedCurrentScopeInput): boolean {
	return value === input.senderDeviceId || value === input.receiverDeviceId;
}

function validateVetoes(rows: Row[], input: ManagedCurrentScopeInput, revision: number): boolean {
	requireEvidence(rows.length <= MAX_PAIR_VETOES);
	for (const veto of rows) {
		requireEvidence(
			veto.scope_id === input.scopeId &&
				veto.coordinator_id === input.coordinatorId &&
				veto.group_id === input.groupId &&
				isPairDevice(veto.device_id, input) &&
				isManagedRevision(veto.preserved_at_revision) &&
				veto.preserved_at_revision <= revision &&
				identifier(veto.team_id) &&
				hash(veto.evidence_digest) &&
				veto.historical_digest === veto.evidence_digest &&
				hash(veto.original_key_fingerprint) &&
				veto.bound_team_id === veto.team_id &&
				veto.team_group_id === veto.group_id &&
				identifier(veto.team_bound_at) &&
				(veto.team_source === "admin" ||
					veto.team_source === "invitation" ||
					veto.team_source === "backfill"),
		);
	}
	return rows.length > 0;
}

function validateMembership(row: Row | undefined, scope: CoordinatorScope): boolean {
	requireScopeAuthorizationRecord(row, MEMBERSHIP_FIELDS);
	const member = row as unknown as CoordinatorScopeMembership;
	requireEvidence(
		member.scope_id === scope.scope_id &&
			member.group_id === scope.group_id &&
			member.coordinator_id === scope.coordinator_id &&
			(member.manifest_hash === null || member.manifest_hash === scope.manifest_hash) &&
			(member.manifest_issuer_device_id === null ||
				member.manifest_issuer_device_id === scope.manifest_issuer_device_id),
	);
	// Revocations can advance the individual member's epoch without granting at that epoch.
	if (member.status === "revoked") return false;
	// At the Space's epoch or above it. Turning a device off and on raises its own.
	requireEvidence(isCurrentScopeMember(scope, member));
	return true;
}

async function verifyPeer(
	deviceId: string,
	memberships: Row[],
	enrollments: Row[],
	scope: CoordinatorScope,
): Promise<{ pin: ManagedTransferDevicePin; denial: PeerDenial | null }> {
	const memberActive = validateMembership(
		memberships.find((row) => row.device_id === deviceId),
		scope,
	);
	const { pin, denial } = await verifyEnrollment(enrollments, deviceId, scope);
	if (denial) return { pin, denial };
	if (!memberActive) return { pin, denial: "membership_revoked" };
	return { pin, denial: null };
}

/** Internal read-only evidence. A current pair grants no permission. */
export async function readManagedCurrentScope(
	readBatch: ReadBatch | undefined,
	raw: ManagedCurrentScopeInput,
	options: { checkTemporaryTriggers?: true } = {},
): Promise<ManagedCurrentScopeResult> {
	try {
		const input = captureInput(raw);
		if (!readBatch) return unavailable;
		const statements = managedCurrentScopeStatements(input, options);
		const result = await readBatch<Row>(statements);
		requireEvidence(result.length === statements.length);
		const [ready, scopes, memberships, enrollments, vetoes] = result;
		requireEvidence(ready?.length === 1 && ready[0]?.present === 1 && scopes && vetoes);
		const { scope, revision } = validatedScope(scopes, input);
		const vetoed = validateVetoes(vetoes, input, revision);
		if (scope.status !== "active") return denied("space_inactive");
		if (scope.archived_at !== null) return denied("group_archived");
		requireEvidence(memberships?.length === 2 && enrollments?.length === 2);
		const [sender, receiver] = await Promise.all(
			[input.senderDeviceId, input.receiverDeviceId].map((deviceId) =>
				verifyPeer(deviceId, memberships, enrollments, scope),
			),
		);
		requireEvidence(
			sender &&
				receiver &&
				sender.pin.keyId !== receiver.pin.keyId &&
				sender.pin.bindingId !== receiver.pin.bindingId,
		);
		if (vetoed) return denied("preserved_scope_veto");
		const peerDenial = sender.denial ?? receiver.denial;
		if (peerDenial) return denied(peerDenial);
		return {
			kind: "current",
			scope: {
				coordinatorId: input.coordinatorId,
				groupId: input.groupId,
				scopeId: scope.scope_id,
			},
			authorityRevision: revision,
			membershipEpoch: scope.membership_epoch,
			sender: sender.pin,
			receiver: receiver.pin,
		};
	} catch {
		return unavailable;
	}
}
