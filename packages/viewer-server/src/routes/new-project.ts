import { createHash, randomUUID } from "node:crypto";
import {
	type AdminWork,
	applyNewSpaceRecord,
	askWithin,
	coordinatorCreateScopeAction,
	coordinatorListScopesAction,
	coordinatorReadProjectSpaceAction,
	isRequestLimit,
	normalizedCoordinatorId,
	previewNewSpaceRecord,
	RemoteCoordinatorRequestError,
	type SavedSpaceAccess,
	type SentRecordWrites,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import { parseRemotes, withUncountedEvidence } from "./project-records.js";
import {
	answer,
	type Coordinator,
	commit,
	coordinatorFor,
	describeSpace,
	editFrom,
	groupState,
	openSpace,
	preview,
	type Refusal,
	Refused,
	type SpaceAccessRouteOptions,
} from "./space-access.js";
import { parseViewerJsonBody, type StoreFactory } from "./sync.js";

/*
 * Sharing a Project that has no record, in an adopted group. Its Space is created with no
 * members, the admin saves who has access, and only then is the Project recorded in the Space.
 *
 * The page holds only a setup ID. This server remembers which Space it made or found empty, the
 * revision it had then, and what the access save left there. A record goes to no other Space, and
 * to this one only while it is still as saved and no other Project's record names it. Access is
 * saved only with an empty list of filed Projects, which the coordinator checks as it saves. A setup
 * holds only for the coordinator and group it was made on. A restart forgets the setups. The next try makes
 * or finds an empty Space again.
 */

export const NEW_PROJECT_PATH = "/api/sync/new-project";
const SETUP = `${NEW_PROJECT_PATH}/:setup`;
const MAX_NAME = 256;
/** Spaces made for one Project that are no longer empty, before this gives up. */
const MAX_SPACES = 20;
const MAX_SETUPS = 50;

interface Setup {
	readonly projectName: string;
	readonly coordinatorId: string;
	readonly groupId: string;
	readonly scopeId: string;
	/** The revision of the Space while it was empty. The access save has to start from it. */
	readonly emptyRevision: number;
	saved?: SavedSpaceAccess;
	/** The record writes sent for this setup, to tell its own record from another. */
	readonly sent: SentRecordWrites;
}

interface Routes {
	readonly coordinator: (work: AdminWork) => Coordinator | null;
	readonly setups: Map<string, Setup>;
}

/** The one adopted group, as the record calls take it. */
async function adoptedGroup(coordinator: Coordinator | null) {
	if (!coordinator) throw new Refused("needs_admin_device");
	const [groupId, ...others] = coordinator.groups;
	if (!groupId || others.length > 0) throw new Refused("needs_one_group");
	const state = await groupState(coordinator, groupId);
	if (state !== "adopted") throw new Refused(state ? "group_not_adopted" : "unavailable");
	const { remoteUrl, adminSecret } = coordinator;
	return { coordinator, target: { remoteUrl, adminSecret, groupId } };
}

type Group = Awaited<ReturnType<typeof adoptedGroup>>;

async function readRecords({ coordinator, target }: Group, projectName: string) {
	try {
		return await askWithin(coordinator.work, () =>
			coordinatorReadProjectSpaceAction({ ...target, projectName }),
		);
	} catch (error) {
		// Only a coordinator without Project records answers 404 here.
		if (error instanceof RemoteCoordinatorRequestError && error.status === 404)
			throw new Refused("coordinator_outdated");
		throw error;
	}
}

type Records = Awaited<ReturnType<typeof readRecords>>["records"];

const listSpaces = ({ coordinator, target }: Group) =>
	askWithin(coordinator.work, () =>
		coordinatorListScopesAction({ ...target, includeInactive: true, requireList: true }),
	);

/** The Space of the record, with the Projects filed in it. */
async function existingSpace(group: Group, records: Records, scopeId: string) {
	const scope = (await listSpaces(group)).find((space) => space.scope_id === scopeId);
	const projects = records
		.filter((record) => record.scope_id === scopeId)
		.map((record) => record.project_name)
		.sort();
	const name = scope?.label || "Unnamed Space";
	const space = { groupId: group.target.groupId, spaceId: scopeId, name };
	return { existing: { space, projects } };
}

/** The same Project always asks for the same Space IDs, so a retry finds what it made. */
function spaceId(groupId: string, projectName: string, attempt: number): string {
	const digest = createHash("sha256")
		.update(JSON.stringify([groupId, projectName]))
		.digest("hex");
	const base = `project-${digest.slice(0, 24)}`;
	return attempt === 1 ? base : `${base}-${attempt}`;
}

async function createSpace(
	{ coordinator, target }: Group,
	scopeId: string,
	label: string,
): Promise<void> {
	const { groupId, remoteUrl, adminSecret } = target;
	try {
		// It has no members, and its ID is always the same, so it can be asked for again.
		await askWithin(coordinator.work, () =>
			coordinatorCreateScopeAction({
				groupId,
				scopeId,
				label,
				kind: "user",
				authorityType: "coordinator",
				status: "active",
				remoteUrl,
				adminSecret,
			}),
		);
	} catch (error) {
		if (isRequestLimit(error)) throw error;
		const refused =
			error instanceof RemoteCoordinatorRequestError && error.status >= 400 && error.status < 500;
		throw new Refused(refused ? "refused" : "create_unconfirmed");
	}
}

const openIn = ({ coordinator, target }: Group, scopeId: string) =>
	openSpace(coordinator, { groupId: target.groupId, scopeId });

const isEmpty = ({ view }: Awaited<ReturnType<typeof openIn>>) =>
	view.entries.length === 0 && view.members.length === 0;

async function newSpace(group: Group, scopeId: string, name: string) {
	await createSpace(group, scopeId, name);
	const opened = await openIn(group, scopeId).catch(() => {
		throw new Refused("created_unread");
	});
	if (!isEmpty(opened)) throw new Refused("changed");
	return { opened, scopeId, name, reused: false };
}

/** An empty Space made for this Project earlier, else a new one. */
async function emptySpace(group: Group, records: Records, projectName: string) {
	const spaces = await listSpaces(group);
	for (let attempt = 1; attempt <= MAX_SPACES; attempt += 1) {
		const scopeId = spaceId(group.target.groupId, projectName, attempt);
		const name = attempt === 1 ? projectName : `${projectName} (${attempt})`;
		const space = spaces.find((scope) => scope.scope_id === scopeId);
		if (!space) return newSpace(group, scopeId, name);
		if (space.status !== "active" || records.some((record) => record.scope_id === scopeId))
			continue;
		const opened = await openIn(group, scopeId);
		if (isEmpty(opened)) return { opened, scopeId, name: space.label, reused: true };
	}
	throw new Refused("no_free_space");
}

function remember({ setups }: Routes, setup: Setup): string {
	const id = randomUUID();
	setups.set(id, setup);
	const oldest = setups.keys().next().value;
	if (setups.size > MAX_SETUPS && oldest) setups.delete(oldest);
	return id;
}

async function start(routes: Routes, c: Context, work: AdminWork): Promise<object> {
	const body = await parseViewerJsonBody(c);
	const projectName = typeof body?.project_name === "string" ? body.project_name.trim() : "";
	if (!projectName || projectName.length > MAX_NAME) throw new Refused("invalid_input");
	const group = await adoptedGroup(routes.coordinator(work));
	const { records, accessRevisions } = await readRecords(group, projectName);
	const record = records.find((item) => item.project_name === projectName);
	if (record) return existingSpace(group, records, record.scope_id);
	if (!accessRevisions) throw new Refused("coordinator_outdated");
	const { opened, scopeId, name, reused } = await emptySpace(group, records, projectName);
	const access = await describeSpace(opened);
	const id = remember(routes, {
		projectName,
		...configuredTarget(group),
		scopeId,
		emptyRevision: access.revision,
		sent: new Map(),
	});
	const space = { groupId: group.target.groupId, spaceId: scopeId, name };
	return { setup: { id, name, reused, space }, access };
}

const configuredTarget = ({ target }: Group) => ({
	coordinatorId: normalizedCoordinatorId(target.remoteUrl) ?? target.remoteUrl,
	groupId: target.groupId,
});

const spaceTaken = (projectName: string, projects: readonly string[]) =>
	new Refused("space_taken", {
		detail: `A Project was added to this Space. Close this, then share ${projectName} again.`,
		projects,
	});

/**
 * Before access is saved, no record may name the Space, and a coordinator that doesn't list the
 * records gets no save. The coordinator checks the empty list again when it saves.
 */
const requireUnfiled = (projectName: string) => (filed: readonly string[] | null) => {
	if (!filed) throw new Refused("coordinator_outdated");
	if (filed.length > 0) throw spaceTaken(projectName, filed);
};

/**
 * Refuses when another Project's record names the setup's Space. The coordinator's record write
 * doesn't check that, so a record can still be added between this read and the write.
 */
async function requireOnlyProject(group: Group, { projectName, scopeId }: Setup): Promise<void> {
	const { records } = await readRecords(group, projectName);
	const others = records
		.filter((record) => record.scope_id === scopeId && record.project_name !== projectName)
		.map((record) => record.project_name)
		.sort();
	if (others.length > 0) throw spaceTaken(projectName, others);
}

/** The setup that the request names, while the coordinator and group are still its own. */
async function setupFor(routes: Routes, c: Context, work: AdminWork) {
	const setup = routes.setups.get(c.req.param("setup") ?? "");
	const group = await adoptedGroup(routes.coordinator(work));
	const { coordinatorId, groupId } = configuredTarget(group);
	if (!setup || setup.groupId !== groupId || setup.coordinatorId !== coordinatorId)
		throw new Refused("setup_expired");
	return { setup, group };
}

/** The Space of a setup that has no saved access yet, and the edit, which starts from empty. */
async function accessEdit(routes: Routes, c: Context, work: AdminWork) {
	const body = await parseViewerJsonBody(c);
	const edit = editFrom(body);
	const { setup, group } = await setupFor(routes, c, work);
	if (setup.saved || edit.revision !== setup.emptyRevision) throw new Refused("changed");
	const opened = await openIn(group, setup.scopeId);
	return { setup, opened, edit, body: body ?? {} };
}

async function previewAccess(routes: Routes, c: Context, work: AdminWork): Promise<object> {
	const { setup, opened, edit } = await accessEdit(routes, c, work);
	const reviewed = await preview(opened, edit);
	requireUnfiled(setup.projectName)(reviewed.projects);
	return reviewed;
}

async function saveAccess(routes: Routes, c: Context, work: AdminWork): Promise<object> {
	const { setup, opened, edit, body } = await accessEdit(routes, c, work);
	const { revision, gained } = await commit(opened, edit, body, {
		answerRequired: true,
		requireProjects: requireUnfiled(setup.projectName),
	}).catch((error) => {
		if (error instanceof Refused && error.refusal === "unconfirmed")
			throw new Refused("access_unconfirmed");
		throw error;
	});
	setup.saved = { revision, members: gained };
	return { revision };
}

interface Given {
	readonly store: StoreFactory;
	readonly work: AdminWork;
}

async function recordRequest(routes: Routes, c: Context, { store, work }: Given) {
	const body = await parseViewerJsonBody(c);
	const approvedRemotes = parseRemotes(body?.approved_remotes ?? []);
	if (!approvedRemotes) throw new Refused("invalid_remote");
	const { setup, group } = await setupFor(routes, c, work);
	const { projectName, scopeId, saved, sent } = setup;
	if (!saved) throw new Refused("access_not_saved");
	await requireOnlyProject(group, setup);
	const proposal = { projectName, scopeId, approvedRemotes };
	return { body, proposal, saved, sent, target: { ...group.target, work }, store: store() };
}

const RECORD_REFUSALS = {
	conflict: "record_conflict",
	older_clients: "older_clients",
	recipients_changed: "recipients_changed",
	recipients_unverified: "recipients_unverified",
	coordinator_outdated: "coordinator_outdated",
	destination_changed: "destination_changed",
	update_required: "update_required",
	unconfirmed: "record_unconfirmed",
} as const satisfies Record<string, Refusal>;

/**
 * The record calls fail with the coordinator's own errors. A Space that is gone and another
 * refusal wrote nothing, and say so. Anything else is left to `answer`.
 */
function recordFailure(error: unknown): never {
	if ((error as Error | null)?.message === "project_space_scope_not_found")
		throw new Refused("space_not_found");
	if (isRequestLimit(error) || !(error instanceof RemoteCoordinatorRequestError)) throw error;
	if (error.code === "project_space_scope_not_found") throw new Refused("space_not_found");
	throw error.status >= 400 && error.status < 500 ? new Refused("refused") : error;
}

/** The record is there from an earlier write, without the remotes that this request names. */
const recordedEarlier = ({ savedRemotes }: { savedRemotes: string[] }) => ({
	result: "recorded_earlier",
	approved_remotes: savedRemotes,
});

async function previewRecord(routes: Routes, c: Context, given: Given): Promise<object> {
	const request = await recordRequest(routes, c, given);
	const { proposal, saved, sent, target } = request;
	// Safe to repeat: it writes nothing new, and asks about an earlier write with that write's ID.
	const result = await given.work
		.send(() =>
			previewNewSpaceRecord(request.store.db, target, proposal, {
				saved,
				sent,
				readContext: () => request.store.ownershipFilterContext(),
			}),
		)
		.catch(recordFailure);
	if (result === "recorded") return { result };
	if (typeof result === "string") throw new Refused(RECORD_REFUSALS[result]);
	if ("savedRemotes" in result) return recordedEarlier(result);
	return { preview: withUncountedEvidence(result, request.store) };
}

async function writeNewRecord(routes: Routes, c: Context, given: Given): Promise<object> {
	const request = await recordRequest(routes, c, given);
	const { body, proposal, saved, sent, target } = request;
	const reviewDigest = body?.review_digest;
	if (typeof reviewDigest !== "string" || !reviewDigest) throw new Refused("invalid_input");
	const result = await applyNewSpaceRecord(request.store.db, target, proposal, {
		saved,
		sent,
		reviewDigest,
	}).catch(recordFailure);
	if (result === "recorded") return { result };
	if (typeof result === "object") return recordedEarlier(result);
	// Only a record that this setup wrote counts, so an unchanged one is somebody else's.
	throw new Refused(RECORD_REFUSALS[result === "unchanged" ? "conflict" : result]);
}

export function newProjectRoutes(getStore: StoreFactory, options: SpaceAccessRouteOptions = {}) {
	const app = new Hono();
	const routes: Routes = {
		coordinator: (work) => coordinatorFor(getStore, options, work),
		setups: new Map(),
	};
	app.post(NEW_PROJECT_PATH, (c) => answer(c, (work) => start(routes, c, work)));
	app.post(`${SETUP}/preview`, (c) => answer(c, (work) => previewAccess(routes, c, work)));
	app.post(`${SETUP}/access`, (c) => answer(c, (work) => saveAccess(routes, c, work)));
	app.post(`${SETUP}/record/preview`, (c) =>
		answer(c, (work) => previewRecord(routes, c, { store: getStore, work })),
	);
	app.post(`${SETUP}/record`, (c) =>
		answer(c, (work) => writeNewRecord(routes, c, { store: getStore, work })),
	);
	return app;
}
