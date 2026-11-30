export interface AttachmentKey {
	groupId: string;
	attemptId: string;
	sourceScopeId: string;
	destinationScopeId: string;
	/** The admin persists one opaque ID per group, source and Project, and reuses it across attempts. */
	assignmentId: string;
}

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
}
