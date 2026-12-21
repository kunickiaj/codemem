import { randomUUID } from "node:crypto";
import { verifyHostCheckout } from "./learning-checkout-host.js";
import { createGrantedRecallHost } from "./learning-recall-supervisor.js";
import { createTurnHost, type TurnHost } from "./learning-turn-host.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

type Location = Parameters<typeof verifyHostCheckout>[0] & { sessionID: string };
type Recall = NonNullable<ReturnType<typeof createGrantedRecallHost>>;
type Release = Awaited<ReturnType<Recall["start"]>>;
type Entry = {
	id: string;
	stop: () => void;
	read?: () => ReturnType<typeof scopedHost> | undefined;
};

// Mode changes keep the grant. Off/on cycles must not revive a pending capture or release.
function grants(store: PackDeliveryStore) {
	return store.db
		.prepare(`SELECT json_array(version,
		(SELECT version FROM local_adaptive_learning WHERE id=1),
		(SELECT correction_version FROM local_learning_discovery WHERE id=1))
		FROM local_training_preference WHERE id=1`)
		.pluck()
		.get();
}

function scopedHost(
	store: PackDeliveryStore,
	{ directory, root, sessionID }: Location,
	current: () => boolean,
	host: TurnHost,
	recall: Recall | undefined,
	release: () => Release,
) {
	const matches = (cwd: string) => cwd === directory || cwd === root;
	const turnHost: TurnHost = {
		...host,
		prepare(owner, input) {
			if (input.sessionId !== sessionID || !matches(input.location) || !current()) return;
			const finish = host.prepare(owner, { ...input, location: directory });
			if (finish)
				return (...args) => {
					if (current()) finish(...args);
				};
		},
		retry(owner, original, input) {
			if (input.sessionId !== sessionID || !current()) return;
			const finish = host.retry(owner, original, input);
			if (finish)
				return (result) => {
					if (current()) finish(result);
				};
		},
		delivery(...args) {
			if (current()) host.delivery(...args);
		},
		review(owner, operation) {
			if ("sessionId" in operation && operation.sessionId !== sessionID) return null;
			return current() ? host.review(owner, operation) : null;
		},
	};
	const snapshot: Recall["snapshot"] = () => {
		if (!current()) return;
		const bind = recall?.snapshot();
		if (!bind) return;
		return (owner, request) => {
			if (request.sessionID !== sessionID || !matches(request.cwd) || !current()) return;
			const finish = bind(owner, { ...request, cwd: root });
			if (finish)
				return (...args) => {
					if (current()) finish(...args);
				};
		};
	};
	return {
		turnHost,
		checkout: snapshot,
		release(owner: PackDeliveryStore, session: string, attempt: string, digest: string) {
			if (owner === store && session === sessionID && current())
				return release()?.(session, attempt, digest);
		},
	};
}

/** Private host registrations only. Reserve the slot before discovery so an old
 * session location cannot publish after a move, even if discovery finishes last. */
function sessionSlots(store: PackDeliveryStore, lifetime: AbortSignal) {
	const sessions = new Map<string, Entry>();
	const clear = () => {
		for (const entry of sessions.values()) entry.stop();
	};
	const unsubscribe = store.onIdentityChanged?.(clear);
	lifetime.addEventListener(
		"abort",
		() => {
			unsubscribe?.();
			clear();
		},
		{ once: true },
	);

	function reserve(session: string) {
		sessions.get(session)?.stop();
		if (sessions.size >= 16) return;
		const controller = new AbortController();
		const id = randomUUID();
		const deadline = performance.now() + 60_000;
		const timer = setTimeout(stop, 60_000).unref();
		function stop() {
			clearTimeout(timer);
			if (sessions.get(session)?.id === id) sessions.delete(session);
			controller.abort();
		}
		const entry: Entry = { id, stop };
		sessions.set(session, entry);
		return { entry, signal: controller.signal, deadline };
	}

	function find(id: string) {
		return Array.from(sessions.values()).find((entry) => entry.id === id);
	}
	return { reserve, find };
}

async function verifyLocation(location: Location, signal: AbortSignal) {
	try {
		return await verifyHostCheckout(location, signal);
	} catch (error) {
		if (signal.aborted && error instanceof Error && error.name === "AbortError") return;
		throw error;
	}
}

export function createCheckoutSessions(store: PackDeliveryStore, lifetime: AbortSignal) {
	const { reserve, find } = sessionSlots(store, lifetime);
	async function register(location: Location, request?: AbortSignal) {
		if (lifetime.aborted || request?.aborted || !store.hasCurrentIdentity()) return;
		const slot = reserve(location.sessionID);
		if (!slot) return;
		const { entry, signal, deadline } = slot;
		request?.addEventListener("abort", entry.stop, { once: true });
		try {
			const generation = grants(store);
			const verified = await verifyLocation(location, signal);
			if (!verified || !generation || signal.aborted) return;
			function current() {
				try {
					if (
						!signal.aborted &&
						performance.now() < deadline &&
						store.hasCurrentIdentity() &&
						grants(store) === generation &&
						verified?.current()
					)
						return true;
				} catch {
					// A closed store or unreadable checkout ends this registration.
				}
				entry.stop();
				return false;
			}
			if (!current()) return;
			const host = createTurnHost(store, location.directory, signal, location.root);
			await host.refresh();
			if (!current()) return;
			const recall = createGrantedRecallHost(store, location.root, signal, host.released);
			let release: Release;
			void recall
				?.start()
				.then((ready) => {
					if (current()) release = ready;
				})
				.catch(() => recall.retire());
			const scoped = scopedHost(store, location, current, host, recall, () => release);
			entry.read = () => (current() ? scoped : undefined);
			return entry.id;
		} finally {
			request?.removeEventListener("abort", entry.stop);
			if (!entry.read) entry.stop();
		}
	}

	return {
		register,
		revoke: (id: string) => find(id)?.stop(),
		read: (owner: PackDeliveryStore, id: string) =>
			owner === store ? find(id)?.read?.() : undefined,
	};
}
