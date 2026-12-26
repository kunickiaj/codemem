/**
 * Stored times are compared as text and read by SQLite's date functions, so an imported memory's
 * time has to be a date and a time that both can use. This covers what codemem and SQLite write:
 * `T` or a space, with or without seconds, a fraction and an offset. SQLite reads an offset only
 * with a colon, up to 14 hours. Years stop at 2999, so that no offset can carry a time past the
 * last date that SQLite reads, and a fraction stops at nine digits.
 */
const DATE_AND_TIME =
	/^([12]\d{3}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-](0\d|1[0-4]):[0-5]\d)?$/;

const TIME_FIELDS = ["created_at", "updated_at", "deleted_at"] as const;

type TimeField = (typeof TIME_FIELDS)[number];

/** February 30 parses as a day in March, so the date has to read back as it was written. */
function isCalendarDate(date: string): boolean {
	const day = new Date(`${date}T00:00:00Z`);
	return Number.isFinite(day.getTime()) && day.toISOString().startsWith(date);
}

function isTimestampOrAbsent(field: TimeField, value: unknown): boolean {
	if (value == null) return true;
	if (typeof value !== "string") return false;
	// A blank deletion time has always meant that the memory was not deleted.
	if (field === "deleted_at" && value.trim() === "") return true;
	const date = DATE_AND_TIME.exec(value)?.[1];
	return date !== undefined && isCalendarDate(date);
}

/** Refuses the whole file, before anything is written, when a memory's time can't be read. */
export function assertImportedMemoryTimes(memories: readonly Record<string, unknown>[]): void {
	for (const memory of memories) {
		const field = TIME_FIELDS.find((name) => !isTimestampOrAbsent(name, memory[name]));
		if (!field) continue;
		const id = String(memory.id ?? "without an id");
		throw new Error(
			`invalid_timestamp: memory ${id} has an unreadable ${field}. Write it as a date and time, such as 2026-03-01T10:00:00Z.`,
		);
	}
}
