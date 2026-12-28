import { createHash } from "node:crypto";
import {
	buildBaseUrl,
	CoordinatorAccessEditError,
	type CoordinatorAudienceEntry,
	coordinatorCommitSpaceAudienceAction,
	coordinatorListDevicesAction,
	coordinatorListScopesAction,
	coordinatorPreviewSpaceAudienceAction,
	coordinatorReadSpaceAudienceAction,
	isCoordinatorAdminDevice,
	type MemoryStore,
	readCoordinatorGroupAccess,
	readCoordinatorSyncConfig,
	type SpaceAudienceView,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";
import { daemonSigningIdentity } from "./team-setup.js";

/*
 * Who has access to a Space, in a group whose Spaces the coordinator manages (an adopted group).
 * The page sends the devices that should have access. This server builds the Space's new list of
 * entries from what the coordinator has now, so the page never handles device keys, and entries
 * for a person or a Team are kept as they are. A change is previewed first, and saving it takes
 * the preview's digest, which no longer matches once anything behind it changed.
 */

export const SPACE_ACCESS_PATH = "/api/sync/space-access";
const SPACE = `${SPACE_ACCESS_PATH}/:group_id/:space_id`;
const MAX_DEVICES = 500;

export interface SpaceAccessRouteOptions {
	readCoordinatorConfig?: typeof readCoordinatorSyncConfig;
}

type Status = 400 | 403 | 404 | 409 | 502 | 503;

const REFUSALS = {
	invalid_input: [400, "The request to change access is incomplete."],
	needs_admin_device: [
		403,
		"Only a device with the coordinator admin secret can change who has access.",
	],
	no_device_key: [409, "This device has no sync key. Run codemem sync enable, then try again."],
	group_not_adopted: [409, "The coordinator doesn't manage this group's Spaces."],
	space_not_found: [404, "This Space is no longer in the group. Reload the page."],
	device_unknown: [409, "A selected device is no longer in the group. Reload the page."],
	key_choice_needed: [
		409,
		"A device's key changed. For each one, give the new key access or remove the old entry.",
	],
	changed: [409, "Access to this Space changed while you were reviewing it. Review it again."],
	upgrade_unconfirmed: [409, "Confirm that every admin device is updated, then save again."],
	refused: [409, "The coordinator refused this change."],
	unconfirmed: [
		502,
		"The coordinator didn't confirm the change. Reload the page to see who has access now.",
	],
	unavailable: [503, "The coordinator couldn't be reached. Try again."],
} as const satisfies Record<string, readonly [Status, string]>;

type Refusal = keyof typeof REFUSALS;

class Refused extends Error {
	constructor(readonly refusal: Refusal) {
		super(refusal);
	}
}

/** The coordinator's error codes that the person can act on. */
const COORDINATOR_REFUSALS: Record<string, Refusal> = {
	space_not_found: "space_not_found",
	audience_revision_conflict: "changed",
	audience_plan_changed: "changed",
	upgrade_confirmation_required: "upgrade_unconfirmed",
};

function refusalFor(error: unknown): Refusal {
	if (error instanceof Refused) return error.refusal;
	if (!(error instanceof CoordinatorAccessEditError)) return "unavailable";
	// Whatever the code says, a write with an unknown outcome may have been saved.
	if (error.mayHaveApplied) return "unconfirmed";
	const known = COORDINATOR_REFUSALS[error.code];
	if (known) return known;
	return error.status >= 400 && error.status < 500 ? "refused" : "unavailable";
}

async function answer(c: Context, run: () => Promise<object>): Promise<Response> {
	c.header("Cache-Control", "no-store");
	try {
		return c.json(await run());
	} catch (error) {
		const refusal = refusalFor(error);
		const [status, detail] = REFUSALS[refusal];
		return c.json({ error: `space_access_${refusal}`, detail }, status);
	}
}

interface Coordinator {
	readonly store: MemoryStore;
	readonly remoteUrl: string;
	readonly adminSecret: string;
	readonly groups: readonly string[];
}

/** The configured coordinator, or null on a device without the admin secret. */
function coordinatorFor(
	getStore: StoreFactory,
	options: SpaceAccessRouteOptions,
): Coordinator | null {
	const config = (options.readCoordinatorConfig ?? readCoordinatorSyncConfig)();
	if (!isCoordinatorAdminDevice(config)) return null;
	return {
		store: getStore(),
		remoteUrl: buildBaseUrl(config.syncCoordinatorUrl),
		adminSecret: config.syncCoordinatorAdminSecret,
		groups: config.syncCoordinatorGroups,
	};
}

/** Null when nothing says what the group is, as when the coordinator can't be reached. */
function groupState(coordinator: Coordinator, groupId: string) {
	const { store, remoteUrl, adminSecret } = coordinator;
	return readCoordinatorGroupAccess(store.db, { coordinatorUrl: remoteUrl, adminSecret, groupId });
}

/** The Spaces of the adopted groups. This device needn't be in a Space to manage it. */
async function listSpaces(coordinator: Coordinator) {
	const { remoteUrl, adminSecret } = coordinator;
	const spaces = await Promise.all(
		coordinator.groups.map(async (groupId) => {
			if ((await groupState(coordinator, groupId)) !== "adopted") return [];
			const target = { remoteUrl, adminSecret, groupId, requireList: true };
			const scopes = await coordinatorListScopesAction(target);
			return scopes.map((scope) => ({
				groupId,
				spaceId: scope.scope_id,
				name: scope.label || "Unnamed Space",
			}));
		}),
	);
	return { spaces: spaces.flat() };
}

/**
 * How the page shows a device: its name, which anyone who enrolled it chose, and apart from that
 * the start of its ID, long enough that no other device's starts the same way.
 */
function deviceLabels(
	enrolled: ReadonlyArray<{ device_id: string; display_name: string | null }>,
	ids: readonly string[],
) {
	const names = new Map(enrolled.map((row) => [row.device_id, row.display_name?.trim()]));
	const all = [...new Set([...names.keys(), ...ids])];
	const shortId = (deviceId: string) => {
		let length = 8;
		const shared = () =>
			all.some((other) => other !== deviceId && other.startsWith(deviceId.slice(0, length)));
		while (length < deviceId.length && shared()) length += 1;
		return deviceId.slice(0, length);
	};
	return (deviceId: string) => ({
		name: names.get(deviceId) || "Unnamed device",
		shortId: shortId(deviceId),
	});
}

/** One Space on the coordinator, and the request-signing device that may ask about it. */
async function openSpace(coordinator: Coordinator | null, c: Context) {
	if (!coordinator) throw new Refused("needs_admin_device");
	const groupId = c.req.param("group_id") ?? "";
	const scopeId = c.req.param("space_id") ?? "";
	if (!coordinator.groups.includes(groupId)) throw new Refused("space_not_found");
	const state = await groupState(coordinator, groupId);
	if (state !== "adopted") throw new Refused(state ? "group_not_adopted" : "unavailable");
	const { store, remoteUrl, adminSecret } = coordinator;
	const identity = daemonSigningIdentity(store);
	if (!identity) throw new Refused("no_device_key");
	const device = {
		deviceId: identity.localDeviceId,
		dbPath: store.dbPath,
		keysDir: identity.keysDir,
	};
	const target = { remoteUrl, adminSecret, device };
	const space = { groupId, scopeId };
	const [view, enrolled] = await Promise.all([
		coordinatorReadSpaceAudienceAction(target, space),
		coordinatorListDevicesAction({ remoteUrl, adminSecret, groupId, includeDisabled: true }),
	]);
	const known = [...view.devices.map((row) => row.deviceId), ...entryDevices(view.entries)];
	const label = deviceLabels(enrolled, known);
	return { target, space, view, label, selfId: identity.localDeviceId };
}

type OpenSpace = Awaited<ReturnType<typeof openSpace>>;

const entryDevices = (entries: readonly CoordinatorAudienceEntry[]) =>
	entries.flatMap((entry) => (entry.kind === "device" ? [entry.deviceId] : []));

/**
 * Stands for the keys and ownership records that the person chose among. A change built on other
 * ones is refused, so that nothing they haven't seen gets access.
 */
function inventoryOf({ devices }: SpaceAudienceView): string {
	const rows = devices.map((d) => [d.deviceId, d.keyFingerprint, d.ownershipBindingId]).sort();
	return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** Devices whose entry is for a key they no longer have. Choosing one again is up to the person. */
function keyChanged({ entries, devices }: SpaceAudienceView): Set<string> {
	const keys = new Map(devices.map((device) => [device.deviceId, device.keyFingerprint]));
	return new Set(
		entries.flatMap((entry) => {
			if (entry.kind !== "device") return [];
			const key = keys.get(entry.deviceId);
			return key && key !== entry.keyFingerprint ? [entry.deviceId] : [];
		}),
	);
}

function describeSpace({ view, label, selfId }: OpenSpace) {
	const chosen = new Set(entryDevices(view.entries));
	const changed = keyChanged(view);
	const active = view.members.filter((member) => member.status === "active" && member.current);
	const withAccess = new Set(active.map((member) => member.deviceId));
	// A device with an entry is listed even when it left the group, so that it can be removed.
	const ids = new Set([...view.devices.map((device) => device.deviceId), ...chosen]);
	const enabled = new Map(view.devices.map((device) => [device.deviceId, device.enabled]));
	const devices = [...ids].map((deviceId) => ({
		deviceId,
		...label(deviceId),
		thisDevice: deviceId === selfId,
		enabled: enabled.get(deviceId) ?? false,
		selected: chosen.has(deviceId) && !changed.has(deviceId),
		keyChanged: changed.has(deviceId),
		hasAccess: withAccess.has(deviceId),
	}));
	devices.sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
	return {
		revision: view.revision,
		inventory: inventoryOf(view),
		devices,
		personAndTeamEntries: view.entries.filter((entry) => entry.kind !== "device").length,
	};
}

/**
 * The Space's new entries. A selected device keeps its entry unless its key changed, and then
 * gets one for the key it has now, which the preview shows as gaining access. The coordinator
 * takes no entry for an old key, so dropping one is the person's choice and is never implied.
 */
function entriesFor(view: SpaceAudienceView, { deviceIds, removeOldEntries }: Edit) {
	const undecided = [...keyChanged(view)].some(
		(deviceId) => !deviceIds.has(deviceId) && !removeOldEntries.has(deviceId),
	);
	if (undecided) throw new Refused("key_choice_needed");
	const current = new Map(
		view.entries.flatMap((entry) => (entry.kind === "device" ? [[entry.deviceId, entry]] : [])),
	);
	const enrolled = new Map(view.devices.map((device) => [device.deviceId, device]));
	const devices = [...deviceIds].map((deviceId): CoordinatorAudienceEntry => {
		const entry = current.get(deviceId);
		const device = enrolled.get(deviceId);
		if (entry && (!device || device.keyFingerprint === entry.keyFingerprint)) return entry;
		if (!device) throw new Refused("device_unknown");
		const { keyFingerprint, ownershipBindingId } = device;
		return { kind: "device", deviceId, keyFingerprint, ownershipBindingId };
	});
	return [...view.entries.filter((entry) => entry.kind !== "device"), ...devices];
}

interface Edit {
	readonly revision: number;
	readonly inventory: string;
	readonly deviceIds: ReadonlySet<string>;
	/** Devices whose key changed, whose old entry the person chose to remove. */
	readonly removeOldEntries: ReadonlySet<string>;
}

const isDeviceList = (ids: unknown): ids is string[] =>
	Array.isArray(ids) &&
	ids.length <= MAX_DEVICES &&
	ids.every((id) => typeof id === "string" && id !== "");

function editFrom(body: Record<string, unknown> | null): Edit {
	const revision = body?.revision;
	const ids = body?.deviceIds;
	const inventory = body?.inventory;
	const old = body?.removeOldEntries ?? [];
	if (
		typeof inventory !== "string" ||
		!Number.isSafeInteger(revision) ||
		(revision as number) < 0 ||
		!isDeviceList(ids) ||
		!isDeviceList(old)
	)
		throw new Refused("invalid_input");
	return {
		revision: revision as number,
		inventory,
		deviceIds: new Set(ids),
		removeOldEntries: new Set(old),
	};
}

/** The edit as the coordinator takes it, on top of the revision that the person looked at. */
function audienceEdit({ space, view }: OpenSpace, edit: Edit) {
	if (view.revision !== edit.revision || inventoryOf(view) !== edit.inventory)
		throw new Refused("changed");
	return { ...space, revision: edit.revision, entries: entriesFor(view, edit) };
}

async function preview(opened: OpenSpace, edit: Edit) {
	const change = await coordinatorPreviewSpaceAudienceAction(
		opened.target,
		audienceEdit(opened, edit),
	);
	const names = (ids: readonly string[]) =>
		ids.map(opened.label).sort((a, b) => a.name.localeCompare(b.name));
	return {
		revision: change.revision,
		digest: change.digest,
		gains: names(change.gains),
		loses: names(change.loses),
		deniedForGood: names(change.deniedForGood),
		withoutAccess: names(change.withoutAccess),
		staysRemoved: names(change.staysRemoved),
		warnings: change.warnings.map((warning) => warning.message),
		needsUpgradeConfirmation: change.needsUpgradeConfirmation,
	};
}

async function commit(opened: OpenSpace, edit: Edit, body: Record<string, unknown>) {
	const { digest, adminDevicesUpgraded } = body;
	if (typeof digest !== "string" || !digest) throw new Refused("invalid_input");
	const saved = await coordinatorCommitSpaceAudienceAction(opened.target, {
		...audienceEdit(opened, edit),
		digest,
		adminDevicesUpgraded: adminDevicesUpgraded === true,
	});
	return { revision: saved.revision };
}

export function spaceAccessRoutes(getStore: StoreFactory, options: SpaceAccessRouteOptions = {}) {
	const app = new Hono();
	const coordinator = () => coordinatorFor(getStore, options);
	app.get(SPACE_ACCESS_PATH, (c) =>
		answer(c, async () => {
			const configured = coordinator();
			return configured ? listSpaces(configured) : { spaces: [] };
		}),
	);
	app.get(SPACE, (c) => answer(c, async () => describeSpace(await openSpace(coordinator(), c))));
	app.post(`${SPACE}/preview`, (c) =>
		answer(c, async () => {
			const edit = editFrom(await parseViewerJsonBody(c));
			return preview(await openSpace(coordinator(), c), edit);
		}),
	);
	app.post(`${SPACE}/commit`, (c) =>
		answer(c, async () => {
			const body = await parseViewerJsonBody(c);
			const edit = editFrom(body);
			return commit(await openSpace(coordinator(), c), edit, body ?? {});
		}),
	);
	return app;
}
