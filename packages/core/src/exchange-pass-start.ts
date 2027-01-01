import { applySpacePage } from "./exchange-apply.js";
import { ask, PassEndedError } from "./exchange-pass-link.js";
import { admits, type Read, requestPage, stopReading } from "./exchange-pass-read.js";
import type { StreamOutcome } from "./exchange-pass-space.js";
import { writesContent } from "./exchange-serve-write.js";
import {
	applyRowsPageWithCurrentRecords,
	type RowsPageToApply,
	readRowsPage,
} from "./exchange-start-apply.js";
import {
	attemptNow,
	forgetForStartOver,
	forgetUnansweredStart,
	type StartedAnswer,
	type StartOverStep,
	saveRemovalsRead,
	saveRowsPage,
	saveStart,
} from "./exchange-start-reading.js";

/*
 * One step of a start over, as a pass takes it: ask the peer to start, read the removals that are
 * still in its log, then its rows in pages. Returns how the Space ended, or null to go on.
 */

type RowsStep = Extract<StartOverStep, { step: "rows" }>;

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/** One request about this Space that is no page of the log. */
const request = ({ run, space, reading }: Read, body: Record<string, unknown>) =>
	ask(run.link, "read", {
		space: space.space,
		attempt: reading.attempt,
		pairing_instance_id: run.link.pairingInstanceId,
		...body,
	});

/** Forgets what was read, so that the next step is a start, and goes on from the new attempt. */
export function startOver(read: Read, step?: RowsStep): void {
	const { db } = read.run;
	forgetForStartOver(db, read.reading, step);
	// The answers about devices stay those that the reading was opened with.
	read.reading = { ...read.reading, ...attemptNow(db, read.reading) };
}

function startedAnswer(reply: Record<string, unknown>): StartedAnswer {
	const { mark, removals_from, page, others_page } = reply;
	if (!isText(mark) || !isText(removals_from) || !isText(page) || !isText(others_page))
		throw new PassEndedError("protocol");
	return { mark, removals_from, page, others_page };
}

/**
 * Runs one part of asking for a start. A start that it throws out of doesn't count, so no later
 * start waits for it: nothing was saved, and the next pass asks again.
 */
async function uncountedOnFailure<Result>(
	read: Read,
	{ again }: { again: boolean },
	part: () => Result | Promise<Result>,
): Promise<Result> {
	try {
		return await part();
	} catch (error) {
		// A start for a change that was left out is counted apart, and stays at once a day.
		if (!again) forgetUnansweredStart(read.run.db, read.reading);
		throw error;
	}
}

async function askForStart(
	read: Read,
	{ others = false, again = false }: { others?: boolean; again?: boolean },
): Promise<StreamOutcome | null> {
	const uncounted = { again };
	const reply = await uncountedOnFailure(read, uncounted, () =>
		request(read, { start_over: true }),
	);
	// The log is still read while only the rows of other devices wait, or a change that was left out.
	if (reply.answer === "start_later") return others || again ? null : "start_over";
	if (reply.answer === "no") return "refused";
	if (reply.answer !== "start") throw new PassEndedError("protocol");
	// An answer that isn't valid stays counted, so that a peer that sends one isn't asked every pass.
	const started = startedAnswer(reply);
	read.reading = await uncountedOnFailure(read, uncounted, () =>
		saveStart(read.run.db, read.reading, started, {
			others,
			...(again && { readAgainFrom: read.run.inbound.inboundScopeValidation }),
		}),
	);
	return null;
}

async function readRemovals(read: Read, lookAhead: string): Promise<StreamOutcome | null> {
	const { run, space } = read;
	const { db, localDeviceId, scanner } = run;
	const place = { attempt: read.reading.attempt, position: null, look_ahead: lookAhead };
	const answer = await requestPage(read, { ahead: true, place });
	if (answer.outcome === "start_over") {
		startOver(read);
		return null;
	}
	if (!answer.page) return answer.outcome;
	const { page } = answer;
	const applied = await applySpacePage(db, {
		reading: read.reading,
		page,
		localDeviceId,
		options: run.inbound,
		scanner,
		pace: run.pace,
		// Reading stays in front of a removal that waits, so that it is tried before the rows.
		startingOver: true,
		// By what arrived: the peer decides what it puts into an answer.
		admit: () => admits(run, space.space, writesContent(page.ops)),
		vectorWork: run,
	});
	read.reading = applied.reading;
	run.counts.opsIn += applied.applied;
	if (applied.stopped) return stopReading(read, applied.stopped);
	read.reading = saveRemovalsRead(db, applied.reading, { more: page.more, stopped: null });
	// A removal that can still be applied keeps the rows back, so that none brings its copy back.
	return !page.more && read.reading === applied.reading ? "waiting" : null;
}

/** Stores the rows that the peer sent, under the checks of a page that was read. */
async function storeRows(read: Read, step: RowsStep, reply: Record<string, unknown>) {
	const { run, space } = read;
	const { db, localDeviceId, keysDir, scanner, link, inbound } = run;
	const answer = readRowsPage(reply);
	if (!answer) throw new PassEndedError("protocol");
	const sender = {
		deviceId: link.peer.deviceId,
		fingerprint: inbound.admittedFingerprint ?? "",
		pairingInstanceId: link.pairingInstanceId,
	};
	const input: RowsPageToApply = {
		reading: read.reading,
		localDeviceId,
		step,
		answer,
		options: { authorCheck: { localDeviceId, sender } },
		scanner,
		direct: run.direct,
		admit: () => admits(run, space.space, true),
	};
	const mayRead = () => run.recordReads-- > 0;
	return applyRowsPageWithCurrentRecords(db, input, { keysDir, mayRead });
}

async function readRows(read: Read, step: RowsStep): Promise<StreamOutcome | null> {
	const { run, space } = read;
	// Rows carry content, which waits in a Space that only takes removals.
	if (space.answer !== "ready" || !admits(run, space.space, true)) return "waiting";
	const { mark, page, others } = step;
	const reply = await request(read, { snapshot: { mark, page, others } });
	if (reply.answer === "no") return "refused";
	if (reply.answer === "bad_position") return "bad_position";
	if (reply.answer === "start_over") {
		startOver(read, step);
		return null;
	}
	if (reply.answer === "wait") {
		// The peer sealed the mark and the page again, so the next request needs these.
		if (isText(reply.mark) && isText(reply.page)) {
			const next = { step, next: reply.page, mark: reply.mark };
			read.reading = saveRowsPage(run.db, read.reading, next, () => true);
		}
		return "waiting";
	}
	if (reply.answer !== "snapshot_page") throw new PassEndedError("protocol");
	const applied = await storeRows(read, step, reply);
	read.reading = applied.reading;
	run.counts.opsIn += applied.applied;
	return applied.stopped ? "failed" : null;
}

export async function takeStartStep(
	read: Read,
	step: StartOverStep,
): Promise<StreamOutcome | null> {
	if (step.step === "later") return "start_over";
	if (step.step === "start") return askForStart(read, step);
	if (step.step === "removals") return readRemovals(read, step.lookAhead);
	return readRows(read, step);
}
