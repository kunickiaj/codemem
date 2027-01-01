/**
 * What the Viewer's write routes do in a group whose Spaces the coordinator manages (an adopted
 * group). Every write route is listed here, and a test fails when one isn't.
 *
 * The server decides, so a page that was open before the adoption gets a refusal too. A group
 * that isn't adopted, or that this device has no way to ask about and has never seen as adopted,
 * works as before.
 */
import {
	coordinatorListScopeMembershipsAction,
	coordinatorListScopesAction,
	EXACT_PROJECT_SHARES_PAUSED,
	isAdoptedCoordinatorGroup,
	legacyTeamCandidateId,
	type MemoryStore,
	normalizedCoordinatorId,
	readCoordinatorGroupAccess,
	readCoordinatorSyncConfig,
	teamCoordinatorLinkState,
} from "@codemem/core";
import type { Context, Hono } from "hono";

type Body = Record<string, unknown>;

export type AdoptedGroupRule =
	/** Changes nothing about who is in a Space. */
	| { readonly kind: "unrelated" }
	/** Only ends access, directly on the coordinator. */
	| { readonly kind: "ends_access" }
	/** Its route does what an adopted group needs, or refuses what it can't do there. */
	| { readonly kind: "handled_by_route" }
	/** The adopted group's own way to change access. Its route refuses any other group. */
	| { readonly kind: "edits_adopted_access" }
	/** Goes to the coordinator, which refuses it when it would give access. */
	| { readonly kind: "coordinator_checks" }
	/** Refused for every group while Project shares are paused, without asking about the group. */
	| { readonly kind: "shares_paused" }
	/** Turned off. */
	| { readonly kind: "off"; readonly why: string }
	/** Turned off when the request has one of these fields. */
	| { readonly kind: "off_for_fields"; readonly fields: readonly string[]; readonly why: string }
	/**
	 * Turned off while one of the devices that the request concerns has access to a Space, and
	 * when the coordinator can't be asked about that.
	 */
	| {
			readonly kind: "off_while_access";
			devices(store: MemoryStore, body: Body): string[];
	  };

const RECIPIENTS = "The coordinator manages access, so you can't change Project recipients here.";
const TEAM_SETUP = "Team setup and Team recovery don't apply when the coordinator manages access.";
const TEAM_DEVICES =
	"The coordinator manages access. Change this Team's devices with People and devices on the Sharing tab.";
const GRANT = "The coordinator manages access, so you can't add a device to a Space here.";
const SPACE_FIELDS =
	"You can't change a Space's technical fields when the coordinator manages access.";

const unrelated: AdoptedGroupRule = { kind: "unrelated" };
const endsAccess: AdoptedGroupRule = { kind: "ends_access" };
const coordinatorChecks: AdoptedGroupRule = { kind: "coordinator_checks" };
const handledByRoute: AdoptedGroupRule = { kind: "handled_by_route" };
const adoptedEdit: AdoptedGroupRule = { kind: "edits_adopted_access" };
const off = (why: string): AdoptedGroupRule => ({ kind: "off", why });
/** Turns into a refusal here by itself once Project shares are no longer paused. */
const share: AdoptedGroupRule = EXACT_PROJECT_SHARES_PAUSED
	? { kind: "shares_paused" }
	: off(RECIPIENTS);
const offWhileAccess = (
	devices: (store: MemoryStore, body: Body) => string[],
): AdoptedGroupRule => ({ kind: "off_while_access", devices });

/** An ID as the routes read it, so that the gate and the route agree on which one it is. */
const text = (value: unknown) => String(value ?? "").trim();

/** The devices that the sharing records give this person. */
function devicesOfPeople(store: MemoryStore, people: string[]): string[] {
	const marks = people.map(() => "?").join(", ");
	const devices = store.db
		.prepare(
			`SELECT device_id FROM identity_devices WHERE identity_id IN (${marks})
			 UNION SELECT peer_device_id FROM sync_peers WHERE actor_id IN (${marks})`,
		)
		.pluck()
		.all(...people, ...people) as string[];
	return people.includes(store.actorId) ? [...devices, store.deviceId] : devices;
}

const boundDevices = (_store: MemoryStore, body: Body) =>
	Array.isArray(body.bindings)
		? body.bindings.map((binding) => text((binding as Body | null)?.deviceId)).filter(Boolean)
		: [];

