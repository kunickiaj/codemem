import { lstatSync, realpathSync } from "node:fs";
import { createCheckoutEvidence } from "./learning-checkout-evidence.js";
import { beginPackDelivery, type PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Cache = ReturnType<typeof createCheckoutEvidence>;
type Facts = ReturnType<Cache["read"]>;
type Session = { sessionID: string; directory: string };
type Registration = {
	inputs: { directory: string; paths: readonly string[] };
	discover: (signal: AbortSignal) => Promise<Facts>;
};
type Entry = {
	sessionID?: string;
	directory: string;
	cache: Cache;
	controller: AbortController;
	pending?: Promise<void>;
};

const LIMIT = 16;

function register(checkouts: readonly Registration[]) {
	const byDirectory = new Map<string, Registration>();
	for (const { inputs, discover } of checkouts) {
		const { directory, paths } = inputs;
		if (!directory || byDirectory.has(directory))
			throw new Error("Expected a unique checkout directory");
		byDirectory.set(directory, { inputs: { directory, paths: [...paths] }, discover });
	}
	return byDirectory;
}

function sessionTable() {
	const sessions = new Map<string, Entry>();

	function invalidate(id: string) {
		const entry = sessions.get(id);
		sessions.delete(id);
		entry?.controller.abort();
	}
	function clear() {
		for (const id of sessions.keys()) invalidate(id);
	}
	function lookup({ sessionID, directory }: Session) {
		const entry = sessions.get(sessionID);
		if (!entry || entry.directory === directory) return entry;
		// A move retires the previous observation even if the session moves back.
		invalidate(sessionID);
		return undefined;
	}
	function room() {
		if (sessions.size < LIMIT) return true;
		for (const [id, entry] of sessions) {
			if (entry.pending) continue;
			invalidate(id);
			return true;
		}
		return false;
	}
	return { sessions, invalidate, lookup, room, clear };
}

/** Internal host seam. Only freshly owned lifecycle events may prepare or
 * read evidence. Request hints cannot register a checkout or start discovery. */
export function createCheckoutManager(
	store: PackDeliveryStore,
	checkouts: readonly Registration[],
	now?: () => number,
) {
	return checkoutLifecycle(store, checkouts, now).manager;
}

function checkoutLifecycle(
	store: PackDeliveryStore,
	checkouts: readonly Registration[],
	now?: () => number,
) {
	const registered = register(checkouts);
	const owner = beginPackDelivery(store);
	const table = sessionTable();
	const { sessions, invalidate, lookup, clear } = table;
	const jobs = preparationPool(table, current, now);
	let stopped = false;
	let lifetime: AbortSignal | undefined;
	const unsubscribe = store.onIdentityChanged?.(stop);

	function stop() {
		if (stopped) return;
		stopped = true;
		unsubscribe?.();
		lifetime?.removeEventListener("abort", stop);
		jobs.cancel();
		clear();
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
	function read(session: Session) {
		const entry = lookup(session);
		const facts = entry && !entry.pending ? entry.cache.read(session.directory) : null;
		return current() ? facts : null;
	}
	function warm({ directory, signal }: { directory: string; signal: AbortSignal }) {
		const checkout = registered.get(directory);
		if (!checkout || lifetime || !current()) return;
		if (signal.aborted) return stop();
		lifetime = signal;
		signal.addEventListener("abort", stop, { once: true });
		return jobs.warm(checkout);
	}
	function prepare(session: Session) {
		const { sessionID, directory } = session;
		if (!sessionID.trim() || !current()) return;
		const previous = lookup(session);
		const checkout = registered.get(directory);
		if (!checkout) return;
		if (previous?.pending) return previous.pending;
		if (previous?.cache.read(directory)) return;
		if (previous) invalidate(sessionID);
		const entry = jobs.take(checkout);
		if (!entry) return;
		if (stopped) return entry.controller.abort();
		entry.sessionID = sessionID;
		sessions.set(sessionID, entry);
		return entry.pending;
	}
	return { manager: { prepare, read, invalidate, stop }, warm };
}

function preparationPool(
	{ sessions, room, invalidate }: ReturnType<typeof sessionTable>,
	current: () => boolean,
	now?: () => number,
) {
	let running = 0;
	let startup: Entry | undefined;
	function cancel() {
		startup?.controller.abort();
		startup = undefined;
	}
	function warm(checkout: Registration) {
		if (running >= LIMIT) return;
		startup = start(checkout);
		if (!current()) cancel();
		return startup?.pending;
	}
	function take(checkout: Registration) {
		const { directory } = checkout.inputs;
		// Move the original observation once. Copying its facts into a new
		// cache would restart the freshness clock at inbox time.
		const ready =
			startup?.directory === directory && (startup.pending || startup.cache.read(directory));
		if ((!ready && running >= LIMIT) || !room()) return;
		if (!ready) {
			if (!startup?.pending) startup = undefined;
			return start(checkout);
		}
		const entry = startup;
		startup = undefined;
		return entry;
	}
	function start(checkout: Registration) {
		const controller = new AbortController();
		const cache = createCheckoutEvidence(now);
		const entry: Entry = { directory: checkout.inputs.directory, controller, cache };
		// Even cancelled providers count until they settle.
		running++;
		entry.pending = cache
			.refresh(checkout.inputs, () => checkout.discover(controller.signal))
			.then((facts) => {
				running--;
				entry.pending = undefined;
				if (!current() || facts) return;
				if (startup === entry) startup = undefined;
				const id = entry.sessionID;
				if (id && sessions.get(id) === entry) invalidate(id);
			});
		return entry;
	}
	return { warm, take, cancel };
}

export function directoryIdentity(directory: string) {
	try {
		if (realpathSync(directory) !== directory) return null;
		const stat = lstatSync(directory, { bigint: true });
		return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : null;
	} catch {
		return null;
	}
}

/** Internal adapter factory. Only the host supplies the registration, complete
 * metadata watch list and discovery routine. No request can select a new path. */
export function createCheckoutProvider(
	store: PackDeliveryStore,
	{ inputs, discover }: Registration,
	observe: (session: Session, facts: Facts) => void,
	now?: () => number,
) {
	const { directory } = inputs;
	const paths = [...inputs.paths];
	const identity = directoryIdentity(directory);
	return (location: { directory: string }) => {
		if (!identity || location.directory !== directory || directoryIdentity(directory) !== identity)
			return;
		const registration = {
			inputs: { directory, paths },
			async discover(signal: AbortSignal) {
				if (signal.aborted || directoryIdentity(directory) !== identity) return null;
				const facts = await discover(signal);
				if (signal.aborted || directoryIdentity(directory) !== identity) return null;
				return facts;
			},
		};
		return { ...checkoutLifecycle(store, [registration], now), observe };
	};
}
