import type { Database } from "./db.js";
import {
	captureLegacySourceGeneration,
	requireLegacySourceAdmission,
} from "./legacy-source-cutoff.js";
import { parseLegacySourceGeneration } from "./legacy-source-generation-wire.js";
import {
	committedLegacyReceiptScopes,
	hasCommittedLegacySourceReceipt,
} from "./legacy-source-history-store.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import { tableExists } from "./schema-lookups.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

export const LEGACY_SOURCE_RECEIPT_FIELD = "legacy_source_receipt";

export interface LegacySourceReceiptProof {
	attempt_id: string;
	assignment_id: string;
	source_generation: number;
}

export interface LegacySourceReceiptPair {
	source: string;
	boundary: string;
}

function parseReceipt(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { attempt_id, assignment_id, source_generation } = value as Record<string, unknown>;
	if (
		typeof attempt_id !== "string" ||
		!attempt_id ||
		typeof assignment_id !== "string" ||
		!assignment_id
	)
		return null;
	const generation = parseLegacySourceGeneration(source_generation);
	if (generation === null || generation === 0) return null;
	return { attemptId: attempt_id, assignmentId: assignment_id, generation };
}

/** A retained receipt belongs only to the crossing it proves. */
export function resolveOutboundLegacySourceReceipt(
	db: Database,
	destinationScopeId: string,
	author: string,
	proof: unknown,
) {
	const receipt = parseReceipt(proof);
	if (!receipt) throw new TransferPausedError(destinationScopeId);
	const scopes = committedLegacyReceiptScopes(db, { ...receipt, author });
	if (!scopes) throw new TransferPausedError(destinationScopeId);
	if (scopes.source === destinationScopeId || scopes.boundary !== destinationScopeId) return null;
	return { ...receipt, source: scopes.source };
}

/** Refresh the generation of a matching receipt without changing its commitment. */
export function refreshOutboundLegacySourceReceipt(
	db: Database,
	receipt: NonNullable<ReturnType<typeof resolveOutboundLegacySourceReceipt>>,
) {
	const { source } = receipt;
	const generation = captureLegacySourceGeneration(db, source);
	if (generation === null || generation < receipt.generation) throw new TransferPausedError(source);
	return {
		attempt_id: receipt.attemptId,
		assignment_id: receipt.assignmentId,
		source_generation: generation,
	};
}

export function pinOutboundLegacySourceReceipt(
	db: Database,
	destinationScopeId: string,
	author: string,
	proof: unknown,
	item?: { reassignment: unknown },
) {
	const receipt = resolveOutboundLegacySourceReceipt(db, destinationScopeId, author, proof);
	if (!receipt) return null;
	if (item && !matchesScopeReassignment(item.reassignment, receipt.source, destinationScopeId))
		return null;
	return {
		sourceScopeId: receipt.source,
		proof: refreshOutboundLegacySourceReceipt(db, receipt),
	};
}

export function matchesScopeReassignment(marker: unknown, source: string, destination: string) {
	if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
	const { old_scope_id, new_scope_id } = marker as Record<string, unknown>;
	return old_scope_id === source && new_scope_id === destination;
}

/** A receipt supplements normal scope authorization. It never creates a source binding. */
export function requireLegacySourceReceipt(
	db: Database,
	{
		sourceScopeId,
		destinationScopeId,
		entityId,
		authenticatedAuthor,
		proof,
	}: {
		sourceScopeId: string;
		destinationScopeId: string;
		entityId: string;
		authenticatedAuthor: string;
		proof: unknown;
	},
): LegacySourceReceiptPair {
	const receipt = parseReceipt(proof);
	if (
		!db.inTransaction ||
		sourceScopeId === destinationScopeId ||
		!receipt ||
		authenticatedAuthor === "local" ||
		memorySourceNamespace(entityId) !== authenticatedAuthor ||
		!tableExists(db, "memory_source_bindings") ||
		getVerifiedMemorySource(db, entityId)?.sourceDeviceId !== authenticatedAuthor
	)
		throw new TransferPausedError(sourceScopeId);
	requireLegacySourceAdmission(db, sourceScopeId, {
		sourceScopeId,
		generation: receipt.generation,
	});
	if (
		!hasCommittedLegacySourceReceipt(db, {
			...receipt,
			sourceScopeId,
			destinationScopeId,
			author: authenticatedAuthor,
		})
	)
		throw new TransferPausedError(sourceScopeId);
	return { source: sourceScopeId, boundary: destinationScopeId };
}
