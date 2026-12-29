import { createHash } from "node:crypto";
import {
	CoordinatorAccessEditError,
	coordinatorListDevicesAction,
	coordinatorListScopesAction,
	coordinatorReadTeamGroupBindingsAction,
	coordinatorReadTeamRosterAction,
	endsForGood,
	isStrictRecipientPolicyId,
	isTeamMemberRemoved,
	lacksTeamMember,
	listTeamReviewDevices,
	type MemoryStore,
	readTeamDevices,
	refreshDueTeamRosters,
	reviewTeamDeviceChoices,
	saveTeamDeviceChoices,
	serializeRecipientPolicyTeamMutation,
	TeamChoiceError,
	type TeamChoiceProblem,
	type TeamChoiceReview,
	type TeamDeviceChoice,
	takeOutExcludedEntries,
} from "@codemem/core";
import { Hono } from "hono";
import {
	answer,
	type Coordinator,
	coordinatorFor,
	deviceLabels,
	groupState,
	Refused,
	type SpaceAccessRouteOptions,
} from "./space-access.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";
import { daemonSigningIdentity } from "./team-setup.js";

/*
 * Which devices a Team includes, in a group whose Spaces the coordinator manages (an adopted
 * group). A change is previewed first. Saving reviews it again and takes the preview's digest,
 * which no longer matches once anything that the preview showed has changed.
 * The same two requests add a person to the Team, with `addIdentityId`.
 */

export const TEAM_ACCESS_PATH = "/api/sync/team-access";
const ONE = `${TEAM_ACCESS_PATH}/:team_id`;
const MAX_CHOICES = 500;

const PROBLEMS: Record<TeamChoiceProblem, string> = {
	team_without_roster:
		"The coordinator has no member list for this Team, so its devices can't be chosen here.",
	device_changed: "This Team changed while you were reviewing it. Review it again.",
	missing_review:
		"Nothing was saved. A device would lose access only because the Team hasn't reviewed it.",
	decisions_mismatch: "This Team changed while you were reviewing it. Review it again.",
	device_chosen_twice: "The request to change this Team is incomplete.",
	device_not_in_team: "This device no longer belongs to a person in the Team. Reload the page.",
	device_refused_here: "This device refuses to give one of these devices access.",
	upgrade_confirmation_required:
		"Confirm that every admin device runs codemem 0.55 or newer, then save again.",
	person_removed: "This person was removed from the Team and can't be added again.",
};

const OUTDATED_INCLUSION =
	"Nothing was saved. A Team that a Space is shared with includes a device under an old key or owner. Include or exclude that device in the Team first.";

const PERSON_UNKNOWN =
	"The coordinator doesn't know this person yet. Their device has to sign in first.";

/** What the coordinator says about a person who can't be added. */
function personRefusal({ code, problem }: CoordinatorAccessEditError): string | null {
	if (code === "member_removed") return PROBLEMS.person_removed;
	return problem === "identity_unknown" ? PERSON_UNKNOWN : null;
}

/** Says what stopped a change, in the form that the Space access routes answer with. */
function translated(error: unknown): unknown {
	if (error instanceof TeamChoiceError)
		return new Refused("refused", { detail: PROBLEMS[error.code] });
	if (!(error instanceof CoordinatorAccessEditError) || error.mayHaveApplied) return error;
	const detail =
		error.problem === "team_choice_changed" ? OUTDATED_INCLUSION : personRefusal(error);
	return detail ? new Refused("refused", { detail }) : error;
}

const translating = async <T>(run: () => Promise<T>): Promise<T> => {
	try {
		return await run();
	} catch (error) {
		throw translated(error);
	}
};

/** The adopted group that the coordinator connects the Team to, or null when there is none. */
async function managedGroup(coordinator: Coordinator, teamId: string): Promise<string | null> {
	const states = await Promise.all(
		coordinator.groups.map(async (groupId) => ({
			groupId,
			state: await groupState(coordinator, groupId),
		})),
	);
	const adopted = states.filter(({ state }) => state === "adopted").map(({ groupId }) => groupId);
	if (adopted.length === 0) return null;
	const { remoteUrl, adminSecret } = coordinator;
	const [binding] = await coordinatorReadTeamGroupBindingsAction({
		remoteUrl,
		adminSecret,
		teamIds: [teamId],
	});
	return binding?.state === "bound" && adopted.includes(binding.group_id) ? binding.group_id : null;
}

