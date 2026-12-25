/**
 * Logs that a repeating task fails, without its error's message. A message can quote what a server
 * answered, such as a signed URL that a proxy page repeats, and it would reach the log on every try.
 */

/** Error class names that are safe to log. */
const LOGGABLE_ERROR_NAMES = new Set([
	"AbortError",
	"CoordinatorUrlRefusedError",
	"Error",
	"RangeError",
	"RemoteCoordinatorRequestError",
	"SqliteError",
	"SyntaxError",
	"TimeoutError",
	"TypeError",
]);

/** The error's class, with its HTTP status or SQLite code when it has one. Never throws. */
export function failureCategory(error: unknown): string {
	try {
		return error instanceof Error ? errorCategory(error) : "unknown";
	} catch {
		// Reading a property can throw, and the caller is already handling a failure.
		return "unknown";
	}
}

function errorCategory(error: Error & { status?: unknown; code?: unknown }): string {
	const { name: className, status, code } = error;
	const name = LOGGABLE_ERROR_NAMES.has(className) ? className : "unknown";
	if (Number.isInteger(status)) return `${name} ${status}`;
	if (name === "SqliteError" && typeof code === "string" && /^SQLITE_[A-Z_]+$/u.test(code))
		return `${name} ${code}`;
	return name;
}

/**
 * One task's failures. Each is logged once, and again only when its category changes or the task
 * succeeded in between, so a lasting failure doesn't log on every try.
 */
export class FailureLog {
	readonly #last = new Map<string, string>();

	constructor(
		private readonly failure: string,
		private readonly level: "warn" | "error",
	) {}

	/** `subject` keeps the failures of several peers or databases apart. It is not logged. */
	failed(category: string, subject = ""): void {
		if (this.#last.get(subject) === category) return;
		this.#last.set(subject, category);
		logWithoutThrowing(this.level, `${this.failure} (${category})`);
	}

	/** Drops the subjects that no longer exist, so one that returns starts over. */
	forget(isGone: (subject: string) => boolean): void {
		for (const subject of [...this.#last.keys()]) if (isGone(subject)) this.#last.delete(subject);
	}

	/** Returns whether the task had failed before. */
	succeeded(subject = ""): boolean {
		return this.#last.delete(subject);
	}
}

/** A logger that throws must not stop the task or hide its failure. */
export function logWithoutThrowing(level: "warn" | "error", message: string): void {
	try {
		console[level](`[codemem] ${message}`);
	} catch {
		// Nothing else can report it.
	}
}
