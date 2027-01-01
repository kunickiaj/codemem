import { goBackIfDue, type PageStop } from "./exchange-apply.js";
import { ask, ExchangeRequestError, PassEndedError, type PassLink } from "./exchange-pass-link.js";
import type { AuthorizedSpace, PassRun, StreamOutcome } from "./exchange-pass-space.js";
import type { ExchangeReading } from "./exchange-positions.js";
import { type PlaceForWriter, readWrittenPage } from "./exchange-serve-write.js";

/*
 * What both ways of reading a Space need: the log from a saved position, and the start over.
 */

/** Where to go on. Reading ahead has its own place, once it has one. */
export function fromFields(place: PlaceForWriter, ahead: boolean): Record<string, string> {
	if (ahead && place.look_ahead) return { look_ahead: place.look_ahead };
	if (place.position) return { position: place.position };
	return place.older_cursor ? { older_cursor: place.older_cursor } : {};
}

/** An answer to a page request that carries no page. */
function withoutPage(answer: unknown): StreamOutcome {
	if (answer === "no") return "refused";
	if (answer === "bad_position" || answer === "start_over") return answer;
	throw new PassEndedError("protocol");
}

const STOPPED: Record<PageStop, StreamOutcome> = {
	refused: "refused",
	list_full: "waiting",
	device_failed: "failed",
};

/** The stream of the peer's changes of one Space, and what one request of it needs. */
export interface Read {
	run: PassRun;
	space: AuthorizedSpace;
	reading: ExchangeReading;
}

/** Whether this device may still store what the peer sends in this Space. */
export function admits(run: PassRun, space: string, hasContent: boolean): boolean {
	const access = run.access(space);
	return access === "ready" || (access === "removals_only" && !hasContent);
}

export interface Page {
	ahead: boolean;
	/** Where reading stood when the page was asked for. */
	place: PlaceForWriter;
}

/** The peer's answer, or null when the next change is larger than any connection carries. */
async function askForPage(link: PassLink, request: Record<string, unknown>) {
	try {
		return await ask(link, "read", request);
	} catch (error) {
		if (error instanceof ExchangeRequestError && error.status === 409) return null;
		throw error;
	}
}

export async function requestPage(read: Read, { ahead, place }: Page) {
	const { run, space, reading } = read;
	const reply = await askForPage(run.link, {
		space: space.space,
		attempt: reading.attempt,
		pairing_instance_id: run.link.pairingInstanceId,
		removals_only: ahead,
		...fromFields(place, ahead),
	});
	if (!reply) return { outcome: "too_large" as const };
	if (reply.answer !== "page") return { outcome: withoutPage(reply.answer) };
	const page = readWrittenPage(reply);
	if (!page || reply.space !== space.space || reply.attempt !== reading.attempt)
		throw new PassEndedError("protocol");
	const startAgain = reply.start_again === true;
	return { page, heldBack: reply.held_back === true, startAgain };
}

/** How the Space ends when the page wasn't applied to its end. */
export function stopReading({ run, space, reading }: Read, stop: PageStop): StreamOutcome {
	if (stop === "list_full") goBackIfDue(run.db, reading);
	if (stop === "refused") run.refusedHere.add(space.space);
	return STOPPED[stop];
}