/** How this device asks the coordinator, or null when it has no key to sign with. */
function signedTarget({ store, remoteUrl, adminSecret }: Coordinator) {
	const identity = daemonSigningIdentity(store);
	if (!identity) return null;
	const { localDeviceId: deviceId, keysDir } = identity;
	return { remoteUrl, adminSecret, device: { deviceId, dbPath: store.dbPath, keysDir } };
}

async function openTeam(coordinator: Coordinator, teamId: string) {
	const groupId = await managedGroup(coordinator, teamId);
	if (!groupId) return null;
	const { store, remoteUrl, adminSecret } = coordinator;
	const target = signedTarget(coordinator);
	if (!target) throw new Refused("no_device_key");
	const admin = { remoteUrl, adminSecret, groupId };
	const enrolled = await coordinatorListDevicesAction({ ...admin, includeDisabled: true });
	return {
		context: { target, db: store.db },
		team: { groupId, teamId },
		admin,
		store,
		label: deviceLabels(
			enrolled,
			enrolled.map((row) => row.device_id),
		),
	};
}

type OpenTeam = NonNullable<Awaited<ReturnType<typeof openTeam>>>;

const PEOPLE_SQL = `SELECT actor_id AS identityId, display_name AS name FROM actors
	WHERE status = 'active' AND merged_into_actor_id IS NULL`;

interface KnownPerson {
	identityId: string;
	name: string;
}

const knownPeople = (store: MemoryStore) => store.db.prepare(PEOPLE_SQL).all() as KnownPerson[];

/**
 * The people this device knows whom the Team can still take: those who aren't on the
 * coordinator's list, those whom this device hasn't recorded, and the removed or not yet
 * signed in, who are listed to say why they can't be added.
 */
async function peopleToAdd({ context, team, store }: OpenTeam) {
	const view = await coordinatorReadTeamRosterAction(context.target, team);
	const onRoster = new Set(view.contents?.memberIdentityIds);
	const removedThere = new Set(view.removedIdentityIds);
	// The coordinator takes a person only once one of their devices has an ownership record.
	const signedIn = new Set(
		view.devices.flatMap(({ identityId, ownershipBindingId }) =>
			identityId && ownershipBindingId ? [identityId] : [],
		),
	);
	const stateOf = (identityId: string) => {
		if (removedThere.has(identityId) || isTeamMemberRemoved(store.db, team.teamId, identityId))
			return "removed" as const;
		if (!onRoster.has(identityId))
			return signedIn.has(identityId) ? ("can_add" as const) : ("not_signed_in" as const);
		return lacksTeamMember(store.db, team.teamId, identityId) ? ("not_recorded" as const) : null;
	};
	return knownPeople(store)
		.flatMap(({ identityId, name }) => {
			const state = stateOf(identityId);
			return state ? [{ identityId, name: name.trim() || "Unnamed person", state }] : [];
		})
		.sort((a, b) => a.name.localeCompare(b.name) || a.identityId.localeCompare(b.identityId));
}

function personName(store: MemoryStore, identityId: string): string {
	const name = store.db
		.prepare("SELECT display_name FROM actors WHERE actor_id = ?")
		.pluck()
		.get(identityId) as string | undefined;
	return name?.trim() || "Unnamed person";
}

/** The devices whose choice differs in this device's own review of the Team, when it has one. */
function unrecordedHere(
	store: MemoryStore,
	teamId: string,
	devices: Awaited<ReturnType<typeof readTeamDevices>>["devices"],
): ReadonlySet<string> {
	const listing = listTeamReviewDevices(store.db, teamId);
	if (listing.state !== "listed") return new Set();
	const differs = ({ deviceId, state }: (typeof devices)[number]) => {
		const here = listing.devices.find((row) => row.deviceId === deviceId);
		return here !== undefined && !here.leftOutByRecovery && here.decision !== state;
	};
	return new Set(devices.filter(differs).map(({ deviceId }) => deviceId));
}

