import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { beginLearningAccess } from "./learning-access.js";
import { learningJudgmentResult } from "./learning-judgment.js";
import { isComparisonPilotStore } from "./learning-pilot-store.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

const endpoint = z.strictObject({
	id: z.number().int().positive(),
	rev: z.number().int().positive(),
	stamp: z.string().regex(/^[a-f0-9]{64}$/),
});
const label = z.string().trim().min(1).max(128);
const inputSchema = z.strictObject({
	from: endpoint,
	to: endpoint,
	preferenceVersion: z.number().int().positive(),
	provider: label,
	requestedModel: label,
	policyVersion: label,
});
type Input = z.infer<typeof inputSchema>;
type Reads = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Lease = { id: string; lease: string };

function activeInput(db: PackDeliveryStore["db"], { id, lease }: Lease, now: number) {
	const row = db
		.prepare<
			[string, string, number],
			{ input_json: string }
		>(`SELECT input_json FROM project_learning_comparisons
		WHERE id=? AND lease=? AND retry_at>? AND result_json IS NULL`)
		.get(id, lease, now);
	return row ? decode(inputSchema, row.input_json) : null;
}

function decode<T>(schema: z.ZodType<T>, value: string) {
	try {
		return schema.parse(JSON.parse(value));
	} catch {
		// Neither parser diagnostics nor stored evidence belong in worker logs.
		throw new Error("invalid_learning_comparison");
	}
}

function currentId(read: Reads, input: Input) {
	const { from, to } = input;
	if (from.id === to.id) return null;
	for (const ref of [from, to]) {
		if (read.memory(ref.id)?.rev !== ref.rev || read.comparisonStamp(ref.id) !== ref.stamp)
			return null;
	}
	return comparisonId(read.ownerStamp, input);
}

/** Check a committed reservation under the caller's source lock. This grants no provider access. */
export function currentComparisonLease(
	db: PackDeliveryStore["db"],
	read: Reads,
	reservation: Lease,
) {
	if (!db.inTransaction) return null;
	const input = activeInput(db, reservation, Date.now());
	if (!input || currentId(read, input) !== reservation.id) return null;
	return input;
}

// A damaged record can be omitted from display, but verification must account for possible conflict.
export function replayPair(comparisons: ReturnType<typeof beginComparisonStore>, id: string) {
	try {
		return comparisons.replay(id);
	} catch (error) {
		if (error instanceof Error && error.message === "invalid_learning_comparison") return "corrupt";
		throw error;
	}
}

function comparisonId(ownerStamp: string, input: Input) {
	return createHash("sha256")
		.update(JSON.stringify(["comparison-v1", ownerStamp, input]))
		.digest("hex");
}

type ComparisonRow = {
	id: string;
	from_id: number;
	to_id: number;
	input_json: string;
	pending: number;
};

// Retained history is not a competing decision after opt-out. Only discount
// earlier generations when the stored identity binds both endpoints and version.
export function projectionRows(
	db: PackDeliveryStore["db"],
	ownerStamp: string,
	version: number,
	id: number,
) {
	const rows = db
		.prepare<
			[number, number],
			ComparisonRow
		>(`SELECT id,from_id,to_id,input_json,result_json IS NULL AS pending
		FROM project_learning_comparisons WHERE from_id=? OR to_id=? LIMIT 65`)
		.all(id, id);
	if (rows.length > 64) return null;
	const current = [];
	for (const row of rows) {
		let input: Input;
		try {
			input = decode(inputSchema, row.input_json);
		} catch {
			return null;
		}
		if (
			input.from.id !== row.from_id ||
			input.to.id !== row.to_id ||
			comparisonId(ownerStamp, input) !== row.id ||
			input.preferenceVersion > version
		)
			return null;
		if (input.preferenceVersion === version) current.push(row);
	}
	return current;
}

function canReserve(db: PackDeliveryStore["db"], id: string | null, now: number) {
	if (!id) return false;
	return !db
		.prepare(`SELECT 1 FROM project_learning_comparisons WHERE id=?
		AND (result_json IS NOT NULL OR retry_at>? OR attempts>=3)`)
		.get(id, now);
}

function reservePair(db: PackDeliveryStore["db"], id: string | null, input: Input, now: number) {
	if (!id) return null;
	const lease = randomUUID();
	// A crashed worker may retry after the lease. Older results cannot win a new lease.
	const result = db
		.prepare(`INSERT INTO project_learning_comparisons
		(id,from_id,to_id,lease,retry_at,attempts,input_json)
		VALUES (?,?,?,?,?,1,?)
		ON CONFLICT(id) DO UPDATE SET lease=excluded.lease,retry_at=excluded.retry_at,attempts=attempts+1
		WHERE result_json IS NULL AND retry_at<=? AND attempts<3`)
		.run(id, input.from.id, input.to.id, lease, now + 60_000, JSON.stringify(input), now);
	return result.changes === 1 ? { id, lease } : null;
}

