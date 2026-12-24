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
 * differently, and trying again doesn't help until sync recovers.
 */
export function saveForget<T>(transaction: { immediate: () => T }): T {
	try {
		return transaction.immediate();
	} catch (error) {
		if (error instanceof ForgetNotSavedError || isSyncRefusal(error)) throw error;
		throw new ForgetNotSavedError(error);
	}
}

function isSyncRefusal(error: unknown): boolean {
	return error instanceof Error && error.message === "sync_rebootstrap_in_progress";
}
