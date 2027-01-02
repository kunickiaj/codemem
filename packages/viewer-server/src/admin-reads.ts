import type { MiddlewareHandler } from "hono";

/*
 * The coordinator counts the requests of all admin devices together, and an open Projects page asks
 * for the same lists every few seconds. The Viewer uses an answer again for a while, so that several
 * admins can keep that page open. A change made through this Viewer drops the kept answers at once.
 * A change made elsewhere shows when they expire.
 */

export const ADMIN_READ_TTL_MS = 30_000;

export interface AdminReads {
	/** The kept answer under `key`, or else what `load` returns. A failed read isn't kept. */
	read<T>(key: readonly unknown[], load: () => Promise<T>): Promise<T>;
	forget(): void;
}

/** Keeps nothing, for routes that are used on their own. */
export const directAdminReads: AdminReads = { read: (_key, load) => load(), forget: () => {} };

export function createAdminReads(): AdminReads {
	const kept = new Map<string, { until: number; answer: Promise<unknown> }>();
	return {
		read<T>(key: readonly unknown[], load: () => Promise<T>): Promise<T> {
			const id = JSON.stringify(key);
			const last = kept.get(id);
			if (last && Date.now() < last.until) return last.answer as Promise<T>;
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
