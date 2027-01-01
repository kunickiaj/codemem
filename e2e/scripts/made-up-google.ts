/**
 * What both coordinators of the team-invitation scenarios share: a page that stands for Google's
 * sign-in, a count of the rows that give a device access, and answers that are lost or late.
 */
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { oidcFixture } from "../../packages/core/src/coordinator-oidc-test-fixtures.ts";

export const PUBLIC_HOST = "coordinator:7443";

/**
 * How many requests these coordinators take in a minute from a device, or from all admins together:
 * 4 times what the product takes. The devices here sync every 5 seconds instead of every 2 minutes,
 * and the scenario clicks without a pause. A flood of requests still fails.
 */
export const REQUEST_LIMITS = { read: 4 * 120, mutation: 4 * 30 };

const ENROLLED = "SELECT COUNT(*) AS n FROM enrolled_devices WHERE device_id = ?";
/** Memberships that ended keep their row. */
const MEMBERSHIPS = "SELECT COUNT(*) AS n FROM coordinator_scope_memberships WHERE device_id = ?";

/** Runs a query that counts a device's rows in the coordinator's database. */
type CountRows = (sql: string, deviceId: string) => Promise<number>;

/** What happens to the next POST whose path ends like this. Each happens once. */
const losing = new Set<string>();
const delaying = new Map<string, number>();

/**
 * Carries out a request. When its answer is to be lost, the coordinator has saved everything and then
 * closes the connection without a word. A refused request doesn't count, because it saved nothing.
 */
export async function answerOrLose(
	request: Request,
	connection: { outgoing: { destroy(): unknown } },
	carryOut: () => Response | Promise<Response>,
): Promise<Response> {
	const { pathname } = new URL(request.url);
	const isPost = request.method === "POST";
	const late = isPost ? [...delaying.keys()].find((end) => pathname.endsWith(end)) : undefined;
	if (late) {
		const ms = delaying.get(late);
		delaying.delete(late);
		await sleep(ms);
	}
	const answer = await carryOut();
	const lost = isPost && answer.ok ? [...losing].find((end) => pathname.endsWith(end)) : undefined;
	if (lost) {
		losing.delete(lost);
		connection.outgoing.destroy();
	}
	return answer;
}

/**
 * The fake browser asks `/` for the sign-in and tells it which account to use. The coordinator gets
 * its tokens from the same `oidc`, which signs them for real. The scenario asks `/access` for rows.
 */
export function serveTestPort(
	oidc: Pick<ReturnType<typeof oidcFixture>, "authorize" | "claims">,
	countRows: CountRows,
): void {
	createServer(async (request, response) => {
		const { pathname, searchParams } = new URL(request.url ?? "", "http://google");
		const [device = "", page = "", sub = "", email = ""] = ["device", "page", "sub", "email"].map(
			(name) => searchParams.get(name) ?? "",
		);
		if (pathname === "/access") {
			const enrolled = await countRows(ENROLLED, device);
			const memberships = await countRows(MEMBERSHIPS, device);
			const active = await countRows(`${MEMBERSHIPS} AND status = 'active'`, device);
			response.end(JSON.stringify({ enrolled, memberships, active }));
			return;
		}
		if (pathname === "/next") {
			const path = searchParams.get("path");
			const delay = Number(searchParams.get("delay"));
			if (path && delay > 0) delaying.set(path, delay);
			else if (path) losing.add(path);
			response.end(JSON.stringify({ open: [...losing, ...delaying.keys()] }));
			return;
		}
		// One sign-in at a time: the next token is for the account chosen last.
		Object.assign(oidc.claims, { sub, email, email_verified: true });
		response.end(oidc.authorize(page).href);
	}).listen(7349, "0.0.0.0");
}

/** The TLS proxy ends HTTPS, so the request no longer says that it came over it. */
export function publicUrl(request: Request): URL {
	const url = new URL(request.url);
	if (url.host === PUBLIC_HOST) url.protocol = "https:";
	return url;
}
