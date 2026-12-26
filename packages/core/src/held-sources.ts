import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "./db.js";
import type { MemoryStore } from "./store.js";

type SourceStore = Pick<MemoryStore, "sourceTokens" | "stillReadable">;

/** The memories behind some text that is held while something else is waited for. */
export interface HeldSources {
	/** Whether each of these memories was held and is still stored, active, readable and unchanged. */
	areReadable(memoryIds: readonly number[]): boolean;
}

/** Call it when the text was made, before the first wait. */
export function holdSources(store: SourceStore, memoryIds: readonly number[]): HeldSources {
	const tokens = store.sourceTokens(memoryIds);
	return {
		areReadable(asked) {
			const held = asked.flatMap((id) => tokens.get(id) ?? []);
			return held.length === asked.length && store.stillReadable(held).size === new Set(held).size;
		},
	};
}

/** A memory that a model was asked about, or was going to be, isn't readable or changed. */
export class SourcesUnavailableError extends Error {
	readonly code = "sources_unavailable";
	constructor() {
		super("A memory behind this request changed, or this device may not read it any more");
		this.name = "SourcesUnavailableError";
	}
}

const mayAsk = new AsyncLocalStorage<() => boolean>();

/**
 * Asks a model with text from stored memories. `isReadable` runs right before each request that
 * `ask` sends, repeats and fallbacks included, and again on the answer.
 */
export async function askWhileReadable<T>(
	isReadable: () => boolean,
	ask: () => Promise<T>,
): Promise<T> {
	if (!isReadable()) throw new SourcesUnavailableError();
	try {
		const answer = await mayAsk.run(isReadable, ask);
		if (isReadable()) return answer;
	} catch (error) {
		// `ask` can turn a request that wasn't sent into an error of its own.
		if (isReadable()) throw error;
	}
	throw new SourcesUnavailableError();
}

/** Every function that sends a request to a model calls this right before it, with no wait after. */
export function assertMayAsk(): void {
	if (!mayStillUseSources()) throw new SourcesUnavailableError();
}

/** Whether the memories of the current request are readable. A model's error can repeat their text. */
export function mayStillUseSources(): boolean {
	return mayAsk.getStore()?.() ?? true;
}

const MAX_REDIRECTS = 5;
/**
 * All that another origin gets, and only with these values. Settings can put a credential into any
 * header.
 */
const HEADERS_FOR_ANOTHER_ORIGIN = {
	accept: "text/event-stream",
	"anthropic-version": "2023-06-01",
	"content-type": "application/json",
};

function headersForAnotherOrigin(headers: RequestInit["headers"]): Headers {
	const all = new Headers(headers);
	const kept = new Headers();
	for (const [name, value] of Object.entries(HEADERS_FOR_ANOTHER_ORIGIN)) {
		if (all.get(name) === value) kept.set(name, value);
	}
	return kept;
}

/**
 * Sends such text with a POST. `fetch` would repeat it for a redirect without asking, so this
 * follows the redirects that keep the body, and asks before each step.
 */
export async function postWhileReadable(url: string | URL, init: RequestInit): Promise<Response> {
	let target = url;
	let headers = init.headers;
	for (let step = 0; ; step++) {
		assertMayAsk();
		const response = await fetch(target, { ...init, headers, method: "POST", redirect: "manual" });
		if (response.status !== 307 && response.status !== 308) return response;
		const location = response.headers.get("location");
		if (!location || step === MAX_REDIRECTS) return response;
		await response.body?.cancel();
		const next = new URL(location, target);
		if (next.origin !== new URL(target).origin) headers = headersForAnotherOrigin(headers);
		target = next;
	}
}

/** Takes back what a record says, for text that wasn't given out after all. */
export type UndoRecord = () => void;

/**
 * Records that text from stored memories is given out, unless they aren't readable any more. Give
 * the text out right after. Without `record` it only checks, and never waits for another writer.
 */
export function recordWhileReadable(
	db: Database,
	isReadable: () => boolean,
	record: (() => UndoRecord | undefined) | null,
): void {
	let undo: UndoRecord | undefined;
	if (record) {
		const checkAndRecord = () => {
			if (!isReadable()) throw new SourcesUnavailableError();
			return record();
		};
		try {
			undo = db.transaction(checkAndRecord).immediate();
		} catch (error) {
			if (error instanceof SourcesUnavailableError) throw error;
			// Only the record is lost, for example because another process keeps the store locked.
		}
	}
	// The commit can take a while after it lets other writers in, and access can end meanwhile.
	if (isReadable()) return;
	undo?.();
	throw new SourcesUnavailableError();
}
