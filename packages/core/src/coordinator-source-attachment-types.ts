export interface AttachmentKey {
	groupId: string;
	attemptId: string;
	sourceScopeId: string;
	destinationScopeId: string;
	/** The admin persists one opaque ID per group, source and Project, and reuses it across attempts. */
	assignmentId: string;
}

export function attachmentWireKey(key: AttachmentKey) {
	return {
		group_id: key.groupId,
		source_scope_id: key.sourceScopeId,
		destination_scope_id: key.destinationScopeId,
		attempt_id: key.attemptId,
		assignment_id: key.assignmentId,
	};
}

function validWireId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value === value.trim() &&
		!value.includes("\0")
	);
}

export function readAttachmentWireKey(data: Record<string, unknown>): AttachmentKey | null {
	const { group_id, source_scope_id, destination_scope_id, attempt_id, assignment_id } = data;
	if (
		!validWireId(group_id) ||
		!validWireId(source_scope_id) ||
		!validWireId(destination_scope_id) ||
		!validWireId(attempt_id) ||
		!validWireId(assignment_id) ||
		source_scope_id === destination_scope_id ||
		attempt_id === assignment_id
	)
		return null;
	return {
		groupId: group_id,
		sourceScopeId: source_scope_id,
		destinationScopeId: destination_scope_id,
		attemptId: attempt_id,
		assignmentId: assignment_id,
	};
}

export interface SourceAttachmentAckProof {
	deviceId: string;
	keyId: string;
	sourceGeneration: number;
}

export type SourceAttachmentAckResult =
	| { kind: "acknowledged" }
	| { kind: "refused"; reason: "acknowledgment_unavailable" };

export type SourceAttachmentRecoveryAction = "inspect" | "cancel_expired";

export interface SourceAttachmentCandidate {
	key: AttachmentKey;
	createDestination: boolean;
	/**
	 * Source members a new Project leaves out, because their sync filters already keep this
	 * Project from them. They remain senders of the Space. Only valid with createDestination.
	 */
	excludedDeviceIds?: string[];
}

export type SourceAttachmentApprovalRequest = SourceAttachmentCandidate &
	({ action: "preview" } | { action: "prepare"; approvedManifest: string });

type SourceAttachmentApprovalRefusal =
	| "approval_unavailable"
	| "approval_changed"
	| "prepare_conflict"
	/** The group is frozen, or adopted, and takes no direct access changes. */
	| "group_access_frozen"
	| "scope_membership_managed";

export type SourceAttachmentApprovalResult =
	| { kind: "preview"; manifest: string }
	| { kind: "prepared"; sourceGeneration: number; expiresAtMs: number }
	| { kind: "refused"; reason: SourceAttachmentApprovalRefusal };

export interface SourceAttachmentCommitRequest extends SourceAttachmentCandidate {
	action: "commit";
	sourceGeneration: number;
	recipientDeviceIds: string[] | null;
}

export type SourceAttachmentCommitResult =
	| { kind: "committed"; attachmentId: string; repeated: boolean }
	| { kind: "refused"; reason: string };

export type SourceAttachmentRecoveryResult =
	| { kind: "prepared" | "expired" | "cancelled" | "committed" }
	| {
			kind: "refused";
			reason: "attempt_recovery_unavailable" | "attempt_not_expired" | "terminal_conflict";
	  };

type EnrollmentBinding = readonly [
	deviceId: string,
	keyId: string,
	identityId: string | null,
	enrolledAt: string,
];

type MemberBinding = readonly [
	...EnrollmentBinding,
	role: string,
	membershipEpoch: number,
	membershipUpdatedAt: string,
];

interface ScopeBindings {
	scopeEpoch: number;
	members: readonly MemberBinding[];
}

export interface CoordinatorAttachmentEvidence {
	initiator: EnrollmentBinding;
	/** All legacy senders, including those excluded from the destination. */
	source: ScopeBindings;
	/** Absent means neither the destination scope nor any membership row exists. */
	destination: ScopeBindings | "absent";
	teamRemovalSeq: number;
	/** Sorted source members a created destination leaves out. Absent when none. */
	excludedDeviceIds?: string[];
}