const route = (path: string) => `POST ${path}`;
const ADMIN = "/api/coordinator/admin";
const POLICY = "/api/sync/recipient-policy/v1";
const SETUP = "/api/sync/team-setup/v1/:candidateRef";

/** Keyed by method and path, as the app registers them. */
export const ADOPTED_GROUP_ROUTES: Readonly<Record<string, AdoptedGroupRule>> = {
	// Capture, memory tools, settings and diagnostics.
	[route("/api/account/learning")]: unrelated,
	[route("/api/account/link-operations")]: unrelated,
	[route("/api/account/link-operations/:id/:action")]: unrelated,
	[route("/api/checkout-shadow")]: unrelated,
	[route("/api/claude-hooks")]: unrelated,
	[route("/api/codex-hooks")]: unrelated,
	[route("/api/pi-hooks")]: unrelated,
	[route("/api/raw-events")]: unrelated,
	[route("/api/config")]: unrelated,
	[route("/api/config/apply-observer")]: unrelated,
	[route("/api/observer-model-check")]: unrelated,
	[route("/api/file-context")]: unrelated,
	[route("/api/pack")]: unrelated,
	[route("/api/pack/check")]: unrelated,
	[route("/api/pack/trace")]: unrelated,
	[route("/api/prompt-pack-ledger")]: unrelated,
	[route("/api/memory-tools/:name")]: unrelated,
	[route("/api/memories/copies/show")]: unrelated,
	[route("/api/memories/copies/use")]: unrelated,
	[route("/api/memories/correction")]: unrelated,
	[route("/api/memories/distill_candidates")]: unrelated,
	[route("/api/memories/expand")]: unrelated,
	[route("/api/memories/explain")]: unrelated,
	[route("/api/memories/forget")]: unrelated,
	[route("/api/memories/project")]: unrelated,
	[route("/api/memories/remember")]: unrelated,
	[route("/api/memories/remove-local-copy")]: unrelated,
	[route("/api/memories/visibility")]: unrelated,

	// Pairing and sync on this device.
	"DELETE /api/sync/peers/:peer_device_id": unrelated,
	[route("/api/sync/peers/accept-discovered")]: unrelated,
	[route("/api/sync/peers/rename")]: unrelated,
	[route("/api/sync/peers/scope")]: unrelated,
	[route("/api/sync/invites/import")]: unrelated,
	[route("/api/sync/invites/inspect")]: unrelated,
	[route("/api/sync/run")]: unrelated,
	[route("/api/sync/bootstrap-grants/revoke")]: endsAccess,

	// Projects. Records organize Projects, and stopping one only takes this device's copies back.
	[route("/api/sync/project-records/v1/apply")]: unrelated,
	[route("/api/sync/project-records/v1/preview")]: unrelated,
	[route("/api/sync/project-withdrawals/v1/resume")]: unrelated,
	[route("/api/sync/project-withdrawals/v1/stop")]: unrelated,
	[route("/api/sync/projects/forget")]: unrelated,
	[route("/api/sync/project-invites")]: share,
	[route("/api/sync/project-invites/preview")]: unrelated,
	[route("/api/sync/project-invites/:operationId/provision")]: share,
	[route("/api/sync/project-invites/:operationId/reconcile")]: share,
	[route("/api/sync/share-operations/:operationId/advance")]: share,
	[route(`${POLICY}/edges/preview`)]: unrelated,
	[route(`${POLICY}/edges/commit`)]: off(RECIPIENTS),
	[route(`${POLICY}/review/resolve`)]: off(RECIPIENTS),
	[route(`${POLICY}/review/resolve-bulk`)]: off(RECIPIENTS),

	// People and their devices.
	[route("/api/sync/actors")]: unrelated,
	[route("/api/sync/actors/rename")]: unrelated,
	[route("/api/sync/actors/merge")]: offWhileAccess((store, body) =>
		devicesOfPeople(store, [text(body.primary_actor_id), text(body.secondary_actor_id)]),
	),
	[route("/api/sync/actors/deactivate")]: offWhileAccess((store, body) =>
		devicesOfPeople(store, [text(body.actor_id)]),
	),
	[route("/api/sync/peers/identity")]: offWhileAccess((_store, body) => [
		text(body.peer_device_id),
	]),
	[route("/api/sync/legacy-devices/claim")]: offWhileAccess((_store, body) => [
		text(body.origin_device_id),
	]),
	[route(`${POLICY}/device-bindings/preview`)]: unrelated,
	[route(`${POLICY}/device-bindings/commit`)]: offWhileAccess(boundDevices),
	[route(`${POLICY}/devices/:device_id/rename`)]: unrelated,
	[route("/api/sync/devices/questions")]: unrelated,
	[route("/api/sync/devices/:device_id/remove")]: endsAccess,
	[route("/api/sync/devices/:device_id/remove/preview")]: unrelated,
	[route("/api/sync/devices/:device_id/block")]: endsAccess,
	[route("/api/sync/devices/:device_id/block/preview")]: unrelated,
	[route("/api/sync/devices/:device_id/block-enrolled")]: endsAccess,
	[route("/api/sync/devices/:device_id/block-enrolled/preview")]: unrelated,

	// Teams.
	[route(`${POLICY}/teams`)]: unrelated,
	[`PATCH ${POLICY}/teams/:teamId`]: unrelated,
	[route(`${POLICY}/invites`)]: coordinatorChecks,
	[route(`${POLICY}/invites/preview`)]: unrelated,
	[route(`${POLICY}/teams/:teamId/invitations/revoke`)]: endsAccess,
	[route(`${POLICY}/teams/:teamId/devices/:deviceId/decision`)]: off(TEAM_DEVICES),
	[route(`${POLICY}/teams/:teamId/member-removals/people`)]: unrelated,
	[route(`${POLICY}/teams/:teamId/member-removals/preview`)]: unrelated,
	[route(`${POLICY}/teams/:teamId/member-removals/commit`)]: handledByRoute,
	[route(`${POLICY}/teams/:teamId/recovery/preview`)]: unrelated,
	[route(`${POLICY}/teams/:teamId/recovery/commit`)]: off(TEAM_SETUP),
	[`PUT ${SETUP}/devices/:deviceRef/assignment`]: off(TEAM_SETUP),
	[`PUT ${SETUP}/devices/:deviceRef/decision`]: off(TEAM_SETUP),
	[`DELETE ${SETUP}/devices/:deviceRef/decision`]: off(TEAM_SETUP),
	[`PUT ${SETUP}/projects/:projectRef/mapping`]: off(TEAM_SETUP),
	[route(`${SETUP}/refresh`)]: off(TEAM_SETUP),
	[route(`${SETUP}/finish`)]: off(TEAM_SETUP),

	// The coordinator's groups, Spaces and devices.
	[route(`${ADMIN}/groups`)]: unrelated,
	[route(`${ADMIN}/groups/:group_id/rename`)]: unrelated,
	[route(`${ADMIN}/groups/:group_id/archive`)]: endsAccess,
	[route(`${ADMIN}/groups/:group_id/unarchive`)]: coordinatorChecks,
	[route(`${ADMIN}/groups/:group_id/enroll-peer`)]: coordinatorChecks,
	[`PUT ${ADMIN}/groups/:group_id/preferences`]: unrelated,
	[route(`${ADMIN}/groups/:group_id/scopes`)]: coordinatorChecks,
	[`PATCH ${ADMIN}/groups/:group_id/scopes/:scope_id`]: {
		kind: "off_for_fields",
		fields: [
			"kind",
			"authority_type",
			"coordinator_id",
			"manifest_issuer_device_id",
			"membership_epoch",
			"manifest_hash",
		],
		why: SPACE_FIELDS,
	},
	[route(`${ADMIN}/groups/:group_id/scopes/:scope_id/members`)]: off(GRANT),
	[route(`${ADMIN}/groups/:group_id/scopes/:scope_id/members/:device_id/revoke`)]: endsAccess,
	[route(`${ADMIN}/invites`)]: coordinatorChecks,
	[route(`${ADMIN}/join-requests/:request_id/approve`)]: coordinatorChecks,
	[route(`${ADMIN}/join-requests/:request_id/deny`)]: unrelated,
	[route(`${ADMIN}/devices/:device_id/rename`)]: unrelated,
	[route(`${ADMIN}/devices/:device_id/disable`)]: endsAccess,
	[route(`${ADMIN}/devices/:device_id/enable`)]: coordinatorChecks,
	[route(`${ADMIN}/devices/:device_id/remove`)]: endsAccess,
	// A preview saves nothing.
	[route("/api/sync/space-access/:group_id/:space_id/preview")]: unrelated,
	[route("/api/sync/space-access/:group_id/:space_id/commit")]: adoptedEdit,
	// A Team's devices in an adopted group. Their routes refuse any other group.
	[route("/api/sync/team-access/:team_id/preview")]: unrelated,
	[route("/api/sync/team-access/:team_id/commit")]: adoptedEdit,
	// Email invitations give no access by themselves. Cancelling one only takes it back.
	[route("/api/sync/team-invitations/:team_id")]: unrelated,
	[route("/api/sync/team-invitations/:team_id/:invitation_id/link")]: unrelated,
	[route("/api/sync/team-invitations/:team_id/:invitation_id/cancel")]: unrelated,
	// A review saves nothing.
	[route("/api/sync/team-invitations/:team_id/:invitation_id/review")]: unrelated,
	[route("/api/sync/team-invitations/:team_id/:invitation_id/approve")]: adoptedEdit,
	// A review saves nothing.
	[route("/api/sync/space-invitations/:group_id/:space_id/:invitation_id/review")]: unrelated,
	[route("/api/sync/space-invitations/:group_id/:space_id/:invitation_id/approve")]: adoptedEdit,
	// Sharing a new Project: its Space, who has access to it, then its record.
	[route("/api/sync/new-project")]: adoptedEdit,
	[route("/api/sync/new-project/:setup/preview")]: unrelated,
	[route("/api/sync/new-project/:setup/access")]: adoptedEdit,
	[route("/api/sync/new-project/:setup/record/preview")]: unrelated,
	[route("/api/sync/new-project/:setup/record")]: adoptedEdit,
};

