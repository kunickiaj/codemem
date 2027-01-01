import type { Database } from "./db.js";
import { recordSyncAttempt } from "./sync-discovery.js";
import { categorizeSyncFailure } from "./sync-failure-classification.js";
import type { SyncFailureCategory } from "./sync-pass.js";
import {
	recordSyncTransferObservation,
	type SyncTransferDirection,
	type SyncTransferErrorCode,
} from "./sync-transfer-activity.js";
import { noteScopeReceiveError } from "./sync-transfer-scope-errors.js";
import { completeScopePull } from "./sync-transfer-scope-settle.js";

/*
 * Records one pass of the single exchange where status, doctor and Devices already look: the sync
 * attempt and the send and receive observations.
 */

/** How one stream of a pass ended. */
type StreamOutcome =
	| "done"
	| "more"
	| "waiting"
	| "refused"
	| "start_over"
	| "bad_position"
	| "too_large"
	| "failed";

/** What this module reads of a pass's result. */
export interface RecordedExchangePass {
	ended:
		| "later"
		| "deadline"
		| "timeout"
		| "unpaired"
		| "unauthorized"
		| "protocol"
		| "peer_off"
		| "other_pair_kind"
		| "send_failed"
		| null;
	notices: StreamOutcome | null;
	/** Changes stored here, and changes of this device that the peer is past. */
	opsIn?: number;
	opsOut?: number;
	spaces: { space: string; in: StreamOutcome; out: StreamOutcome; error?: string }[];
}

export interface ExchangePassRecord {
	/** Null when the pass threw, so there is no result. */
	pass: RecordedExchangePass | null;
	/**
	 * Why the transport failed: the connection factory's `lastFailure()`, or what the send threw.
	 * Its text is stored as it is, because an outdated peer is recognized by it.
	 */
	failure?: unknown;
	transport: "direct" | "relay";
	/** The pairing and pinned key the pass ran under. A device that changed either gets no record. */
	pairingInstanceId: string;
	pinnedFingerprint: string;
}

interface Failure {
	error: string;
	category: SyncFailureCategory;
	code: SyncTransferErrorCode;
	/** The Space a refused or failed receive belongs to. */
	space?: string;
}

type Judged = Record<SyncTransferDirection, Failure | null>;

const both = (failure: Failure): Judged => ({ send: failure, receive: failure });

function transportFailure(failure: unknown): Judged {
	const error = failure instanceof Error ? failure.message : String(failure);
	return both({ error, category: categorizeSyncFailure(error), code: "exchange_failed" });
}

/** A pass that the peer or the clock ended before the Spaces could be judged. */
const ENDED: Partial<Record<NonNullable<RecordedExchangePass["ended"]>, SyncFailureCategory>> = {
	timeout: "connectivity",
	unauthorized: "trust",
	protocol: "compatibility",
	peer_off: "compatibility",
	other_pair_kind: "compatibility",
	send_failed: "connectivity",
};

/**
 * A stream that isn't where it should be after the pass. `waiting` is reported with the waiting
 * changes, and a later pass or the peer's own carries on with `more` and `too_large`. `start_over`
 * is left when the start over couldn't be taken in this pass.
 */
function stuck(outcome: StreamOutcome | null): Pick<Failure, "category" | "code"> | null {
	if (outcome === "refused") return { category: "scope", code: "scope_rejected" };
	if (outcome === "failed" || outcome === "bad_position" || outcome === "start_over")
		return { category: "other", code: "exchange_failed" };
	return null;
}

function streamFailure(pass: RecordedExchangePass, stream: "in" | "out"): Failure | null {
	// A refusal speaks for the direction before another failure: only it is kept by Space.
	const space =
		pass.spaces.find((candidate) => candidate[stream] === "refused") ??
		pass.spaces.find((candidate) => stuck(candidate[stream]));
	const found = space && stuck(space[stream]);
	if (space && found) {
		// A Space carries one error text. With both directions stuck, it can't be told whose it is.
		const other = stuck(space[stream === "in" ? "out" : "in"]);
		const error = (!other && space.error) || `exchange_space_${space[stream]}`;
		return { ...found, error, space: space.space };
	}
	const notices = stuck(pass.notices);
	return notices && { ...notices, error: "exchange_notices_failed" };
}