/** Both the winning worker and a peer that found its active lease can recover a crash. */
function reserveWithExpiry(
	db: PackDeliveryStore["db"],
	id: string | null,
	input: Input,
	now: number,
) {
	if (!id) return null;
	const lease = reservePair(db, id, input, now);
	return { lease, retryAt: retryTime(db, id) };
}

function retryTime(db: PackDeliveryStore["db"], id: string | null) {
	if (!id) return;
	return db
		.prepare<[string], number>(`SELECT retry_at FROM project_learning_comparisons
			WHERE id=? AND result_json IS NULL AND attempts<3`)
		.pluck()
		.get(id);
}

function withinCutoff(db: PackDeliveryStore["db"], input: Input, through: string) {
	const lookup = db.prepare<[number], { created_at: string; updated_at: string }>(
		"SELECT created_at,updated_at FROM memory_items WHERE id=?",
	);
	return [input.from, input.to].every(({ id }) => {
		const row = lookup.get(id);
		if (!row || row.created_at > row.updated_at || row.updated_at > through) return false;
		return [row.created_at, row.updated_at, through].every(
			(value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
		);
	});
}

function reservationMethods(
	db: PackDeliveryStore["db"],
	access: ReturnType<typeof beginLearningAccess>,
	current: (read: Reads, input: Input) => string | null,
	wallTime: () => number,
) {
	return {
		retryAt(raw: Input) {
			const input = inputSchema.parse(raw);
			return access.useShadowReads((read) => retryTime(db, current(read, input)));
		},
		reserve(raw: Input, now?: number) {
			const input = inputSchema.parse(raw);
			return access.useShadowReads((read) =>
				reservePair(db, current(read, input), input, now ?? wallTime()),
			);
		},
		reserveWithRetry(raw: Input) {
			const input = inputSchema.parse(raw);
			return access.useShadowReads((read) =>
				reserveWithExpiry(db, current(read, input), input, wallTime()),
			);
		},
	};
}

/** Reservations and proposals share the lifetime of both preview anchors. Neither is a claim. */
export function beginComparisonStore(
	store: PackDeliveryStore,
	repository: string,
	signal: AbortSignal,
	through?: string,
	wallTime: () => number = Date.now,
) {
	const { db } = store;
	const access = beginLearningAccess(store, repository);
	const enabled = db.prepare(
		"SELECT 1 FROM local_adaptive_learning WHERE id=1 AND version=? AND enabled=1",
	);
	function current(read: Reads, input: Input) {
		if (signal.aborted || !enabled.get(input.preferenceVersion)) return null;
		if (through !== undefined && !withinCutoff(db, input, through)) return null;
		return currentId(read, input);
	}
	return {
		/** A status check should not consume an attempt or run again for a completed pair. */
		available(raw: Input) {
			const input = inputSchema.parse(raw);
			return access.useShadowReads((read) => canReserve(db, current(read, input), wallTime()));
		},
		...reservationMethods(db, access, current, wallTime),
		start<T>(reservation: Lease, run: () => Promise<T>) {
			if (!isComparisonPilotStore(store) || db.inTransaction) return null;
			return access.useShadowReads((read) => {
				const input = activeInput(db, reservation, wallTime());
				if (!input || current(read, input) !== reservation.id) return null;
				const pending = run();
				// A failed transaction close can prevent the caller from receiving this handle.
				void pending.catch(() => undefined);
				return { pending };
			});
		},
		complete(reservation: Lease, result: z.infer<typeof learningJudgmentResult>, now?: number) {
			const answer = learningJudgmentResult.parse(result);
			return access.useShadowReads((read) => {
				const { id, lease } = reservation;
				const input = activeInput(db, reservation, now ?? wallTime());
				if (!input || current(read, input) !== id) return false;
				return (
					db
						.prepare("UPDATE project_learning_comparisons SET result_json=? WHERE id=? AND lease=?")
						.run(JSON.stringify(answer), id, lease).changes === 1
				);
			});
		},
		replay(id: string) {
			return access.useShadowReads((read) => {
				const row = db
					.prepare<
						[string],
						{ input_json: string; result_json: string }
					>(`SELECT input_json,result_json
					FROM project_learning_comparisons WHERE id=? AND result_json IS NOT NULL`)
					.get(id);
				if (!row) return null;
				const input = decode(inputSchema, row.input_json);
				if (current(read, input) !== id) return null;
				return { input, result: decode(learningJudgmentResult, row.result_json) };
			});
		},
	};
}
