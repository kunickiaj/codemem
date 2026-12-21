import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { beginPackDelivery, type PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Facts = Readonly<{ repositoryIdentity: string; version: string }>;
type Inputs = { directory: string; paths: readonly string[] };

export function checkoutStamp(path: string) {
	const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!file) return null;
	// Creating unrelated files must not invalidate an unchanged directory.
	return [file.dev, file.ino, file.mode, file.isDirectory() ? null : file.ctimeNs];
}

/** One host-owned checkout. Only preparation can run discovery. The host
 * supplies every dependency, including absent files that could shadow a member. */
export function createCheckoutEvidence(now: () => number = () => performance.now()) {
	let current: Awaited<ReturnType<typeof prepare>> | null = null;
	let generation = 0;

	async function prepare(inputs: Inputs, discover: () => Facts | null | Promise<Facts | null>) {
		const { directory } = inputs;
		const paths = [...new Set([directory, ...inputs.paths])];
		if (paths.length > 64) return null;
		const started = now();
		const before = paths.map(checkoutStamp);
		const facts = await discover();
		if (!facts?.repositoryIdentity || !facts.version) return null;
		return { directory, paths, before, started, facts: Object.freeze({ ...facts }) };
	}

	function read(directory: string) {
		const entry = current;
		if (!entry || entry.directory !== directory) return null;
		try {
			const same = isDeepStrictEqual(entry.before, entry.paths.map(checkoutStamp));
			const elapsed = now() - entry.started;
			if (same && elapsed >= 0 && elapsed < 60_000) return entry.facts;
		} catch {
			// A failed check permanently retires this observation.
		}
		current = null;
		return null;
	}

	async function refresh(inputs: Inputs, discover: () => Facts | null | Promise<Facts | null>) {
		const attempt = ++generation;
		current = null;
		try {
			const next = await prepare(inputs, discover);
			if (generation !== attempt) return null;
			current = next;
			return read(inputs.directory);
		} catch {
			return null;
		}
	}
	return { refresh, read };
}

type Session = { sessionID: string; directory: string };

/** One registered host location. Session creation triggers preparation.
 * Only a freshly owned host callback may consume the result. */
export function createSessionCheckout(
	store: PackDeliveryStore,
	inputs: Inputs,
	discover: (signal: AbortSignal) => Promise<Facts | null>,
) {
	const owner = beginPackDelivery(store);
	const cache = createCheckoutEvidence();
	let active: { sessionID: string; controller: AbortController } | undefined;
	let stopped = false;

	function stop() {
		stopped = true;
		active?.controller.abort();
		active = undefined;
	}
	function current() {
		if (stopped) return false;
		try {
			owner.assertCurrent();
			return true;
		} catch {
			stop();
			return false;
		}
	}
	function created(session: Session): Promise<Facts | null> {
		if (!current() || !session.sessionID.trim() || session.directory !== inputs.directory)
			return Promise.resolve(null);
		active?.controller.abort();
		const controller = new AbortController();
		active = { sessionID: session.sessionID, controller };
		return cache
			.refresh(inputs, () => discover(controller.signal))
			.then((result) => {
				if (controller.signal.aborted || !current()) return null;
				return result;
			});
	}
	function read(session: Session) {
		if (!active || active.sessionID !== session.sessionID) return null;
		const result = cache.read(session.directory);
		return current() ? result : null;
	}
	return { created, read, stop };
}
