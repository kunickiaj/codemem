import { createHash, randomBytes } from "node:crypto";
import type { Database } from "./db.js";
import {
	type CheckManagedTransferPermissionOptions,
	sendManagedTransferPermitCommand,
} from "./managed-transfer-permission.js";
import {
	isManagedRevision,
	type ManagedTransferContext,
	type ManagedTransferPermissionRequest,
	managedTransferRequestBody,
	validManagedTransferContext,
} from "./managed-transfer-permission-contract.js";
import { TransferPausedError } from "./transfer-paused.js";
import { recordingUnapplied } from "./unapplied-changes.js";

export interface SignedManagedTransferPage {
	bytes: Uint8Array;
	timestamp: string;
	signature: string;
}

export interface ManagedTransferPageBoundary {
	enabled: true;
	requestNonce: string;
	/** Exact transfer request bytes obtained from this endpoint's authenticated transport. */
	requestBytes: Uint8Array;
	permission: Omit<CheckManagedTransferPermissionOptions, "requester">;
}

export type ManagedTransferEffectResult<T> =
	| { kind: "finished"; result: T }
	| { kind: "no-effect"; error: unknown };

export async function handOffManagedTransfer<T>(
	prepare: () => T,
	publish: (value: T) => Promise<void>,
): Promise<ManagedTransferEffectResult<void>> {
	let page: T;
	try {
		page = prepare();
	} catch (error) {
		// No transport handoff was attempted.
		return { kind: "no-effect", error };
	}
	await publish(page);
	return { kind: "finished", result: undefined };
}

export function applyManagedTransferTransaction<T>(
	db: Database,
	commit: () => T,
): ManagedTransferEffectResult<T> {
	if (db.inTransaction) throw new Error("Managed transfer requires its own transaction.");
	let callbackFailure: { error: unknown } | undefined;
	const apply = db.transaction(() => {
		try {
			return commit();
		} catch (error) {
			callbackFailure = { error };
			throw error;
		}
	});
	try {
		// Changes skipped inside are recorded once this transaction has ended, unless it failed.
		return { kind: "finished", result: recordingUnapplied(db, () => apply.immediate()) };
	} catch (error) {
		// Do not treat an error during commit or rollback as proof that nothing committed.
		if (!callbackFailure || callbackFailure.error !== error || db.inTransaction) throw error;
		return { kind: "no-effect", error };
	}
}

function effectStillAdmitted(permission: CheckManagedTransferPermissionOptions): boolean {
	const { coordinatorId, groupId, scopeId, authorityRevision } = permission.context;
	try {
		const floor = permission.readRevisionFloor({ coordinatorId, groupId, scopeId });
		return !permission.signal?.aborted && isManagedRevision(floor) && floor <= authorityRevision;
	} catch {
		return false;
	}
}

/** Hold the permit until the effect can no longer release bytes or apply a write. */
export async function runWithManagedTransferPermit<T>(
	boundary: ManagedTransferPageBoundary,
	requester: ManagedTransferPermissionRequest["requester"],
	effect: (
		context: ManagedTransferContext,
	) => ManagedTransferEffectResult<T> | Promise<ManagedTransferEffectResult<T>>,
): Promise<{ result: T; permitCompleted: boolean }> {
	const { permission, requestBytes } = boundary;
	if (
		boundary.enabled !== true ||
		!validManagedTransferContext(permission.context) ||
		createHash("sha256").update(requestBytes).digest("hex") !== permission.context.requestHash
	)
		throw new TransferPausedError(permission.context.scopeId);
	const context = JSON.parse(
		managedTransferRequestBody(permission.context, requester),
	) as ManagedTransferContext;
	const request = { ...permission, requester, context };
	const permitId = randomBytes(16).toString("hex");
	if (!(await sendManagedTransferPermitCommand(request, { action: "acquire", permitId })))
		throw new TransferPausedError(context.scopeId);

	const complete = () =>
		sendManagedTransferPermitCommand(
			{ ...request, signal: undefined },
			{ action: "complete", permitId },
		);
	if (!effectStillAdmitted(request)) {
		// No effect entered, so completion is safe even if the original signal was aborted.
		await complete();
		throw new TransferPausedError(context.scopeId);
	}
	// An unclassified rejection is not evidence that the effect finished.
	const outcome = await effect(context);
	const permitCompleted = await complete();
	if (outcome.kind === "no-effect") throw outcome.error;
	return { result: outcome.result, permitCompleted };
}
