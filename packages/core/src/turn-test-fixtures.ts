import { ServerResponse } from "node:http";
import { vi } from "vitest";
import type { MemoryStore } from "./store.js";

/**
 * Counts other work of this process that ran since the last check of a pack's memories. Each check
 * asks for the store's file. Zero means that the text was given out in the turn of that check.
 */
export function workSinceLastCheck(store: Pick<MemoryStore, "databaseFile">) {
	const state = { checks: 0, otherWork: 0 };
	const file = store.databaseFile;
	vi.spyOn(store, "databaseFile").mockImplementation(function (this: MemoryStore) {
		state.checks += 1;
		const check = state.checks;
		state.otherWork = 0;
		const note = () => {
			if (check === state.checks) state.otherWork += 1;
		};
		setImmediate(note);
		setTimeout(note, 0);
		return file.call(this);
	});
	return state;
}

/** Tells each text that a server of this process writes into a response, right before it's written. */
export function onResponseText(listener: (text: string) => void): void {
	for (const method of ["write", "end"] as const) {
		const send = ServerResponse.prototype[method];
		vi.spyOn(ServerResponse.prototype, method).mockImplementation(function (
			this: ServerResponse,
			...parts: unknown[]
		) {
			const [chunk] = parts;
			if (typeof chunk === "string") listener(chunk);
			else if (chunk instanceof Uint8Array) listener(Buffer.from(chunk).toString());
			return Reflect.apply(send, this, parts);
		} as never);
	}
}
