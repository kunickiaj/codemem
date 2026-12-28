import type { Context } from "hono";
import type { AccessLoss, MissingReview } from "./coordinator-audience-derivation.js";
import type { ChangedAccount } from "./coordinator-audience-evidence.js";
import type { FiledProject } from "./coordinator-filed-projects.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { CoordinatorEnrollment, CoordinatorStore } from "./coordinator-store-contract.js";

/** Room for the largest edit that is allowed, with IDs of ordinary length. */
const MAX_BODY_BYTES = 512 * 1024;

export type Fields = Record<string, unknown>;

export const hasOnly = (fields: Fields, names: readonly string[]) =>
	Object.keys(fields).length === names.length && names.every((name) => name in fields);
export const isText = (value: unknown): value is string => typeof value === "string";
export const isFields = (value: unknown): value is Fields =>
	value !== null && typeof value === "object" && !Array.isArray(value);

export interface AccessCall {
	readonly store: CoordinatorStore;
	readonly groupId: string;
	readonly caller: CoordinatorEnrollment;
	/** Empty for a GET. */
	readonly body: Fields;
}

/** A record of a reviewed list. Checks the form only. */
function projectFrom(value: unknown): FiledProject | null {
	if (!isFields(value) || !hasOnly(value, ["project_name", "revision"])) return null;
	const { project_name: projectName, revision } = value;
	if (!isText(projectName) || typeof revision !== "number") return null;
	return { projectName, revision };
}

export function projectsFrom(value: unknown): FiledProject[] | null {
	if (!Array.isArray(value)) return null;
	const projects = value.map(projectFrom).filter((project) => project !== null);
	return projects.length === value.length ? projects : null;
}

export const projectJson = ({ projectName, revision }: FiledProject) => ({
	project_name: projectName,
	revision,
});

/** The entries of a preview's `lost_access`. A removal from a Team answers the same fields. */
export const lostAccessJson = (losses: readonly AccessLoss[]) =>
	losses.map(({ deviceId, entryKind, entryId, reason }) => ({
		device_id: deviceId,
		entry_kind: entryKind,
		entry_id: entryId,
		problem: reason,
		permanent: true,
	}));

/** Devices with a membership that a Team of the Space still has to review. */
export const needsReviewJson = (reviews: readonly MissingReview[]) =>
	reviews.map(({ deviceId, teamId }) => ({ device_id: deviceId, team_id: teamId }));

/** Devices that an edit adds, and whose person's account has changed. */
export const accountChangedJson = (accounts: readonly ChangedAccount[]) =>
	accounts.map(({ deviceId, identityId }) => ({ device_id: deviceId, identity_id: identityId }));

const LOST_FOR_GOOD = {
	code: "access_lost_for_good",
	message:
		"A device that loses access to a Space loses it for good. The same device ID doesn't get it back, even if an exclusion is undone or the device is reviewed later.",
};

const ACCOUNT_CHANGED = {
	code: "account_changed",
	message:
		"This edit adds a device of a person whose linked account has changed. An event, such as signing in, doesn't give this device access, so an admin decides.",
};

/** What an admin has to know before committing the changes to these Spaces. */
export const accessWarnings = (
	spaces: readonly {
		readonly loses: readonly string[];
		readonly accountChanged: readonly ChangedAccount[];
	}[],
) => [
	...(spaces.some(({ loses }) => loses.length > 0) ? [LOST_FOR_GOOD] : []),
	...(spaces.some(({ accountChanged }) => accountChanged.length > 0) ? [ACCOUNT_CHANGED] : []),
];

interface AccessRoute {
	/** Unless the route needs another limit, `MAX_BODY_BYTES`. */
	readonly maxBodyBytes?: number;
	invalid(): Response;
	unavailable(): Response;
	answer(call: AccessCall): Promise<Response>;
}

/** Serves only a request with the admin secret and the signature of a device in the group. */
export async function serveAccessRoute(
	c: Context,
	deps: CoordinatorSignedRouteDeps,
	route: AccessRoute,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const admin = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!admin.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: admin.error }, 401)
		);
	if (new URL(c.req.url).search) return route.invalid();
	const raw = await deps.readRequestBytes(c, route.maxBodyBytes ?? MAX_BODY_BYTES);
	if (!raw) return c.json({ error: "body_too_large" }, 413);
	const body = c.req.method === "GET" ? {} : deps.parseJsonObject(raw);
	if (!body) return route.invalid();
	const groupId = String(c.req.param("group_id") ?? "");
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId, raw);
		if (caller instanceof Response) return caller;
		return await route.answer({ store, groupId, caller, body });
	} catch {
		// A write that failed here may still have been applied. The caller reads the state again.
		return route.unavailable();
	} finally {
		await store.close();
	}
}
