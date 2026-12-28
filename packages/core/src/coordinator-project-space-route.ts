/**
 * ADR 0009 routes. The admin records which Space each Project is in. A device reads the records
 * for the Spaces it belongs to, and the changes that moved a Project into or out of them.
 */
import type { Context, Hono } from "hono";
import type { ReviewedSpaceMember } from "./coordinator-project-space-audience.js";
import {
	type CoordinatorProjectSpaceChange,
	CoordinatorProjectSpaceError,
	type CoordinatorSetProjectSpaceInput,
	type ProjectSpaceErrorCode,
	type ReviewedSpaceRevision,
} from "./coordinator-project-space-store.js";
import { isCurrentScopeMember } from "./coordinator-scope-authorization.js";
import { type CoordinatorSignedRouteDeps, signedCaller } from "./coordinator-signed-route.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";

export const PROJECT_SPACES_PATH = "/v1/project-spaces";
const ADMIN_PATH = "/v1/admin/groups/:group_id/project-spaces";
/**
 * Writes a change only while the members the admin reviewed are unchanged. It has its own path so a
 * coordinator from before the check answers 404 instead of writing without it.
 */
const REVIEWED_PATH = `${ADMIN_PATH}/reviewed`;
/** Also checks each affected Space's access revision. Its own path, for the same reason. */
const REVIEWED_ACCESS_PATH = `${ADMIN_PATH}/reviewed-access`;
const MAX_BODY_BYTES = 16 * 1024;
/** Room for the reviewed members, at a few hundred bytes each. */
const MAX_REVIEWED_BODY_BYTES = 512 * 1024;
const CHANGE_PAGE = 500;

const ERROR_STATUS: Record<ProjectSpaceErrorCode, 400 | 404 | 409> = {
	invalid_project_space_input: 400,
	project_space_scope_not_found: 404,
	project_space_effect_conflict: 409,
	project_space_unchanged: 409,
	project_space_revision_conflict: 409,
	project_space_audience_changed: 409,
	project_space_older_members: 409,
	codemem_update_required: 409,
};

type Deps = Pick<
	CoordinatorSignedRouteDeps,
	| "storeFactory"
	| "authorizeAdmin"
	| "authorizeRequest"
	| "authErrorStatus"
	| "rateLimitedResponse"
	| "readRequestBytes"
	| "parseJsonObject"
>;

function adminDenial(c: Context, deps: Deps): Response | null {
	const auth = deps.authorizeAdmin(c.req.header("X-Codemem-Coordinator-Admin"));
	if (!auth.ok)
		return (
			deps.rateLimitedResponse(c, c.req.path, { authenticated: false }) ??
			c.json({ error: auth.error }, 401)
		);
	return deps.rateLimitedResponse(c, "admin", { authenticated: true }) ?? null;
}

/** A list of strings, empty when absent, or null when it is not one. */
function stringsFrom(value: unknown): string[] | null {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
	return value as string[];
}

/** The record revision the caller read: absent for no check, null for no record. */
function expectedRevisionFrom(value: unknown): number | null | undefined | false {
	if (value === undefined || value === null) return value;
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : false;
}

type ChangeBody = Omit<CoordinatorSetProjectSpaceInput, "groupId" | "actorId">;

function changeFrom(data: Record<string, unknown>): ChangeBody | null {
	const scopeId = data.scope_id;
	const approvedRemotes = stringsFrom(data.approved_remotes);
	const sourceScopeIds = stringsFrom(data.source_scope_ids);
	const expectedRevision = expectedRevisionFrom(data.expected_revision);
	if (
		(scopeId !== null && typeof scopeId !== "string") ||
		!approvedRemotes ||
		!sourceScopeIds ||
		expectedRevision === false
	)
		return null;
	return {
		projectName: typeof data.project_name === "string" ? data.project_name : "",
		scopeId,
		approvedRemotes,
		effectId: typeof data.effect_id === "string" ? data.effect_id : "",
		expectedRevision,
		sourceScopeIds,
	};
}

/** A reviewed change must name the record revision, last change and members it was reviewed with. */
function reviewedChangeFrom(data: Record<string, unknown>): ChangeBody | null {
	const change = changeFrom(data);
	if (!change || change.expectedRevision === undefined) return null;
	if (!Array.isArray(data.reviewed_audience)) return null;
	// The store checks each member, and refuses a missing or malformed last change.
	const reviewedAudience = data.reviewed_audience as ReviewedSpaceMember[];
	const reviewedLastChange = data.reviewed_last_change as number | null | undefined;
	return { ...change, reviewedAudience, reviewedLastChange };
}

/** A reviewed change that also names the access revision of each affected Space. */
function reviewedAccessChangeFrom(data: Record<string, unknown>): ChangeBody | null {
	const change = reviewedChangeFrom(data);
	if (!change || !Array.isArray(data.reviewed_access_revisions)) return null;
	// The store checks each revision.
	const reviewedAccessRevisions = data.reviewed_access_revisions as ReviewedSpaceRevision[];
	return { ...change, reviewedAccessRevisions };
}

