import { SchemaMigrationFailedError, StoreUpgradeBlockedError } from "@codemem/core";

export const DATABASE_BUSY_MESSAGE =
	"The codemem database is busy: another codemem process is holding a write lock " +
	"(for example, maintenance after an upgrade). Try again in a minute; " +
	"`codemem maintenance status` shows running jobs.";

export function isDatabaseBusyError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED";
}

type FatalProcess = Pick<NodeJS.Process, "on" | "exit"> & {
	stderr: { write(text: string, callback: () => void): unknown };
};

function fatalErrorText(error: unknown): string {
	if (isDatabaseBusyError(error)) return DATABASE_BUSY_MESSAGE;
	if (error instanceof StoreUpgradeBlockedError) return error.message;
	// The message says why the upgrade stopped. The stack only helps someone debugging codemem.
	if (error instanceof SchemaMigrationFailedError && process.env.CODEMEM_DEBUG !== "1")
		return error.message;
	return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/**
 * Report a database that is locked, or that another process keeps from being upgraded, with
 * a plain message instead of a stack trace.
 * Other uncaught errors keep Node's default output and exit status.
 */
export function installDatabaseBusyHandler(target: FatalProcess = process): void {
	const report = (error: unknown): void => {
		// Exit only after stderr flushes; a piped stderr can otherwise drop the message.
		target.stderr.write(`${fatalErrorText(error)}\n`, () => target.exit(1));
	};
	target.on("uncaughtException", report);
	target.on("unhandledRejection", report);
}
