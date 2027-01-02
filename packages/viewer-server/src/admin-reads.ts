import { coordinatorAdminRefusedHere } from "@codemem/core";
import type { MiddlewareHandler } from "hono";

/*
 * The coordinator counts the requests of all admin devices together, and an open Projects page asks
 * for the same lists every few seconds. A request may say that a recent answer will do, and then
 * gets one from the last 30 seconds. Every other request reads again. A change made through this
 * Viewer drops the kept answers at once, and a change made elsewhere shows when they expire.
 */

export const ADMIN_READ_TTL_MS = 30_000;

export interface AdminReads {
	/**
	 * What `load` returns, which is kept under `key`. With `recent`, an answer kept in the last 30
	 * seconds is returned instead. A failed read isn't kept.
	 */
	read<T>(key: readonly unknown[], load: () => Promise<T>, want: { recent: boolean }): Promise<T>;
	forget(): void;
}

/** Keeps nothing, for routes that are used on their own. */
export const directAdminReads: AdminReads = { read: (_key, load) => load(), forget: () => {} };

export function createAdminReads(): AdminReads {
	const kept = new Map<string, { until: number; answer: Promise<unknown> }>();
	return {
		read<T>(key: readonly unknown[], load: () => Promise<T>, { recent }: { recent: boolean }) {
			// A request that may not use the admin secret gets no answer that was read with it.
			if (coordinatorAdminRefusedHere()) return load();
			const id = JSON.stringify(key);
			const last = kept.get(id);
			if (recent && last && Date.now() < last.until) return last.answer as Promise<T>;
			const answer = load();
			const entry = { until: Date.now() + ADMIN_READ_TTL_MS, answer };
			kept.set(id, entry);
			answer.catch(() => {
				if (kept.get(id) === entry) kept.delete(id);
			});
			return answer;
		},
		forget: () => kept.clear(),
	};
}

/**
 * A request that may change something drops the kept answers before it runs and again after it, so
 * that an answer read while it ran isn't used later.
 */
export const forgetAdminReadsOnChange =
	(reads: AdminReads): MiddlewareHandler =>
	async (c, next) => {
		if (c.req.method === "GET" || c.req.method === "HEAD") return next();
		reads.forget();
		try {
			await next();
		} finally {
			reads.forget();
		}
	};
