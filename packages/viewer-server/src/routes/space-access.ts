import { createHash } from "node:crypto";
import {
	type AdminWork,
	askWithin,
	buildBaseUrl,
	CoordinatorAccessEditError,
	type CoordinatorAudienceEntry,
	coordinatorListDevicesAction,
	coordinatorListScopesAction,
	coordinatorReadSpaceAudienceAction,
	isCoordinatorAdminDevice,
	isRequestLimit,
	type MemoryStore,
	readCoordinatorGroupAccess,
	readCoordinatorSyncConfig,
	reviewSpaceAccess,
	type SpaceAccessChange,
	SpaceAccessChangeError,
	type SpaceAccessProblem,
	type SpaceAccessReview,
	type SpaceAudienceView,
	saveSpaceAccess,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { doAdminWork } from "./admin-work.js";
import {
	describeReturning,
	describeSharing,
	entryPeople,
	entryTeams,
	evidenceDetail,
	labelsFor,
	readSubjects,
} from "./space-access-people.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";
import { daemonSigningIdentity } from "./team-setup.js";

/*
 * Who has access to a Space, in a group whose Spaces the coordinator manages (an adopted group).
 * The page sends the devices, Teams and people that should have access. This server builds the
 * Space's new list of entries from what the coordinator has now, so the page never handles device
 * keys. A change is previewed first, and saving it takes
 * the preview's digest, which no longer matches once anything behind it changed. That digest
 * doesn't cover the Projects filed in the Space, so the preview has a second one for their list.
 */

export const SPACE_ACCESS_PATH = "/api/sync/space-access";
const SPACE = `${SPACE_ACCESS_PATH}/:group_id/:space_id`;
const MAX_CHOSEN = 500;

export interface SpaceAccessRouteOptions {
	readCoordinatorConfig?: typeof readCoordinatorSyncConfig;
}

type Status = 400 | 403 | 404 | 409 | 429 | 502 | 503;

const REFUSALS = {
	invalid_input: [400, "The request to change access is incomplete."],
	needs_admin_device: [
		403,
		"Only a device with the coordinator admin secret can change who has access.",
	],
	no_device_key: [409, "This device has no sync key. Run codemem sync enable, then try again."],
	group_not_adopted: [
		409,
		"The coordinator doesn't manage access yet. On an admin device, run codemem coordinator group adopt <group>.",
	],
	space_not_found: [404, "This Space is no longer available. Reload the page."],
	device_unknown: [
		409,
		"A selected device is no longer registered with the coordinator. Reload the page.",
	],
	key_choice_needed: [
		409,
		"A device's key or sign-in changed. For each one, select the device to renew its access, or remove its outdated access.",
	],
	changed: [409, "Access to this Space changed while you were reviewing it. Review it again."],
	upgrade_unconfirmed: [
		409,
		"Confirm that every admin device runs codemem 0.55 or newer, then save again.",
	],
	refused: [409, "The coordinator refused this change."],
	device_refused_here: [409, "This device refuses to give one of these devices access."],
	device_needs_review: [
		409,
		"This change would end a device's access only because nobody has reviewed it in its Team. Include it in the Team or remove it from the Space first.",
	],
	team_needs_newer_coordinator: [
		409,
		"This coordinator can't check yet that a Team stays as you reviewed it until the change is saved. No access changes were saved. Update the coordinator, then add the Team again.",
	],
	nothing_to_change: [409, "No access changes."],
	device_kept_out: [
		409,
		"A selected device can't get access. It is turned off, removed, blocked, or refused by a Team or for good. Nothing was saved.",
	],
	cannot_add_back: [
		409,
		"Nothing was saved. This coordinator can't add devices back yet. Update the coordinator, then review the change again.",
	],
	clock_wrong: [
		503,
		"Nothing was saved. The coordinator's clock is wrong. Correct it, then review the change again.",
	],
	projects_changed: [
		409,
		"The Projects in this Space changed while you were reviewing it. Review it again.",
	],
	update_required: [
		409,
		"The change wasn't saved. Update codemem on this device, then review the change again.",
	],
	not_saved: [409, "The change wasn't saved. Review it again."],
	invitations_unchecked: [
		409,
		"Nothing was saved. The coordinator couldn't check email invitations, and it has to before it removes a person who has no device with access. Review the change again. If this keeps happening, update the coordinator.",
	],
	unconfirmed: [
		502,
		"The coordinator didn't confirm the change. Reload the page to see who has access now.",
	],
	unavailable: [503, "The coordinator couldn't be reached. Try again."],
	rate_limited: [
		429,
		"The coordinator limits admin requests each minute, counted across all admin devices. Wait about a minute, then try again.",
	],
	// Sharing a new Project.
	needs_one_group: [409, "Sharing a new Project needs exactly one coordinator group."],
	coordinator_outdated: [409, "Update the coordinator before sharing a new Project."],
	create_unconfirmed: [
		502,
		"The coordinator didn't confirm whether the Space was created. Try again.",
	],
	created_unread: [
		503,
		"The Space was created, but codemem couldn't read who has access. Try again.",
	],
	no_free_space: [409, "Every Space made for this Project is in use. Check the Sharing tab."],
	setup_expired: [409, "This setup expired. Close this, then share the Project again."],
	access_not_saved: [409, "Save who has access first."],
	invalid_remote: [400, "Not a Git remote URL."],
	destination_changed: [
		409,
		"Access to the Space changed after you saved it. The Project wasn't added. Check who has access, then share the Project again.",
	],
	access_unconfirmed: [
		502,
		"The coordinator didn't confirm the access change. Check who has access, then start again.",
	],
	space_taken: [409, "Another Project is now in this Space. Close this, then share again."],
	record_conflict: [409, "This Project changed on the coordinator. Reload the page."],
	recipients_changed: [409, "Access changed since the preview. Preview the change again."],
	recipients_unverified: [409, "codemem can't confirm who would receive this Project."],
	older_clients: [409, "A device has to update before the Project can be added."],
	record_unconfirmed: [
		502,
		"The coordinator didn't confirm whether the Project was added. Reload the page to check.",
	],
} as const satisfies Record<string, readonly [Status, string]>;

export type Refusal = keyof typeof REFUSALS;

export class Refused extends Error {
	/**
	 * `detail` replaces the refusal's own sentence. `projects` names the Projects that it is about,
	 * for the page to show.
	 */
	constructor(
		readonly refusal: Refusal,
		readonly about: { detail?: string; projects?: readonly string[] } = {},
	) {
		super(refusal);
	}
}

/** The coordinator's error codes that the person can act on. */
const COORDINATOR_REFUSALS: Record<string, Refusal> = {
	space_not_found: "space_not_found",
	audience_revision_conflict: "changed",
	audience_plan_changed: "changed",
	audience_projects_changed: "projects_changed",
	device_not_returnable: "changed",
	coordinator_outdated: "cannot_add_back",
	coordinator_clock_wrong: "clock_wrong",
	codemem_update_required: "update_required",
	upgrade_confirmation_required: "upgrade_unconfirmed",
	audience_invitations_unchecked: "invitations_unchecked",
};

/** What the shared check before a save refuses. */
const CHANGE_REFUSALS: Record<SpaceAccessProblem, Refusal> = {
	nothing_to_change: "nothing_to_change",
	added_and_removed: "invalid_input",
	device_not_enrolled: "device_unknown",
	device_without_entry: "changed",
	device_kept_out: "device_kept_out",
	team_not_listed: "changed",
	person_not_listed: "changed",
	device_refused_here: "device_refused_here",
	device_needs_review: "device_needs_review",
	team_changed: "changed",
	coordinator_outdated: "team_needs_newer_coordinator",
	upgrade_confirmation_required: "upgrade_unconfirmed",
};

function refusalFor(error: unknown): Refusal {
	if (error instanceof Refused) return error.refusal;
	if (isRequestLimit(error)) return "rate_limited";
	if (error instanceof SpaceAccessChangeError) return CHANGE_REFUSALS[error.code];
	if (!(error instanceof CoordinatorAccessEditError)) return "unavailable";
	// Whatever the code says, a write with an unknown outcome may have been saved.
	if (error.mayHaveApplied) return "unconfirmed";
	const known = COORDINATOR_REFUSALS[error.code];
	if (known) return known;
	return error.status >= 400 && error.status < 500 ? "refused" : "unavailable";
}

export async function answer(
	c: Context,
	run: (work: AdminWork) => Promise<object>,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	try {
		return c.json(await doAdminWork(c, run));
	} catch (error) {
		const refusal = refusalFor(error);
		const [status, standard] = REFUSALS[refusal];
		const about = error instanceof Refused ? error.about : {};
		return c.json({ error: `space_access_${refusal}`, detail: standard, ...about }, status);
	}
}

export interface Coordinator {
	readonly store: MemoryStore;
	readonly remoteUrl: string;
	readonly adminSecret: string;
	readonly groups: readonly string[];
	readonly work?: AdminWork;
}

/** The configured coordinator, or null on a device without the admin secret. */
export function coordinatorFor(
	getStore: StoreFactory,
	options: SpaceAccessRouteOptions,
	work?: AdminWork,
): Coordinator | null {
	const config = (options.readCoordinatorConfig ?? readCoordinatorSyncConfig)();
	if (!isCoordinatorAdminDevice(config)) return null;
	return {
		store: getStore(),
		remoteUrl: buildBaseUrl(config.syncCoordinatorUrl),
		adminSecret: config.syncCoordinatorAdminSecret,
		groups: config.syncCoordinatorGroups,
		work,
	};
}

/** Null when nothing says what the group is, as when the coordinator can't be reached. */
export function groupState(coordinator: Coordinator, groupId: string) {
	const { store, remoteUrl: coordinatorUrl, adminSecret, work } = coordinator;
	return readCoordinatorGroupAccess(store.db, { coordinatorUrl, adminSecret, groupId, work });
}

/** The Spaces of the adopted groups. This device needn't be in a Space to manage it. */
async function listSpaces(coordinator: Coordinator) {
	const { remoteUrl, adminSecret, work } = coordinator;
	const spaces = await Promise.all(
		coordinator.groups.map(async (groupId) => {
			if ((await groupState(coordinator, groupId)) !== "adopted") return [];
			const target = { remoteUrl, adminSecret, groupId, requireList: true };
			const scopes = await askWithin(work, () => coordinatorListScopesAction(target));
			return scopes.map((scope) => ({
				groupId,
				spaceId: scope.scope_id,
				name: scope.label || "Unnamed Space",
			}));
		}),
	);
	return { spaces: spaces.flat() };
}

/** How the page shows a device: its name, which anyone who enrolled it chose, and part of its ID. */
export const deviceLabels = (
	enrolled: ReadonlyArray<{ device_id: string; display_name: string | null }>,
	ids: readonly string[],
) =>
	labelsFor(
		new Map(enrolled.map((row) => [row.device_id, row.display_name])),
		ids,
		"Unnamed device",
	);

/** One Space on the coordinator, and the request-signing device that may ask about it. */
export async function openSpace(
	coordinator: Coordinator | null,
	{ groupId, scopeId }: { groupId: string; scopeId: string },
) {
	if (!coordinator) throw new Refused("needs_admin_device");
	if (!coordinator.groups.includes(groupId)) throw new Refused("space_not_found");
	const state = await groupState(coordinator, groupId);
	if (state !== "adopted") throw new Refused(state ? "group_not_adopted" : "unavailable");
	const { store, remoteUrl, adminSecret, work } = coordinator;
	const identity = daemonSigningIdentity(store);
	if (!identity) throw new Refused("no_device_key");
	const device = {
		deviceId: identity.localDeviceId,
		dbPath: store.dbPath,
		keysDir: identity.keysDir,
	};
	const target = { remoteUrl, adminSecret, device, work };
	const space = { groupId, scopeId };
	const [view, enrolled] = await Promise.all([
		coordinatorReadSpaceAudienceAction(target, space),
		askWithin(work, () =>
			coordinatorListDevicesAction({ remoteUrl, adminSecret, groupId, includeDisabled: true }),
		),
	]);
	const known = [...view.devices.map((row) => row.deviceId), ...entryDevices(view.entries)];
	const label = deviceLabels(enrolled, known);
	const context: { target: typeof target; db: MemoryStore["db"] } = { target, db: store.db };
	return { context, space, view, label, enrolled, store, selfId: identity.localDeviceId };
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

/**
 * Devices whose entry is for a key or an ownership record that they no longer have. Writing such
 * an entry again, or removing it, is up to the person. An entry without an ownership record stays
 * good when the device gets one, as the coordinator admits it.
 */
function changedDevices({ entries, devices }: SpaceAudienceView) {
	const now = new Map(devices.map((device) => [device.deviceId, device]));
	const key = new Set<string>();
	const ownership = new Set<string>();
	for (const entry of entries) {
		if (entry.kind !== "device") continue;
		const device = now.get(entry.deviceId);
		if (!device) continue;
		if (device.keyFingerprint !== entry.keyFingerprint) key.add(entry.deviceId);
		else if (
			entry.ownershipBindingId !== null &&
			entry.ownershipBindingId !== device.ownershipBindingId
		)
			ownership.add(entry.deviceId);
	}
	return { key, ownership, all: new Set([...key, ...ownership]) };
}

export async function describeSpace(opened: OpenSpace) {
	const { view, label, selfId, store, enrolled, context, space } = opened;
	const { groupId } = space;
	const { entries } = view;
	const subjects = await readSubjects(store, context.target, { groupId, entries, enrolled });
	const unreviewed = new Set((view.needsReview ?? []).map(({ deviceId }) => deviceId));
	const chosen = new Set(entryDevices(view.entries));
	const changed = changedDevices(view);
	const active = view.members.filter((member) => member.status === "active" && member.current);
	const withAccess = new Set(active.map((member) => member.deviceId));
	const ended = view.members.filter((member) => member.status === "revoked");
	const lost = new Set(ended.map((member) => member.deviceId));
	// A device with an entry is listed even when it left the group, so that it can be removed.
	const ids = new Set([...view.devices.map((device) => device.deviceId), ...chosen]);
	const enabled = new Map(view.devices.map((device) => [device.deviceId, device.enabled]));
	const devices = [...ids].map((deviceId) => ({
		deviceId,
		...label(deviceId),
		thisDevice: deviceId === selfId,
		enabled: enabled.get(deviceId) ?? false,
		selected: chosen.has(deviceId) && !changed.all.has(deviceId),
		keyChanged: changed.key.has(deviceId),
		ownershipChanged: changed.ownership.has(deviceId),
		hasAccess: withAccess.has(deviceId),
		/** It had access before, and gets it again only when an admin adds it back. */
		lostAccess: lost.has(deviceId),
		/** The next change would end its access, because nobody has reviewed it in its Team. */
		needsReview: unreviewed.has(deviceId),
	}));
	devices.sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
	return {
		revision: view.revision,
		inventory: inventoryOf(view),
		devices,
		...subjects,
	};
}

interface Edit {
	readonly revision: number;
	readonly inventory: string;
	readonly deviceIds: ReadonlySet<string>;
	/** Chosen devices that are listed already and lost access. The others stay without it. */
	readonly addBack: ReadonlySet<string>;
	/** Devices to take out that have an outdated entry, or none and need a review in their Team. */
	readonly removeOldEntries: ReadonlySet<string>;
	/** Chosen devices whose direct access stays next to a new Team or person that covers them. */
	readonly keepDirect: readonly string[];
	/** The Teams and people to share with. Null keeps those that are listed. */
	readonly teamIds: ReadonlySet<string> | null;
	readonly identityIds: ReadonlySet<string> | null;
}

const isIdList = (ids: unknown): ids is string[] =>
	Array.isArray(ids) &&
	ids.length <= MAX_CHOSEN &&
	ids.every((id) => typeof id === "string" && id !== "");

export function editFrom(body: Record<string, unknown> | null): Edit {
	const revision = body?.revision;
	const ids = body?.deviceIds;
	const inventory = body?.inventory;
	const back = body?.addBack ?? [];
	const old = body?.removeOldEntries ?? [];
	const keepDirect = body?.keepDirect ?? [];
	const teams = body?.teamIds ?? null;
	const people = body?.identityIds ?? null;
	if (
		typeof inventory !== "string" ||
		!Number.isSafeInteger(revision) ||
		(revision as number) < 0 ||
		!isIdList(ids) ||
		!isIdList(back) ||
		!isIdList(old) ||
		!isIdList(keepDirect) ||
		!(teams === null || isIdList(teams)) ||
		!(people === null || isIdList(people))
	)
		throw new Refused("invalid_input");
	return {
		revision: revision as number,
		inventory,
		deviceIds: new Set(ids),
		addBack: new Set(back),
		removeOldEntries: new Set(old),
		keepDirect,
		teamIds: teams && new Set(teams),
		identityIds: people && new Set(people),
	};
}

/** What to add and take out so that exactly the chosen ones are listed. */
function difference(chosen: ReadonlySet<string> | null, listed: readonly string[]) {
	if (!chosen) return { add: [], remove: [] };
	return {
		add: [...chosen].filter((id) => !listed.includes(id)),
		remove: listed.filter((id) => !chosen.has(id)),
	};
}

/**
 * Which devices get a new entry and which lose theirs. A selected device keeps its entry as stored
 * unless its key or ownership record changed, and then gets one for what it has now. The
 * coordinator takes no such outdated entry, so dropping one is the person's choice and is never
 * implied.
 *
 * Saving a Space without a change gives access to devices that wait for it, such as a person's new
 * one. So when nothing else changes, the listed Teams and people are named again, and every device
 * keeps its entry as stored.
 */
function changeFor({ space, view }: OpenSpace, edit: Edit): SpaceAccessChange {
	if (view.revision !== edit.revision || inventoryOf(view) !== edit.inventory)
		throw new Refused("changed");
	const { deviceIds, addBack, removeOldEntries } = edit;
	const changed = changedDevices(view).all;
	if ([...changed].some((id) => !deviceIds.has(id) && !removeOldEntries.has(id)))
		throw new Refused("key_choice_needed");
	const current = new Set(entryDevices(view.entries));
	const enrolled = new Set(view.devices.map((device) => device.deviceId));
	if ([...deviceIds].some((id) => !enrolled.has(id) && !current.has(id)))
		throw new Refused("device_unknown");
	const listed = { teams: entryTeams(view.entries), people: entryPeople(view.entries) };
	const teams = difference(edit.teamIds, listed.teams);
	const people = difference(edit.identityIds, listed.people);
	// Has access through a Team or a person. The review refuses one that would keep it.
	const takenOut = [...removeOldEntries].filter((id) => !current.has(id));
	const change = {
		...space,
		// One with a good entry is named only to give it access again.
		addDeviceIds: [...deviceIds].filter(
			(id) => !current.has(id) || changed.has(id) || addBack.has(id),
		),
		removeDeviceIds: [...[...current].filter((id) => !deviceIds.has(id)), ...takenOut],
		addTeamIds: teams.add,
		removeTeamIds: teams.remove,
		addIdentityIds: people.add,
		removeIdentityIds: people.remove,
	};
	const { groupId: _group, scopeId: _scope, ...lists } = change;
	if (Object.values(lists).some((ids) => ids.length > 0))
		return { ...change, keepOwnDeviceIds: edit.keepDirect };
	return {
		...change,
		keepOwnEntries: true,
		addTeamIds: listed.teams,
		addIdentityIds: listed.people,
	};
}

/**
 * The shared check reads the Space again. A new entry may only name the key and ownership record
 * that the person chose among.
 */
function sameDevices({ view }: OpenSpace, { edit }: SpaceAccessReview): boolean {
	const now = new Map(view.devices.map((device) => [device.deviceId, device]));
	const stored = new Set(view.entries.map((entry) => JSON.stringify(entry)));
	return edit.entries.every((entry) => {
		if (entry.kind !== "device" || stored.has(JSON.stringify(entry))) return true;
		const device = now.get(entry.deviceId);
		return (
			device?.keyFingerprint === entry.keyFingerprint &&
			device.ownershipBindingId === entry.ownershipBindingId
		);
	});
}

async function reviewEdit(opened: OpenSpace, edit: Edit) {
	const { context, store, label } = opened;
	const change = changeFor(opened, edit);
	const access = await reviewSpaceAccess(context, [change], { addsBack: true }).catch((error) => {
		if (!(error instanceof CoordinatorAccessEditError)) throw error;
		const detail = evidenceDetail(store, error, label);
		throw detail ? new Refused("refused", { detail }) : error;
	});
	const [space] = access.spaces;
	if (!space || space.edit.revision !== edit.revision || !sameDevices(opened, space))
		throw new Refused("changed");
	return { access, space };
}

/** Stands for the list of filed Projects that the person saw, or for not having seen one. */
const projectsDigestOf = ({ projects }: SpaceAccessReview) =>
	createHash("sha256").update(JSON.stringify(projects)).digest("hex");

/** The warnings that the dialog's own headings say, so it doesn't show them as well. */
const SAID_BY_HEADINGS: ReadonlySet<string> = new Set(["access_lost"]);

/**
 * Stands for what the coordinator would change, and for the added Teams. An older coordinator's own
 * digest doesn't cover those.
 */
const digestOf = ({ preview: change, addedTeams }: SpaceAccessReview) =>
	createHash("sha256")
		.update(JSON.stringify([change.digest, addedTeams]))
		.digest("hex");

export async function preview(opened: OpenSpace, edit: Edit) {
	const { access, space } = await reviewEdit(opened, edit);
	const change = space.preview;
	const returning = new Set(change.returning.map(({ deviceId }) => deviceId));
	const names = (ids: readonly string[]) =>
		ids.map(opened.label).sort((a, b) => a.name.localeCompare(b.name));
	return {
		revision: change.revision,
		digest: digestOf(space),
		/** Null from a coordinator that doesn't list them. */
		projects: space.projects?.map((project) => project.projectName) ?? null,
		projectsDigest: projectsDigestOf(space),
		gains: names(change.gains.filter((id) => !returning.has(id))),
		returning: describeReturning(opened.store, change.returning, opened.label),
		loses: names(change.loses),
		deniedForGood: names(change.deniedForGood),
		withoutAccess: names(change.withoutAccess),
		staysRemoved: names(change.staysRemoved),
		refusedHere: names(space.refusedHere.map((refused) => refused.deviceId)),
		...describeSharing(opened.store, space, opened.label),
		/** False when this device has no records, so it can't refuse anybody. */
		checkedHere: access.localCheck === "checked",
		warnings: change.warnings
			.filter((warning) => !SAID_BY_HEADINGS.has(warning.code))
			.map((warning) => warning.message),
		needsUpgradeConfirmation: change.needsUpgradeConfirmation,
		/** Null when the change takes nobody out, and from an older coordinator. */
		invitations: change.invitations ?? null,
	};
}

export async function commit(
	opened: OpenSpace,
	edit: Edit,
	body: Record<string, unknown>,
	options: {
		answerRequired?: boolean;
		/** Throws to stop the save for what the reviewed Project list says. */
		requireProjects?: (names: readonly string[] | null) => void;
	} = {},
) {
	const { digest, projectsDigest, adminDevicesUpgraded } = body;
	if (typeof digest !== "string" || !digest) throw new Refused("invalid_input");
	if (typeof projectsDigest !== "string") throw new Refused("invalid_input");
	const { access, space } = await reviewEdit(opened, edit);
	options.requireProjects?.(space.projects?.map((project) => project.projectName) ?? null);
	if (digestOf(space) !== digest) throw new Refused("changed");
	if (projectsDigestOf(space) !== projectsDigest) throw new Refused("projects_changed");
	const confirmation = { adminDevicesUpgraded: adminDevicesUpgraded === true };
	const [outcome] = await saveSpaceAccess(opened.context, access, confirmation, options);
	if (outcome?.state === "saved") {
		const keys = new Map(opened.view.devices.map((d) => [d.deviceId, d.keyFingerprint]));
		/** The devices that now get access, with the keys that the review showed. */
		const gained = new Map(space.preview.gains.map((id) => [id, keys.get(id) ?? ""]));
		const { invitations, withoutAnswer } = outcome;
		return { revision: edit.revision + 1, gained, invitations, withoutAnswer };
	}
	if (outcome?.state !== "not_saved") throw new Refused("unconfirmed");
	// The Space was read again and doesn't have the change, whatever the first answer left open.
	if (outcome.error instanceof CoordinatorAccessEditError && outcome.error.mayHaveApplied)
		throw new Refused("not_saved");
	throw outcome.error;
}

const spaceOf = (c: Context) => ({
	groupId: c.req.param("group_id") ?? "",
	scopeId: c.req.param("space_id") ?? "",
});

export function spaceAccessRoutes(getStore: StoreFactory, options: SpaceAccessRouteOptions = {}) {
	const app = new Hono();
	const coordinator = (work: AdminWork) => coordinatorFor(getStore, options, work);
	app.get(SPACE_ACCESS_PATH, (c) =>
		answer(c, async (work) => {
			const configured = coordinator(work);
			return configured ? listSpaces(configured) : { spaces: [] };
		}),
	);
	app.get(SPACE, (c) =>
		answer(c, async (work) => describeSpace(await openSpace(coordinator(work), spaceOf(c)))),
	);
	app.post(`${SPACE}/preview`, (c) =>
		answer(c, async (work) => {
			const edit = editFrom(await parseViewerJsonBody(c));
			return preview(await openSpace(coordinator(work), spaceOf(c)), edit);
		}),
	);
	app.post(`${SPACE}/commit`, (c) =>
		answer(c, async (work) => {
			const body = await parseViewerJsonBody(c);
			const edit = editFrom(body);
			const opened = await openSpace(coordinator(work), spaceOf(c));
			const saved = await commit(opened, edit, body ?? {});
			const { revision, invitations, withoutAnswer } = saved;
			return { revision, invitations, withoutAnswer };
		}),
	);
	return app;
}
