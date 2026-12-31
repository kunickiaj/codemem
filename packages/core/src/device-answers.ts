import type { Database } from "./db.js";
import type { DeviceQuestionKind } from "./device-questions.js";
import { asExchangeWrite } from "./exchange-log.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";

/*
 * An answer about a device clears how far this device has read, so refused memories are read again
 * (read-again-after-answer.ts). The answer can come from another process while a sync pass runs. That
 * pass refused memories before the answer, and its position would skip them for good. So a pass
 * remembers how many answers there were when it started, and saves a position only while there are
 * no more. The answers themselves can't tell, because a confirmation can end before the pass does.
 * Resuming a stopped Project counts as an answer, because a pass skipped its changes until then.
 * So does deleting the copies of a Space that this device lost, and choosing a copy of a memory.
 */

// One row of authorship_recovery, which nothing else uses, counts the answers in its next_page.
const COUNTER = "peer_device_id = '' AND pairing_instance_id = '' AND scope_id = ''";
const ANSWERS_SQL = `COALESCE((SELECT CAST(next_page AS INTEGER) FROM authorship_recovery
	WHERE ${COUNTER}), 0)`;

/** How many answers there were when a pass started. Null while the author check is off. */
export type DeviceAnswers = number | null;

/** Read it before the position that the pass starts from. */
export function readDeviceAnswers(db: Database): DeviceAnswers {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return null;
	return db.prepare(`SELECT ${ANSWERS_SQL}`).pluck().get() as number;
}

/** Call it in the transaction that stores the answer. */
export function countDeviceAnswer(db: Database, kind: DeviceQuestionKind): void {
	countAnswer(db, kind === "approve_key" ? "key_approved" : "device_confirmed");
}

/** Call it in the transaction that resumes the Project. The table has no cause for it, and none is read. */
export function countProjectResume(db: Database): void {
	countAnswer(db, "device_confirmed");
}

/** Call it in the transaction that deletes received copies, because a running pass read them before. */
export function countDeletedCopies(db: Database): void {
	countAnswer(db, "device_confirmed");
}

/** Call it in the transaction that stores which copy a person uses, for the same reason. */
export function countCopyChoice(db: Database): void {
	countAnswer(db, "device_confirmed");
}

function countAnswer(db: Database, cause: "key_approved" | "device_confirmed"): void {
	// What an answer makes this device read again is forgotten by the caller, in the exchange too.
	asExchangeWrite(db, () =>
		db
			.prepare(`INSERT INTO authorship_recovery(peer_device_id, pairing_instance_id, scope_id, cause,
					next_page, requested_at) VALUES ('', '', '', ?, '1', ?)
				ON CONFLICT DO UPDATE SET cause = excluded.cause, requested_at = excluded.requested_at,
					next_page = CAST(${ANSWERS_SQL} + 1 AS TEXT)`)
			.run(cause, new Date().toISOString()),
	);
}

/** SQL for "nobody has answered since", with its parameters. Without answers it's always true. */
export function sameDeviceAnswers(answers: DeviceAnswers | undefined): {
	sql: string;
	params: number[];
} {
	return answers == null
		? { sql: "1", params: [] }
		: { sql: `${ANSWERS_SQL} = ?`, params: [answers] };
}

export function deviceAnswersChanged(db: Database, answers: DeviceAnswers | undefined): boolean {
	return answers != null && readDeviceAnswers(db) !== answers;
}
