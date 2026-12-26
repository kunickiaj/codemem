/**
 * Stored times are compared as text, so an imported memory's time has to start with a date and a
 * time. This covers what codemem and SQLite write: `T` or a space, with or without seconds, a
 * fraction and an offset.
 */
const DATE_AND_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

const TIME_FIELDS = ["created_at", "updated_at", "deleted_at"] as const;

type TimeField = (typeof TIME_FIELDS)[number];

function isTimestampOrAbsent(field: TimeField, value: unknown): boolean {
	if (value == null) return true;
	if (typeof value !== "string") return false;
	// A blank deletion time has always meant that the memory was not deleted.
	if (field === "deleted_at" && value.trim() === "") return true;
	return DATE_AND_TIME.test(value) && Number.isFinite(Date.parse(value));
}

/** Refuses the whole file, before anything is written, when a memory's time can't be read. */
export function assertImportedMemoryTimes(memories: readonly Record<string, unknown>[]): void {
	for (const memory of memories) {
		const field = TIME_FIELDS.find((name) => !isTimestampOrAbsent(name, memory[name]));
		if (field) {
			throw new Error(
				`invalid_timestamp: memory ${String(memory.id ?? "without an id")} has an unreadable ${field}`,
			);
		}
	}
}
