import type { Database } from "./db.js";
import { MEMORY_AUTHOR_CHECK_ENABLED } from "./memory-author-switch.js";

/*
 * An answer about a device clears how far this device has read, so refused memories are read again
 * (read-again-after-answer.ts). The answer can come from another process while a sync pass runs. That
 * pass refused memories before the answer, and its position would skip them for good. So a pass
 * remembers the answers it started with, and saves a position only while they are still the same.
 */

const ANSWERS_SQL = `(SELECT json_group_array(json(answer)) FROM (
	SELECT json_array('own', device_id, pairing_instance_id, confirmed_at) AS answer
		FROM own_device_grants
	UNION ALL SELECT json_array('key', device_id, fingerprint, accepted_at)
		FROM memory_author_keys WHERE source = 'approved'
	ORDER BY answer))`;

/** The answers a pass started with. Null while the check of who wrote a memory is off. */
export type DeviceAnswers = string | null;

/** Read it before the position that the pass starts from. */
export function readDeviceAnswers(db: Database): DeviceAnswers {
	if (!MEMORY_AUTHOR_CHECK_ENABLED) return null;
	return db.prepare(`SELECT ${ANSWERS_SQL}`).pluck().get() as string;
}

/** SQL for "the answers are still these", with its parameters. Without answers it's always true. */
export function sameDeviceAnswers(answers: DeviceAnswers | undefined): {
	sql: string;
	params: string[];
} {
	return answers == null
		? { sql: "1", params: [] }
		: { sql: `${ANSWERS_SQL} = ?`, params: [answers] };
}

export function deviceAnswersChanged(db: Database, answers: DeviceAnswers | undefined): boolean {
	return answers != null && readDeviceAnswers(db) !== answers;
}