async function describeTeam(opened: OpenTeam) {
	const { context, team, store, label } = opened;
	const listed = await readTeamDevices(context, team);
	const unrecorded = unrecordedHere(store, team.teamId, listed.devices);
	const devices = listed.devices.map(({ deviceId, identityId, enabled, state }) => ({
		deviceId,
		...label(deviceId),
		person: personName(store, identityId),
		enabled,
		state,
		recordedHere: !unrecorded.has(deviceId),
	}));
	devices.sort((a, b) => a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
	return {
		managed: true,
		takesReviewedOnly: listed.deviceMode === "reviewed_allowlist",
		devices,
		people: await peopleToAdd(opened),
		withoutOwner: listed.withoutOwner.map(label),
	};
}

const isChoice = (value: unknown): value is TeamDeviceChoice => {
	const choice = value as Partial<TeamDeviceChoice> | null;
	return (
		typeof choice?.deviceId === "string" &&
		choice.deviceId !== "" &&
		(choice.decision === "included" || choice.decision === "excluded")
	);
};

interface Change {
	readonly choices: TeamDeviceChoice[];
	/** A person to add to the Team in the same save. */
	readonly addIdentityId?: string;
}

function personFrom(body: Record<string, unknown> | null): string | undefined {
	const id = body?.addIdentityId;
	if (id === undefined) return undefined;
	if (typeof id !== "string" || !isStrictRecipientPolicyId(id)) throw new Refused("invalid_input");
	return id;
}

function changeFrom(body: Record<string, unknown> | null): Change {
	const addIdentityId = personFrom(body);
	const choices = body?.choices;
	if (!Array.isArray(choices) || choices.length > MAX_CHOICES) throw new Refused("invalid_input");
	if (choices.length === 0 && !addIdentityId) throw new Refused("invalid_input");
	if (!choices.every(isChoice)) throw new Refused("invalid_input");
	// Adding a person only ever includes devices.
	if (addIdentityId && choices.some(({ decision }) => decision !== "included"))
		throw new Refused("invalid_input");
	return {
		choices: choices.map(({ deviceId, decision }) => ({ deviceId, decision })),
		addIdentityId,
	};
}

/** The person that the change adds, as this device knows them. */
function joiningPerson({ store }: OpenTeam, identityId: string) {
	const known = knownPeople(store).find((person) => person.identityId === identityId);
	if (!known)
		throw new Refused("refused", {
			detail: "This device no longer has a record of this person. Reload the page.",
		});
	return { identityId, name: known.name.trim() || "Unnamed person" };
}

async function reviewChange(opened: OpenTeam, { choices, addIdentityId }: Change) {
	const person = addIdentityId ? joiningPerson(opened, addIdentityId) : null;
	const review = await reviewTeamDeviceChoices(opened.context, opened.team, choices, {
		addIdentityId,
	});
	return { review, person };
}

/**
 * A device that signed in since the review may get access that nobody was shown, so this reads
 * the person's devices once more, right before the save.
 */
async function requireSameDevices(
	{ context, team }: OpenTeam,
	{ addedIdentityId, addedDevices }: TeamChoiceReview,
) {
	if (!addedIdentityId) return;
	const view = await coordinatorReadTeamRosterAction(context.target, team);
	const now = view.devices
		.filter((device) => device.identityId === addedIdentityId)
		.sort((a, b) => a.deviceId.localeCompare(b.deviceId));
	const reviewed = addedDevices.map(({ isLeftOut, ...device }) => device);
	if (JSON.stringify(now) !== JSON.stringify(reviewed)) throw new Refused("changed");
}

/** Each of the person's devices, and what the Team gives it once they are added. */
function joiningDevices(
	opened: OpenTeam,
	{ addedDevices, waitingDeviceIds }: TeamChoiceReview,
	choices: readonly TeamDeviceChoice[],
) {
	const chosen = new Set(choices.map(({ deviceId }) => deviceId));
	const stateOf = ({ deviceId, ownershipBindingId, isLeftOut }: (typeof addedDevices)[number]) => {
		if (ownershipBindingId === null) return "no_owner" as const;
		if (chosen.has(deviceId)) return "chosen" as const;
		if (waitingDeviceIds.includes(deviceId)) return "waiting" as const;
		return isLeftOut ? ("left_out" as const) : ("included" as const);
	};
	return addedDevices.map((device) => ({
		deviceId: device.deviceId,
		...opened.label(device.deviceId),
		enabled: device.enabled,
		state: stateOf(device),
	}));
}

/** Stands for all that the preview showed, and for the roster revision that it was read at. */
const digestOf = (review: TeamChoiceReview) =>
	createHash("sha256")
		.update(
			JSON.stringify([
				review.addedIdentityId,
				review.recordsMember,
				review.waitingDeviceIds,
				review.addedDevices,
				review.roster?.preview.digest ?? null,
				review.roster?.preview.scopes ?? null,
				review.roster?.preview.projects ?? null,
				review.localReviews,
				review.localChanges,
				review.ownEntries,
				review.ownEntriesUnread,
				review.missingReviews,
				review.refusedHere,
			]),
		)
		.digest("hex");

async function spaceNames({ admin }: OpenTeam): Promise<(scopeId: string) => string> {
	const scopes = await coordinatorListScopesAction({ ...admin, requireList: true });
	const names = new Map(scopes.map((scope) => [scope.scope_id, scope.label]));
	return (scopeId) => names.get(scopeId) || "Unnamed Space";
}

/** What one Space's part of the roster change does. */
function spaceChanges(opened: OpenTeam, review: TeamChoiceReview, name: (id: string) => string) {
	const { roster, refusedHere } = review;
	const labels = (ids: readonly string[]) => ids.map(opened.label);
	return (roster?.preview.scopes ?? []).map((space) => {
		/** Lost because of a Team only, which an admin can still undo. */
		const canReturn = (deviceId: string) => {
			const losses = space.lostAccess.filter((loss) => loss.deviceId === deviceId);
			return losses.length > 0 && losses.every(({ permanent }) => !permanent);
		};
		const projects = roster?.preview.projects?.find(({ scopeId }) => scopeId === space.scopeId);
		return {
			spaceId: space.scopeId,
			name: name(space.scopeId),
			gains: labels(space.gains),
			loses: labels(space.loses.filter((id) => !canReturn(id))),
			losesForNow: labels(space.loses.filter(canReturn)),
			staysRemoved: labels(space.staysRemoved),
			refusedHere: labels(
				refusedHere
					.filter(({ scopeId }) => scopeId === space.scopeId)
					.map(({ deviceId }) => deviceId),
			),
			projects: projects?.projects.map((project) => project.projectName) ?? null,
		};
	});
}

/** Whether the device has access to the Space once its own entry there is gone. */
function accessWithout(
	space: TeamChoiceReview["ownEntries"][number]["entries"]["spaces"][number],
	deviceId: string,
	{ roster }: TeamChoiceReview,
): "loses" | "keeps" | "depends" {
	if (space.loses.includes(deviceId)) return "loses";
	// The removal was previewed before the Team change, so a Space naming the Team can't tell yet.
	const names = roster?.preview.scopes.some(({ scopeId }) => scopeId === space.scopeId);
	return names ? "depends" : "keeps";
}

/** The entries of its own that keep a left-out device in a Space. */
function ownEntries(opened: OpenTeam, review: TeamChoiceReview) {
	const spaces = review.ownEntries.flatMap(({ entries }) => entries.spaces);
	return spaces.flatMap((space) =>
		space.devices.map(({ deviceId, otherOwners }) => ({
			spaceId: space.scopeId,
			spaceName: space.label || "Unnamed Space",
			deviceId,
			device: opened.label(deviceId),
			/** Another record names them as the owner, so it may not be this person's device. */
			otherOwners: otherOwners.map((owner) => owner.displayName),
			/** Taken out unless the admin says otherwise. */
			suggested: space.holdsTeamProjects && otherOwners.length === 0,
			endsForGood: endsForGood(space, review.roster).map(opened.label),
			access: accessWithout(space, deviceId, review),
			/** Other devices that get or lose access when it is taken out. */
			alsoGains: space.gains.map(opened.label),
			alsoLoses: space.loses
				.filter((id) => !space.devices.some((own) => own.deviceId === id))
				.map(opened.label),
			projects: space.projects?.map((project) => project.projectName) ?? null,
		})),
	);
}

async function preview(opened: OpenTeam, change: Change) {
	const { review, person } = await reviewChange(opened, change);
	const name = await spaceNames(opened);
	/** Whether saving changes the Team's choices or people, whatever happens to own entries. */
	const changesTeam =
		review.roster !== null || review.localReviews.length > 0 || review.recordsMember;
	return {
		digest: digestOf(review),
		nothingToSave: !changesTeam && review.ownEntries.length === 0,
		changesTeam,
		person: person && {
			name: person.name,
			devices: joiningDevices(opened, review, change.choices),
		},
		spaces: spaceChanges(opened, review, name),
		onThisDevice: review.localChanges.map(({ deviceId, scopeId, now }) => ({
			device: opened.label(deviceId),
			space: name(scopeId),
			now,
		})),
		ownEntries: ownEntries(opened, review),
		/** These keep access through their own entries until the same change is reviewed again. */
		ownEntriesUnread: review.ownEntriesUnread.map(opened.label),
		/** Nothing is saved while one of these would lose access for want of a review. */
		missingReviews: review.missingReviews.map(({ deviceId, scopeId }) => ({
			deviceId,
			device: opened.label(deviceId),
			space: name(scopeId),
		})),
		refusedHere: review.refusedHere.map(({ deviceId }) => opened.label(deviceId)),
		checkedHere: review.localCheck === "checked",
		warnings: (review.roster?.preview.warnings ?? []).map((warning) => warning.message),
		needsUpgradeConfirmation: review.roster?.preview.needsUpgradeConfirmation ?? false,
	};
}

interface TakeOut {
	readonly spaceId: string;
	readonly deviceId: string;
}

function takeOutFrom(body: Record<string, unknown> | null): TakeOut[] {
	const rows = body?.takeOut ?? [];
	const isRow = (row: unknown) =>
		typeof (row as TakeOut | null)?.spaceId === "string" &&
		typeof (row as TakeOut | null)?.deviceId === "string";
	if (!Array.isArray(rows) || !rows.every(isRow)) throw new Refused("invalid_input");
	return rows as TakeOut[];
}

/** Every own entry that the review found, with what the admin chose for it. */
function decisionsFor(review: TeamChoiceReview, takeOut: readonly TakeOut[]) {
	const found = review.ownEntries.flatMap(({ entries }) =>
		entries.spaces.flatMap(({ scopeId, devices }) =>
			devices.map(({ deviceId }) => ({ scopeId, deviceId })),
		),
	);
	const isSame = (a: TakeOut, b: { scopeId: string; deviceId: string }) =>
		a.spaceId === b.scopeId && a.deviceId === b.deviceId;
	if (!takeOut.every((row) => found.some((entry) => isSame(row, entry))))
		throw new Refused("changed");
	return found.map((entry) => ({
		...entry,
		decision: takeOut.some((row) => isSame(row, entry)) ? ("take_out" as const) : ("keep" as const),
	}));
}

/** A refusal for lack of review is known to have written nothing. Anything else may have. */
function whyNothingSaved(
	decisions: ReturnType<typeof decisionsFor>,
	own: Awaited<ReturnType<typeof takeOutExcludedEntries>>,
) {
	const chosen = decisions.filter(({ decision }) => decision === "take_out").length;
	if (chosen === 0) return "not_saved";
	const remaining = own?.remaining ?? [];
	const isRefused =
		remaining.length >= chosen &&
		remaining.every(({ problem }) => problem === "device_needs_review");
	return isRefused ? "device_needs_review" : "unconfirmed";
}

async function commit(opened: OpenTeam, body: Record<string, unknown> | null) {
	const change = changeFrom(body);
	const takeOut = takeOutFrom(body);
	const { review, person } = await reviewChange(opened, change);
	if (body?.digest !== digestOf(review)) throw new Refused("changed");
	const decisions = decisionsFor(review, takeOut);
	await requireSameDevices(opened, review);
	const outcome = await saveTeamDeviceChoices(opened.context, review, {
		adminDevicesUpgraded: body.adminDevicesUpgraded === true,
	});
	if (outcome.state === "unknown") throw new Refused("unconfirmed");
	const own = await takeOutExcludedEntries(opened.context, review, decisions).catch(() => null);
	const hasOwn = decisions.some(({ decision }) => decision === "take_out");
	const isUnrecorded = (id: string) => outcome.unrecorded.includes(id);
	// It is called saved only when something was: the roster, this device's record, or an entry.
	const isRecorded =
		review.localReviews.some(({ deviceId }) => !isUnrecorded(deviceId)) ||
		(review.recordsMember && person !== null && !isUnrecorded(person.identityId));
	if (!review.roster && !isRecorded && !(hasOwn && own?.complete)) {
		// Only this device's record was to change. Another admin may have removed them since.
		if (person && review.recordsMember)
			throw new Refused("refused", {
				detail: `This device couldn't record ${person.name}. Reload the page to see who is in the Team.`,
			});
		throw new Refused(whyNothingSaved(decisions, own));
	}
	return {
		saved: true,
		/** False when an entry that the admin chose to take out is, or may be, still there. */
		ownEntriesDone: !hasOwn || own?.complete === true,
		/** A Space kept an entry because saving it would cut off a device that no Team reviewed. */
		ownEntriesNeedReview:
			own?.remaining.some(({ problem }) => problem === "device_needs_review") ?? false,
		ownEntriesUnread: review.ownEntriesUnread.map(opened.label),
		/** This device couldn't record the choice in its own review of the Team. */
		unrecorded: outcome.unrecorded.filter((id) => id !== person?.identityId).map(opened.label),
		/** The name of the added person, when this device couldn't record them in the Team. */
		unrecordedPerson: person && isUnrecorded(person.identityId) ? person.name : null,
	};
}

/** The service's turn: reads the Teams of the adopted groups again. It never throws. */
export async function refreshTeamRosterCopies(
	store: MemoryStore,
	options: SpaceAccessRouteOptions = {},
): Promise<void> {
	try {
		const coordinator = coordinatorFor(() => store, options);
		const target = coordinator && signedTarget(coordinator);
		if (target) await refreshDueTeamRosters({ target, db: store.db }, coordinator.groups);
	} catch {
		// Maintenance goes on. The next turn tries again.
	}
}

export function teamAccessRoutes(getStore: StoreFactory, options: SpaceAccessRouteOptions = {}) {
	const app = new Hono();
	/** The Team in its adopted group, or null when the coordinator doesn't manage it. */
	const open = async (teamId: string) => {
		if (!isStrictRecipientPolicyId(teamId)) throw new Refused("invalid_input");
		const coordinator = coordinatorFor(getStore, options);
		return coordinator ? openTeam(coordinator, teamId) : null;
	};
	const requireOpen = async (teamId: string) => {
		const opened = await open(teamId);
		if (!opened) throw new Refused("group_not_adopted");
		return opened;
	};
	app.get(ONE, (c) =>
		answer(c, () =>
			translating(async () => {
				const opened = await open(c.req.param("team_id"));
				return opened ? describeTeam(opened) : { managed: false };
			}),
		),
	);
	app.post(`${ONE}/preview`, (c) =>
		answer(c, () =>
			translating(async () => {
				const change = changeFrom(await parseViewerJsonBody(c));
				return preview(await requireOpen(c.req.param("team_id")), change);
			}),
		),
	);
	app.post(`${ONE}/commit`, (c) =>
		answer(c, () =>
			translating(async () => {
				const body = await parseViewerJsonBody(c);
				const opened = await requireOpen(c.req.param("team_id"));
				return serializeRecipientPolicyTeamMutation(opened.store.db, opened.team.teamId, () =>
					commit(opened, body),
				);
			}),
		),
	);
	return app;
}