async function setProjectSpace(
	c: Context,
	deps: Deps,
	{ maxBytes, read }: { maxBytes: number; read: typeof changeFrom },
): Promise<Response> {
	const denial = adminDenial(c, deps);
	if (denial) return denial;
	const raw = await deps.readRequestBytes(c, maxBytes);
	if (raw == null) return c.json({ error: "body_too_large" }, 413);
	const data = deps.parseJsonObject(raw);
	if (!data) return c.json({ error: "invalid_json" }, 400);
	const body = read(data);
	if (!body) return c.json({ error: "invalid_project_space_input" }, 400);
	const store = deps.storeFactory();
	try {
		const change = await store.setProjectSpace({
			...body,
			groupId: String(c.req.param("group_id") ?? ""),
			actorId: c.req.header("X-Codemem-Coordinator-Admin-Actor") ?? null,
		});
		return c.json({ ok: true, change }, 201);
	} catch (error) {
		if (error instanceof CoordinatorProjectSpaceError)
			return c.json({ error: error.code }, ERROR_STATUS[error.code]);
		throw error;
	} finally {
		await store.close();
	}
}

/**
 * The group's records and, for a `project_name`, that Project's last change and each Space's
 * access revision.
 */
async function listForAdmin(c: Context, deps: Deps): Promise<Response> {
	const denial = adminDenial(c, deps);
	if (denial) return denial;
	const store = deps.storeFactory();
	try {
		const groupId = String(c.req.param("group_id") ?? "");
		const projectName = c.req.query("project_name");
		const records = await store.listProjectSpaces(groupId);
		if (projectName === undefined) return c.json({ items: records });
		const lastChange = await store.lastProjectSpaceChange(groupId, projectName);
		const revisions = await store.listSpaceAccessRevisions(groupId);
		return c.json({
			items: records,
			last_change: lastChange,
			space_access_revisions: revisions,
		});
	} finally {
		await store.close();
	}
}

/**
 * Spaces in the group where this device is a current member. The membership must be bound to the
 * Space's present group and source, so a grant from before a Space moved groups does not count.
 */
async function memberScopeIds(
	store: CoordinatorStore,
	groupId: string,
	deviceId: string,
): Promise<string[]> {
	const scopes = await store.listScopes({ groupId, includeInactive: false });
	const memberships = new Map(
		(await store.listDeviceScopeMemberships(deviceId, false)).map((membership) => [
			membership.scope_id,
			membership,
		]),
	);
	return scopes
		.filter((scope) => {
			const membership = memberships.get(scope.scope_id);
			return scope.status === "active" && !!membership && isCurrentScopeMember(scope, membership);
		})
		.map((scope) => scope.scope_id);
}

/**
 * A change as a member sees it: only the Spaces it belongs to. A Project leaving one of its
 * Spaces does not say where the Project went. The Project leaves the old Space and every source
 * Space, so a member of several of those reads the change once for each, under one revision.
 */
function memberView(change: CoordinatorProjectSpaceChange, member: ReadonlySet<string>) {
	const entered = change.to_scope_id && member.has(change.to_scope_id) ? change.to_scope_id : null;
	const left = [...new Set([change.from_scope_id, ...change.source_scope_ids])].filter(
		(scopeId): scopeId is string => !!scopeId && member.has(scopeId),
	);
	return (left.length ? left : [null]).map((leftScopeId) => ({
		revision: change.revision,
		project_name: change.project_name,
		left_scope_id: leftScopeId,
		entered_scope_id: entered,
		approved_remotes: entered ? change.approved_remotes : [],
	}));
}

function afterRevision(value: string | undefined): number | null {
	if (value === undefined || value === "") return 0;
	if (!/^\d{1,15}$/u.test(value)) return null;
	return Number(value);
}

async function readForMember(c: Context, deps: Deps): Promise<Response> {
	c.header("Cache-Control", "no-store");
	const groupId = (c.req.query("group_id") ?? "").trim();
	if (!groupId) return c.json({ error: "group_id_required" }, 400);
	const after = afterRevision(c.req.query("after_revision"));
	if (after === null) return c.json({ error: "invalid_after_revision" }, 400);
	const store = deps.storeFactory();
	try {
		const caller = await signedCaller(c, deps, store, groupId);
		if (caller instanceof Response) return caller;
		const scopeIds = await memberScopeIds(store, groupId, String(caller.device_id));
		const member = new Set(scopeIds);
		const records = scopeIds.length ? await store.listProjectSpaces(groupId, scopeIds) : [];
		const changes = scopeIds.length
			? await store.listProjectSpaceChanges({
					groupId,
					scopeIds,
					afterRevision: after,
					limit: CHANGE_PAGE,
				})
			: [];
		return c.json({
			version: 1,
			scope_ids: scopeIds,
			records: records.map(({ project_name, scope_id, approved_remotes, revision }) => ({
				project_name,
				scope_id,
				approved_remotes,
				revision,
			})),
			changes: changes.flatMap((change) => memberView(change, member)),
			complete: changes.length < CHANGE_PAGE,
			request_nonce: c.req.header("X-Opencode-Nonce") ?? "",
		});
	} finally {
		await store.close();
	}
}

export function registerCoordinatorProjectSpaceRoutes(app: Hono, deps: Deps): void {
	app.post(ADMIN_PATH, (c) =>
		setProjectSpace(c, deps, { maxBytes: MAX_BODY_BYTES, read: changeFrom }),
	);
	app.post(REVIEWED_PATH, (c) =>
		setProjectSpace(c, deps, { maxBytes: MAX_REVIEWED_BODY_BYTES, read: reviewedChangeFrom }),
	);
	app.post(REVIEWED_ACCESS_PATH, (c) =>
		setProjectSpace(c, deps, {
			maxBytes: MAX_REVIEWED_BODY_BYTES,
			read: reviewedAccessChangeFrom,
		}),
	);
	app.get(ADMIN_PATH, (c) => listForAdmin(c, deps));
	app.get(PROJECT_SPACES_PATH, (c) => readForMember(c, deps));
}
