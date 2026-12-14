import type { Context } from "hono";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import type { TeamRosterOperations } from "./coordinator-team-roster.js";
import { isStrictRecipientPolicyId } from "./recipient-policy-identifiers.js";

type Target = Parameters<TeamRosterOperations["read"]>[0];
type ReadRoster = (
	store: CoordinatorStore,
	target: Target,
) => ReturnType<TeamRosterOperations["read"]>;

const UNAVAILABLE = { error: "team_roster_unavailable" };

/** Exercises the signed read in disposable tests. No coordinator registers this handler. */
export async function readTeamRoster(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	read: ReadRoster,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);

	if (new URL(c.req.url).search) return c.json({ error: "invalid_team_roster_request" }, 400);
	try {
		const raw = await deps.readRequestBytes(c, 4096);
		if (!raw) return c.json({ error: "body_too_large" }, 413);
		const request = deps.parseJsonObject(raw);
		if (
			!request ||
			Object.keys(request).length !== 2 ||
			!isStrictRecipientPolicyId(request.teamId) ||
			!isStrictRecipientPolicyId(request.groupId)
		)
			return c.json({ error: "invalid_team_roster_request" }, 400);
		const { teamId, groupId } = request;
		const store = deps.storeFactory();
		return await readAfterAdmission(c, deps, store, { teamId, groupId }, raw, read).finally(() =>
			store.close(),
		);
	} catch {
		return c.json(UNAVAILABLE, 503);
	}
}

async function readAfterAdmission(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	store: CoordinatorStore,
	target: Target,
	raw: Uint8Array,
	read: ReadRoster,
): Promise<Response> {
	const caller = await signedCaller(c, deps, store, target.groupId, raw);
	if (caller instanceof Response) return caller;
	const nonce = c.req.header("X-Opencode-Nonce");
	if (!nonce) return c.json(UNAVAILABLE, 503);
	const roster = await read(store, target);
	if (roster === null) return c.json({ error: "team_roster_missing" }, 404);
	return c.json({ roster, request_nonce: nonce });
}
