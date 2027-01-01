/**
 * What both coordinators of the team-invitation scenario share: a page that stands for Google's
 * sign-in, and a count of the rows that give a device access.
 */
import { createServer } from "node:http";
import type { oidcFixture } from "../../packages/core/src/coordinator-oidc-test-fixtures.ts";

export const PUBLIC_HOST = "coordinator:7443";

const ENROLLED = "SELECT COUNT(*) AS n FROM enrolled_devices WHERE device_id = ?";
/** Memberships that ended keep their row. */
const MEMBERSHIPS = "SELECT COUNT(*) AS n FROM coordinator_scope_memberships WHERE device_id = ?";

/** Runs a query that counts a device's rows in the coordinator's database. */
type CountRows = (sql: string, deviceId: string) => Promise<number>;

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
