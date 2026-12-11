/**
 * CORS and cross-origin protection middleware.
 *
 * GETs are allowed from any origin by default, and a page on another origin cannot
 * read their answers, because no CORS header is sent for it. Callers can mark
 * side-effecting GET path prefixes as unsafe. Mutations (POST/DELETE/PATCH/PUT) from a
 * browser must come from the viewer's own page: a loopback Origin with the host and
 * port the request itself names. A page that another program serves on a different
 * localhost port is a different origin and is refused.
 */

import type { Context, Next } from "hono";
import { createMiddleware } from "hono/factory";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Check whether an Origin header value is a valid loopback URL.
 * Mirrors Python's _is_allowed_loopback_origin_url().
 */
function isLoopbackOrigin(origin: string): boolean {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.username || url.password) return false;
	const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
	return LOOPBACK_HOSTS.has(hostname);
}

/**
 * True when `value`, an Origin or Referer header, names the viewer's own page: a
 * loopback URL whose host and port are the ones this request was sent to. The
 * authority guard has already checked that host against the listener.
 */
function isOwnOrigin(c: Context, value: string): boolean {
	if (!isLoopbackOrigin(value)) return false;
	try {
		const url = new URL(value);
		const requestHost = c.req.header("Host") ?? new URL(c.req.url).host;
		// Parsed with the same scheme, so both sides drop a default port alike.
		return new URL(`${url.protocol}//${requestHost}`).host === url.host;
	} catch {
		return false;
	}
}

/** HTTP methods that mutate state and require origin validation. */
const UNSAFE_METHODS = new Set(["POST", "DELETE", "PATCH", "PUT"]);

/**
 * Check whether a missing-Origin request looks like a cross-site browser
 * request:
 *
 *   - Sec-Fetch-Site present and NOT same-origin/none → unsafe. Two localhost
 *     ports are the same site, so same-site does not pass.
 *   - Referer present and NOT the viewer's own page → unsafe
 *   - Otherwise → safe (CLI / programmatic caller, no browser context)
 */
function isUnsafeMissingOrigin(c: Context): boolean {
	const secFetchSite = (c.req.header("Sec-Fetch-Site") ?? "").trim().toLowerCase();
	if (secFetchSite && !["same-origin", "none"].includes(secFetchSite)) {
		return true;
	}
	const referer = c.req.header("Referer");
	if (!referer) return false;
	return !isOwnOrigin(c, referer);
}

/**
 * Cross-origin protection middleware.
 *
 * - GET/HEAD/OPTIONS: allowed from any origin unless the caller marks a
 *   side-effecting GET path prefix as unsafe.
 * - POST/DELETE/PATCH/PUT:
 *   - Origin present + the viewer's own page → allowed
 *   - Origin present + any other origin, loopback or not → rejected 403
 *   - No Origin + no suspicious browser signals → allowed (CLI callers)
 *   - No Origin + suspicious Sec-Fetch-Site/Referer → rejected 403
 *
 * Access-Control-Allow-Origin is echoed only for the viewer's own origin, so no
 * other page can read an answer.
 */
export function originGuard(options?: { unsafeGetPathPrefixes?: readonly string[] }) {
	return createMiddleware(async (c: Context, next: Next) => {
		const origin = c.req.header("Origin");
		const method = c.req.method;
		const unsafeGet =
			(method === "GET" || method === "HEAD") &&
			options?.unsafeGetPathPrefixes?.some((prefix) => c.req.path.startsWith(prefix));

		if (UNSAFE_METHODS.has(method) || unsafeGet) {
			if (origin) {
				// Origin present — must be the viewer's own page
				if (!isOwnOrigin(c, origin)) {
					return c.json({ error: "forbidden" }, 403);
				}
				// The viewer's own origin — echo it for CORS
				c.header("Access-Control-Allow-Origin", origin);
				c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
				c.header("Access-Control-Allow-Headers", "Content-Type");
			} else {
				// No Origin — reject only if browser signals indicate cross-site
				// (matches Python's reject_if_unsafe policy for API endpoints)
				if (isUnsafeMissingOrigin(c)) {
					return c.json({ error: "forbidden" }, 403);
				}
				// CLI / programmatic caller — no CORS headers needed
			}
		} else if (origin && isOwnOrigin(c, origin)) {
			// Safe method with valid origin — echo for preflight
			c.header("Access-Control-Allow-Origin", origin);
			c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
			c.header("Access-Control-Allow-Headers", "Content-Type");
		}
		// No origin, or another origin, on a safe method: no ACAO header set.
		// The browser then keeps that page from reading the answer.

		await next();
	});
}

/**
 * Handle OPTIONS preflight requests.
 * Returns 204, with CORS headers only for the viewer's own origin.
 */
export function preflightHandler() {
	return createMiddleware(async (c: Context, next: Next) => {
		if (c.req.method !== "OPTIONS") {
			await next();
			return;
		}
		const origin = c.req.header("Origin");
		if (origin && isOwnOrigin(c, origin)) {
			c.header("Access-Control-Allow-Origin", origin);
			c.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
			c.header("Access-Control-Allow-Headers", "Content-Type");
			c.header("Access-Control-Max-Age", "86400");
			return c.body(null, 204);
		}
		return c.body(null, 204);
	});
}