/** What to record for each direction, or null when the pass says nothing about the peer. */
function judge({ pass, failure }: Pick<ExchangePassRecord, "pass" | "failure">): Judged | null {
	// The peer asked for a later pass, or the pairing changed under this one.
	if (pass?.ended === "later" || pass?.ended === "unpaired") return null;
	if (failure !== undefined && failure !== null) return transportFailure(failure);
	if (!pass) return null;
	const category = pass.ended && ENDED[pass.ended];
	if (category)
		return both({ error: `exchange_pass_${pass.ended}`, category, code: "exchange_failed" });
	// Out of time before any Space had its turn: nothing was exchanged, and nothing was refused.
	if (pass.ended === "deadline" && pass.spaces.length === 0 && !stuck(pass.notices)) return null;
	return { receive: streamFailure(pass, "in"), send: streamFailure(pass, "out") };
}

/** The text that the recorded attempt gets for a pass that didn't work. */
export function exchangePassError(pass: RecordedExchangePass): string | undefined {
	const judged = judge({ pass });
	return (judged?.receive ?? judged?.send)?.error;
}

/** Whether the peer is still paired as it was when the pass began. */
export const pairingStillExists = (
	db: Database,
	peerDeviceId: string,
	{
		pairingInstanceId,
		pinnedFingerprint,
	}: Pick<ExchangePassRecord, "pairingInstanceId" | "pinnedFingerprint">,
): boolean =>
	db
		.prepare(`SELECT 1 FROM sync_peers
			WHERE peer_device_id = ? AND pairing_instance_id = ? AND pinned_fingerprint = ?`)
		.get(peerDeviceId, pairingInstanceId, pinnedFingerprint) !== undefined;

/**
 * A receive error that names a Space stays until that Space has been read to its end: a change can
 * still wait for a retry after a pass without a failure, and a pass doesn't reach every Space. An
 * error that names none, as the apply step records it, stays until a whole pass has read every Space
 * to its end. What was sent has no such record, so a whole pass without a failure clears it.
 */
function recordDirections(
	db: Database,
	peerDeviceId: string,
	judged: Judged,
	record: ExchangePassRecord,
): void {
	const { pass, pairingInstanceId, pinnedFingerprint } = record;
	// A pass that ran out of time has not retried everything that failed before.
	const complete = pass?.ended === null;
	const pairing = { pairingInstanceId, pinnedFingerprint };
	for (const direction of ["send", "receive"] as const)
		recordSyncTransferObservation(db, peerDeviceId, direction, {
			errorCode: judged[direction]?.code,
			scopeId: judged[direction]?.space,
			preserveError: !complete,
			preserveScopedError: direction === "receive",
			...pairing,
		});
	const readAll = complete && pass?.spaces.every((space) => space.in === "done");
	// With no Space listed, completing one leaves an error that names none.
	// The observation above names one Space. Each refused one has to be read before the error goes.
	for (const space of pass?.spaces ?? [])
		if (space.in === "refused")
			noteScopeReceiveError(db, {
				peerDeviceId,
				scopeId: space.space,
				errorCode: "scope_rejected",
				...pairing,
			});
	const servedScopeIds = readAll ? pass.spaces.map((space) => space.space) : [];
	for (const space of pass?.spaces ?? [])
		if (space.in === "done")
			completeScopePull(db, {
				peerDeviceId,
				scopeId: space.space,
				servedScopeIds,
				...pairing,
			});
}

export function recordExchangePass(
	db: Database,
	peerDeviceId: string,
	record: ExchangePassRecord,
): void {
	const judged = judge(record);
	if (!judged) return;
	db.transaction(() => {
		if (!pairingStillExists(db, peerDeviceId, record)) return;
		const failed = judged.receive ?? judged.send;
		recordSyncAttempt(db, peerDeviceId, {
			ok: !failed,
			opsIn: record.pass?.opsIn,
			opsOut: record.pass?.opsOut,
			error: failed?.error,
			failureCategory: failed?.category,
			transport: record.transport,
		});
		recordDirections(db, peerDeviceId, judged, record);
		// The lock is taken before the read. Another process's write in between would fail this one
		// at once, however long the busy timeout is.
	}).immediate();
}