export interface AdoptedGroupGateOptions {
	readonly storeFactory: () => MemoryStore;
	readonly readConfig?: typeof readCoordinatorSyncConfig;
}

/** Of these groups, the ones that are adopted, as far as this device can tell. */
export async function adoptedOf(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	groupIds: string[],
): Promise<string[]> {
	const coordinatorUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	const found = await Promise.all(
		groupIds.map(async (groupId) => {
			// Without the admin secret this device can't ask, and uses what it has seen.
			const adopted = adminSecret
				? (await readCoordinatorGroupAccess(store.db, { coordinatorUrl, adminSecret, groupId })) ===
					"adopted"
				: isAdoptedCoordinatorGroup(store.db, { coordinatorUrl, groupId });
			return adopted ? groupId : null;
		}),
	);
	return found.filter((groupId): groupId is string => groupId !== null);
}

/**
 * The Spaces of these groups that one of the devices has access to, by name, as the coordinator
 * says. This device's copy of the memberships can't answer that: it has only the Spaces that
 * this device is in. Null when the coordinator can't be asked.
 */
async function accessOf(
	config: Config,
	devices: string[],
	groupIds: string[],
): Promise<string[] | null> {
	const url = config.syncCoordinatorUrl.trim();
	const remoteUrl = normalizedCoordinatorId(url);
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	// A query or fragment would take in the route, and the secret would go to another path.
	if (!adminSecret || !remoteUrl || /[?#]/.test(url)) return null;
	const target = { remoteUrl, adminSecret, requireList: true };
	const concerned = new Set(devices);
	const inGroup = async (groupId: string) => {
		const spaces = await coordinatorListScopesAction({ ...target, groupId });
		if (spaces.some((space) => !text(space.scope_id) || !text(space.label)))
			throw new Error("coordinator_response_invalid");
		return Promise.all(
			spaces.map(async (space) => {
				const scopeId = space.scope_id;
				const members = await coordinatorListScopeMembershipsAction({
					...target,
					groupId,
					scopeId,
				});
				if (members.some((member) => typeof member.device_id !== "string"))
					throw new Error("coordinator_response_invalid");
				const has = members.some(
					(member) => member.status !== "revoked" && concerned.has(member.device_id),
				);
				return has ? space.label : null;
			}),
		);
	};
	try {
		const names = (await Promise.all(groupIds.map(inGroup))).flat();
		return names.filter((name): name is string => name !== null).sort();
	} catch {
		return null;
	}
}

async function requestBody(c: Context): Promise<Body> {
	const body: unknown = await c.req.json().catch(() => null);
	return body !== null && typeof body === "object" ? (body as Body) : {};
}

type Gated = Extract<AdoptedGroupRule, { kind: "off" | "off_for_fields" | "off_while_access" }>;
type Config = ReturnType<typeof readCoordinatorSyncConfig>;

interface Check {
	readonly c: Context;
	readonly store: () => MemoryStore;
	readonly config: Config;
	readonly groupIds: string[];
}

/**
 * The configured groups that the request is about: the one its path names, or its Team's. A
 * Team whose group isn't known, and a route about no Team, take all of them.
 */
function groupsFor(c: Context, store: () => MemoryStore, config: Config): string[] {
	const named = c.req.param("group_id");
	if (named) return [named];
	const all = config.syncCoordinatorGroups;
	const coordinatorId = normalizedCoordinatorId(config.syncCoordinatorUrl.trim());
	const teamId = c.req.param("teamId");
	const candidateRef = c.req.param("candidateRef");
	if (!coordinatorId || (!teamId && !candidateRef) || all.length === 0) return all;
	if (candidateRef) {
		const match = all.find(
			(groupId) => legacyTeamCandidateId(coordinatorId, groupId) === candidateRef,
		);
		return match ? [match] : all;
	}
	const link = teamCoordinatorLinkState(store().db, teamId ?? "");
	const known =
		link.state === "linked" &&
		normalizedCoordinatorId(link.coordinatorId) === coordinatorId &&
		all.includes(link.groupId);
	return known ? [link.groupId] : all;
}

/**
 * Why the request is refused, or null to let it through. A request that no group would refuse,
 * such as a Space edit without a technical field, asks the coordinator nothing.
 */
async function refusal(rule: Gated, { c, store, config, groupIds }: Check): Promise<string | null> {
	if (rule.kind === "off_while_access") {
		const devices = rule.devices(store(), await requestBody(c)).filter(Boolean);
		if (devices.length === 0) return null;
		const adopted = await adoptedOf(store(), config, groupIds);
		if (adopted.length === 0) return null;
		const names = await accessOf(config, devices, adopted);
		if (names === null)
			return "This device couldn't check with the coordinator whether this device or person still has access to a Space. Try again from a device that holds the coordinator admin secret, while the coordinator is reachable.";
		if (names.length === 0) return null;
		return `This device or person still has access to ${names.join(", ")}. Remove that access first.`;
	}
	if (rule.kind === "off_for_fields") {
		const body = await requestBody(c);
		if (rule.fields.every((field) => body[field] === undefined)) return null;
	}
	return (await adoptedOf(store(), config, groupIds)).length > 0 ? rule.why : null;
}

/**
 * Which configured groups are adopted, so that the page can turn off what they refuse.
 * `group_id` asks about that one group instead: an admin device manages groups it isn't in.
 */
export const ADOPTED_GROUPS_PATH = "/api/sync/adopted-groups";

function registerAdoptedGroupsRead(app: Hono, options: AdoptedGroupGateOptions): void {
	const readConfig = options.readConfig ?? readCoordinatorSyncConfig;
	app.get(ADOPTED_GROUPS_PATH, async (c) => {
		const config = readConfig();
		const asked = c.req.query("group_id");
		const about = asked ? [asked] : config.syncCoordinatorGroups;
		if (!config.syncCoordinatorUrl.trim() || about.length === 0)
			return c.json({ groups: [], all: false });
		const groups = await adoptedOf(options.storeFactory(), config, about);
		return c.json({ groups, all: groups.length === about.length });
	});
}

/** Registers the refusals. Call it before the routes that they cover are mounted. */
export function installAdoptedGroupGate(app: Hono, options: AdoptedGroupGateOptions): void {
	const readConfig = options.readConfig ?? readCoordinatorSyncConfig;
	registerAdoptedGroupsRead(app, options);
	for (const [key, rule] of Object.entries(ADOPTED_GROUP_ROUTES)) {
		if (rule.kind !== "off" && rule.kind !== "off_for_fields" && rule.kind !== "off_while_access")
			continue;
		const [method = "", path = ""] = key.split(" ");
		app.on(method, path, async (c, next) => {
			const config = readConfig();
			// Without a coordinator there is nothing to ask, so the store stays closed.
			if (!config.syncCoordinatorUrl.trim()) return next();
			const groupIds = groupsFor(c, options.storeFactory, config);
			if (groupIds.length === 0) return next();
			const why = await refusal(rule, { c, store: options.storeFactory, config, groupIds });
			if (why === null) return next();
			return c.json(
				{ error: "group_adopted", detail: `${why} Reload the page to see current settings.` },
				409,
			);
		});
	}
}
