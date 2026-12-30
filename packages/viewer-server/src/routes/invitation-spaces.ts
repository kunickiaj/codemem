import {
	CoordinatorAccessEditError,
	coordinatorListProjectSpacesAction,
	coordinatorListScopesAction,
	coordinatorReadTeamGroupBindingsAction,
	coordinatorReadTeamRosterAction,
	type MemoryStore,
	type readCoordinatorSyncConfig,
	readGroupAccessForInvitations,
} from "@codemem/core";
import { daemonSigningIdentity } from "./team-setup.js";

/*
 * What a Team invitation's review says about the Spaces shared with the Team, as the coordinator
 * lists them. It is only shown: neither the invitation nor its reviewed digest depends on it.
 */

export interface InvitationSpace {
	space_id: string;
	name: string;
	/** The Projects filed in the Space, by name. */
	projects: string[];
}

export interface TeamInvitationAccess {
	/** The coordinator manages access in the group, so an admin gives it after acceptance. */
	admin_adds_access: boolean;
	/** Left out where the coordinator doesn't manage access. Null when the list can't be read. */
	team_spaces?: InvitationSpace[] | null;
}

interface Question {
	readonly remoteUrl: string;
	readonly adminSecret: string;
	readonly groupId: string;
	readonly teamId: string;
}

const named = (value: unknown): value is string => typeof value === "string" && value !== "";

/** The Spaces that name the Team, or none for a Team that the coordinator doesn't know yet. */
async function spacesOfTeam(store: MemoryStore, question: Question): Promise<readonly string[]> {
	const { remoteUrl, adminSecret, groupId, teamId } = question;
	const identity = daemonSigningIdentity(store);
	if (!identity) throw new Error("no_device_key");
	const { localDeviceId: deviceId, keysDir } = identity;
	const target = { remoteUrl, adminSecret, device: { deviceId, dbPath: store.dbPath, keysDir } };
	try {
		return (await coordinatorReadTeamRosterAction(target, { groupId, teamId })).scopeIds;
	} catch (error) {
		if (!(error instanceof CoordinatorAccessEditError) || error.code !== "team_not_found")
			throw error;
		// A Team in another group is reported the same way, and can have Spaces there.
		const [binding] = await coordinatorReadTeamGroupBindingsAction({
			remoteUrl,
			adminSecret,
			teamIds: [teamId],
		});
		if (binding?.state !== "unbound") throw error;
		return [];
	}
}

/** Throws unless the coordinator's answers are complete, so that no short list is shown. */
async function readSpaces(store: MemoryStore, question: Question): Promise<InvitationSpace[]> {
	const { remoteUrl, adminSecret, groupId } = question;
	const target = { remoteUrl, adminSecret, groupId };
	const [scopeIds, scopes, records] = await Promise.all([
		spacesOfTeam(store, question),
		coordinatorListScopesAction({ ...target, includeInactive: true, requireList: true }),
		coordinatorListProjectSpacesAction(target),
	]);
	if (!records.every((record) => named(record?.project_name) && named(record.scope_id)))
		throw new Error("coordinator_response_invalid");
	const listed = new Map(scopes.map((scope) => [scope.scope_id, scope]));
	const spaces = scopeIds.flatMap((scopeId) => {
		const scope = listed.get(scopeId);
		if (!scope || !named(scope.status)) throw new Error("coordinator_response_invalid");
		// Nobody has access through a Space that isn't active, such as an archived one.
		if (scope.status !== "active") return [];
		const projects = records
			.filter((record) => record.scope_id === scopeId)
			.map((record) => record.project_name);
		return [{ space_id: scopeId, name: scope.label || "Unnamed Space", projects }];
	});
	return spaces.sort(
		(a, b) => a.name.localeCompare(b.name) || a.space_id.localeCompare(b.space_id),
	);
}

export async function teamInvitationAccess(
	store: MemoryStore,
	config: ReturnType<typeof readCoordinatorSyncConfig>,
	{ groupId, teamId }: Pick<Question, "groupId" | "teamId">,
): Promise<TeamInvitationAccess> {
	const remoteUrl = config.syncCoordinatorUrl.trim();
	const adminSecret = config.syncCoordinatorAdminSecret.trim();
	const group = { coordinatorUrl: remoteUrl, adminSecret, groupId };
	const state = await readGroupAccessForInvitations(store.db, group);
	// Without an answer, the Team may have Spaces that the review can't name.
	if (state === null) return { admin_adds_access: false, team_spaces: null };
	if (state !== "adopted") return { admin_adds_access: false };
	const question = { remoteUrl, adminSecret, groupId, teamId };
	const spaces = await readSpaces(store, question).catch(() => null);
	return { admin_adds_access: true, team_spaces: spaces };
}
