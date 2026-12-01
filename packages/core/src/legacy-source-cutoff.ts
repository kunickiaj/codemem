import type { Database } from "./db.js";
import {
	hasCommittedLegacySourceHistory,
	readLegacySourceHistoryState,
} from "./legacy-source-history-store.js";
import { getVerifiedMemorySource, memorySourceNamespace } from "./memory-source-identity.js";
import { tableExists } from "./schema-lookups.js";
import { TransferPausedError } from "./transitioned-transfer-window.js";

/** Pin the installed source generation. A source outside the cutoff has no generation. */
export function captureLegacySourceGeneration(db: Database, sourceScopeId: string): number | null {
	const state = readLegacySourceHistoryState(db, sourceScopeId);
	if (state.kind === "untracked") return null;
	if (state.kind === "installed") return state.generation;
	throw new TransferPausedError(sourceScopeId);
}

/** Call inside the same SQLite transaction that selects or applies the payload. */
export function requireLegacySourceGeneration(
	db: Database,
	sourceScopeId: string,
	admitted: number | null,
): void {
	if (captureLegacySourceGeneration(db, sourceScopeId) !== admitted)
		throw new TransferPausedError(sourceScopeId);
}

export interface LegacySourceAdmission {
	readonly sourceScopeId: string;
	readonly generation: number;
}

/** Pin the scope and generation together before building a signed request. */
export function captureLegacySourceAdmission(
	db: Database,
	sourceScopeId: string,
): LegacySourceAdmission | undefined {
	const generation = captureLegacySourceGeneration(db, sourceScopeId);
	return generation === null ? undefined : { sourceScopeId, generation };
}

export function requireLegacySourceAdmission(
	db: Database,
	sourceScopeId: string,
	admission: LegacySourceAdmission | undefined,
): void {
	if (admission?.sourceScopeId !== sourceScopeId) throw new TransferPausedError(sourceScopeId);
	requireLegacySourceGeneration(db, sourceScopeId, admission.generation);
}

export function hasCurrentLegacyAdmission(
	db: Database,
	sourceScopeId: string,
	admission: LegacySourceAdmission | undefined,
): boolean {
	try {
		requireLegacySourceAdmission(db, sourceScopeId, admission);
		return true;
	} catch (error) {
		if (!(error instanceof TransferPausedError)) throw error;
		return false;
	}
}

export type LegacySourceCutoffRefusal =
	| "source_state_unavailable"
	| "source_paused"
	| "copy_not_current"
	| "origin_unverified"
	| "origin_conflict"
	| "participant_origin"
	| "participant_author_unclassified"
	| "source_receipt_unavailable";

export interface LegacySourceCutoffSelection {
	scopeIds: ReadonlySet<string>;
	admission?: LegacySourceAdmission;
	/** Per-source pins for a single outbound POST pass. */
	postAdmissions?: ReadonlyMap<string, LegacySourceAdmission>;
	/** Observation only. It can run inside the payload's read transaction. */
	onRefusal?: (scopeId: string, reason: LegacySourceCutoffRefusal) => void;
}

type LegacySourceSend = {
	sourceScopeId: string;
	localDeviceId?: string | null;
} & (
	| { mode: "scope"; copy?: never }
	| { mode?: "copy"; copy?: { memoryId: number; importKey: string } }
);

/**
 * A null result clears only this cutoff in the caller's read snapshot. Before acknowledging a
 * pause, callers still need to drain sends that selected data in an earlier snapshot.
 */
export function legacySourceSendRefusal(
	db: Database,
	input: LegacySourceSend,
): LegacySourceCutoffRefusal | null {
	return db.transaction(() => readLegacySourceSend(db, input))();
}

function readLegacySourceSend(
	db: Database,
	{ sourceScopeId, copy, localDeviceId, mode }: LegacySourceSend,
): LegacySourceCutoffRefusal | null {
	const state = readLegacySourceHistoryState(db, sourceScopeId);
	if (state.kind === "untracked" || state.kind === "history_required")
		return "source_state_unavailable";
	if (state.kind === "prepared") return "source_paused";
	if (mode === "scope") return null;

	const committed = hasCommittedLegacySourceHistory(db, sourceScopeId);
	if (!copy) return committed ? "origin_unverified" : null;
	const row = db
		.prepare<[number, string, string], { origin_device_id: string | null }>(
			"SELECT origin_device_id FROM memory_items WHERE id = ? AND scope_id = ? AND import_key = ?",
		)
		.get(copy.memoryId, sourceScopeId, copy.importKey);
	if (!row) return "copy_not_current";
	if (!committed) return null;
	return committedOriginRefusal(db, {
		sourceScopeId,
		importKey: copy.importKey,
		stamp: row.origin_device_id,
		localDeviceId,
	});
}

function committedOriginRefusal(
	db: Database,
	{
		sourceScopeId,
		importKey,
		stamp,
		localDeviceId,
	}: {
		sourceScopeId: string;
		importKey: string;
		stamp: string | null;
		localDeviceId: string | null | undefined;
	},
): LegacySourceCutoffRefusal | null {
	const namespace = memorySourceNamespace(importKey);
	if (!namespace || namespace === "local" || !tableExists(db, "memory_source_bindings"))
		return "origin_unverified";
	const proof = getVerifiedMemorySource(db, importKey);
	if (!proof) return "origin_unverified";
	if (
		proof.sourceDeviceId !== namespace ||
		(stamp?.trim() && stamp !== "local" && stamp !== namespace)
	)
		return "origin_conflict";

	if (!hasCommittedLegacySourceHistory(db, sourceScopeId, { participantDeviceId: namespace }))
		return null;
	// A local participant needs separate evidence that this copy did not move.
	return namespace === localDeviceId ? "participant_author_unclassified" : "participant_origin";
}
