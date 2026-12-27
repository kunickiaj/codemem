import {
	ForgetHistoryUncertainError,
	ForgetMemoryMovedError,
	ForgetReassignedDeviceError,
} from "./memory-forget-history.js";

/**
 * A Forget whose transaction rolled back, so running it again is safe. People see this message.
 * The original error can name tables or hold memory text, so it is only kept in `cause`.
 */
export class ForgetNotSavedError extends Error {
	readonly code = "forget_not_saved";
	constructor(cause: unknown) {
		super("Could not forget this memory. Nothing changed. Try again.", { cause });
		this.name = "ForgetNotSavedError";
	}
}

/**
 * Runs a Forget's transaction with the write lock. Taking the lock and committing can fail too,
 * so the whole transaction is covered. A sync refusal keeps its own error: callers answer it
 * differently, and trying again doesn't help until sync recovers. The same goes for a copy that
 * moved away or whose history can't be verified, where trying again here doesn't help at all.
 */
export function saveForget<T>(transaction: { immediate: () => T }): T {
	try {
		return transaction.immediate();
	} catch (error) {
		if (error instanceof ForgetNotSavedError || isMemoryRefusal(error) || isSyncRefusal(error))
			throw error;
		throw new ForgetNotSavedError(error);
	}
}

/** Refusals of this one memory, whose message already says why. */
function isMemoryRefusal(
	error: unknown,
): error is ForgetHistoryUncertainError | ForgetMemoryMovedError | ForgetReassignedDeviceError {
	return (
		error instanceof ForgetHistoryUncertainError ||
		error instanceof ForgetMemoryMovedError ||
		error instanceof ForgetReassignedDeviceError
	);
}

function isSyncRefusal(error: unknown): boolean {
	return error instanceof Error && error.message === "sync_rebootstrap_in_progress";
}

const SYNC_BLOCKED_MESSAGE =
	"Sync on this device needs attention, so this memory wasn't forgotten. Nothing changed. Run `codemem sync attempts` to see why, then try Forget again after sync recovers.";

export interface ForgetRefusal {
	code:
		| "forget_not_saved"
		| "forget_memory_moved"
		| "forget_history_uncertain"
		| "forget_device_reassigned"
		| "sync_rebootstrap_in_progress";
	/** Safe to show: it never holds memory text, table names or another device. */
	message: string;
}

/** The code and advice for a Forget that changed nothing. Null for any other error. */
export function describeForgetRefusal(error: unknown): ForgetRefusal | null {
	if (isMemoryRefusal(error)) return { code: error.code, message: error.message };
	if (error instanceof ForgetNotSavedError) return { code: error.code, message: error.message };
	if (!isSyncRefusal(error)) return null;
	return { code: "sync_rebootstrap_in_progress", message: SYNC_BLOCKED_MESSAGE };
}

/** For an error that `describeForgetRefusal` doesn't know, so nothing says what was saved. */
export const FORGET_FAILED_MESSAGE =
	"codemem couldn't forget this memory. Check the memory before trying again.";
