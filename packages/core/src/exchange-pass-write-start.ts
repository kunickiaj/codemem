import { ask, encodeRequest, PageWithdrawnError, PassEndedError } from "./exchange-pass-link.js";
import { admits } from "./exchange-pass-read.js";
import type { StreamOutcome, Write } from "./exchange-pass-space.js";
import { REQUEST_BODY_LIMIT } from "./exchange-serve.js";
import { nextSnapshotPage, startSpaceOver } from "./exchange-start-over.js";
import type { WritersStart } from "./exchange-start-reading.js";
import { recordUnsentMemory } from "./exchange-unsent.js";
import { CHANNEL_MAX_ENTRY_BYTES, statementsThatFit, syncEntryBytes } from "./sync-entry-size.js";
import { watchSending } from "./sync-replication.js";
import type { SyncMemorySnapshotItem } from "./types.js";

/*
 * The start over of a peer's reading that this device takes while it writes to it, so that it works
 * when only this device calls: it offers the start, writes the removals that are still in its log
 * as pages that read ahead, and then its rows. The peer keeps where the start stands, and its
 * answers say what comes next.
 */

type RowsStep = Extract<WritersStart["starting"], object>;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** What the peer's place says about a start over. */
export function readWritersStart(fields: Record<string, unknown>): WritersStart {
	const { starting, start_later: later } = fields;
	const start: WritersStart = later === true ? { start_later: true } : {};
	if (starting === undefined) return start;
	if (starting === "removals" || starting === "others") return { ...start, starting };
	const { mark, page, others } = (starting ?? {}) as Record<string, unknown>;
	if (!isText(mark) || !isText(page) || typeof others !== "boolean")
		throw new PassEndedError("protocol");
	return { ...start, starting: { mark, page, others } };
}

/** This device as the writer and the peer as the reader of the Space. */
const between = ({ run, space }: Write) => ({
	scopeId: space.space,
	writer: { deviceId: run.localDeviceId, pairingInstanceId: run.link.pairingInstanceId },
	reader: { deviceId: run.link.peer.deviceId, pairingInstanceId: run.peerPairingInstanceId },
	keysDir: run.keysDir,
});

const encode = ({ run, space, place }: Write, part: Record<string, unknown>) =>
	encodeRequest({
		space: space.space,
		attempt: place.attempt,
		pairing_instance_id: run.link.pairingInstanceId,
		log_id: run.logId,
		...part,
	});

/**
 * How the Space goes on when no new start can be taken now. The rows of other devices can wait, so
 * the log still goes out.
 */
function declined(write: Write, others: boolean): StreamOutcome | null {
	if (!others) return "start_over";
	write.place = { ...write.place, starting: undefined };
	return null;
}

function afterStep(
	write: Write,
	reply: Record<string, unknown>,
	others: boolean,
): StreamOutcome | null {
	const { answer } = reply;
	if (answer === "no") return "refused";
	if (answer === "wait" || answer === "removals_only") return "waiting";
	if (answer === "start_later") return declined(write, others);
	if (answer !== "started" && answer !== "stored" && answer !== "stale")
		throw new PassEndedError("protocol");
	write.place = write.readPlace(reply);
	// The removals of a new start say again whether reading ahead is needed.
	write.ahead = false;
	return null;
}

/**
 * Offers the peer a new start. Once in a pass for each Space, because each offer counts towards
 * this device's limit for the peer.
 */
export async function offerStart(
	write: Write,
	{ others = false }: { others?: boolean } = {},
): Promise<StreamOutcome | null> {
	const { run, place } = write;
	if (write.offered || place.start_later) return declined(write, others);
	const started = startSpaceOver(run.db, between(write), { now: new Date() });
	if (started.answer === "later") return declined(write, others);
	write.offered = true;
	const { mark, removals_from, page, others_page } = started;
	const start = { mark, removals_from, page, others_page, others };
	const reply = await ask(run.link, "write", encode(write, { start }));
	return afterStep(write, reply, others);
}

/**
 * The request for a page of rows, or null when it can't be sent. A page holds at least one memory,
 * so one that no request can carry stands alone: its page goes without it, so that the rows after
 * it still arrive, and `left` names it.
 */
function rowsRequest(
	write: Write,
	snapshot: { items: SyncMemorySnapshotItem[] } & Record<string, unknown>,
) {
	const body = encode(write, { snapshot });
	if (body.byteLength <= REQUEST_BODY_LIMIT) return { body };
	const [item, second] = snapshot.items;
	if (!item || second) return null;
	const left = {
		memoryKey: item.entity_id,
		scopeId: write.space.space,
		rev: item.clock_rev,
		fitsAnswer: syncEntryBytes(item) <= CHANNEL_MAX_ENTRY_BYTES,
	};
	return { body: encode(write, { snapshot: { ...snapshot, items: [] } }), left };
}

/** Writes the next page of rows that the peer asks for. */
export async function writeRows(write: Write, step: RowsStep): Promise<StreamOutcome | null> {
	const { run, space } = write;
	const { mark, page, others } = step;
	if (others && !run.direct) throw new PassEndedError("protocol");
	const admitted = () => space.answer === "ready" && admits(run, space.space, true);
	if (!admitted()) return "waiting";
	// Made before the rows are read, so that it sees what changes from then on.
	const changed = watchSending(run.db, run.link.peer.deviceId);
	const asked = { ...between(write), mark, page, others, anySize: true };
	const answer = nextSnapshotPage(run.db, asked);
	// A changed filter ends the peer's position too, and a whole new start brings these rows with it.
	if (answer.answer === "start_over")
		return offerStart(write, { others: others && answer.reason === "restored" });
	if (answer.answer === "bad_position") return "bad_position";
	if (answer.answer === "wait") return "waiting";
	const { next, mark: renewed } = answer;
	const items = statementsThatFit(answer.items);
	const snapshot = { mark, page, others, items, next, renewed_mark: renewed };
	const request = rowsRequest(write, snapshot);
	if (!request) return "too_large";
	const { body, left } = request;
	if (left) {
		write.tooLarge = true;
		// Kept before the page goes, because the reply can get lost after the peer stored it. Storing
		// it counts as a change, which would hold this page back, so the page is then built again.
		if (recordUnsentMemory(run.db, run.link.peer.deviceId, left)) return null;
	}
	try {
		const reply = await ask(run.link, "write", body, () => !changed() && admitted());
		return afterStep(write, reply, others);
	} catch (error) {
		// The next pass builds the page by what is true then.
		if (error instanceof PageWithdrawnError) return "more";
		throw error;
	}
}
