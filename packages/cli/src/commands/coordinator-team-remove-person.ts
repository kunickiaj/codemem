import * as p from "@clack/prompts";
import {
	commitTeamMemberRemoval,
	expandUserPath,
	listRemovableRosterMembers,
	MemoryStore,
	type OwnEntryDecision,
	previewTeamMemberRemoval,
	readCodememConfigFile,
	readCodememConfigFileAtPath,
	readCoordinatorSyncConfig,
	resolveDbPath,
	type TeamMemberRemovalCommitResult,
	type TeamMemberRemovalContext,
	type TeamMemberRemovalPreview,
	type TeamMemberRemovalRejection,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addConfigOption,
	addDbOption,
	addJsonOption,
	emitJsonError,
	resolveDbOpt,
} from "../shared-options.js";
import { plain } from "./access-names.js";
import {
	asExportError,
	coordinatorTarget,
	ExportError,
	type Options as ExportOptions,
	LIMITED,
} from "./coordinator-export-refusals.js";
import {
	deviceNames,
	disputedQuestion,
	emailInvitationsDone,
	emailInvitationsUnchecked,
	incompleteText,
	keptText,
	PROJECTS_UNCHECKED,
	personName,
	removalPreviewText,
	spaceName,
	stillListedText,
	teamAccessText,
} from "./team-removal-text.js";
import { waitingWork } from "./waiting-work.js";

interface Options extends ExportOptions {
	keepSpace?: string[];
	keysDir?: string;
}

interface Request {
	readonly store: MemoryStore;
	readonly person: { readonly teamId: string; readonly identityId: string };
	readonly context: TeamMemberRemovalContext;
	readonly options: Options;
}

const REFUSED: Record<TeamMemberRemovalRejection, string> = {
	invalid_input: "The coordinator doesn't accept these IDs.",
	team_not_found: "This device has no active Team with this ID.",
	team_not_linked: "This Team isn't connected to a coordinator group.",
	team_link_conflict: "This Team is connected to more than one coordinator group.",
	team_coordinator_not_configured:
		"This device's configuration doesn't name the Team's coordinator and group.",
	member_not_found: "This person isn't in the Team.",
	member_unknown_here:
		"This device has no record of this person in the Team, and the coordinator has no member list for it. Use the admin device that added them.",
	member_already_removed: "This person is already removed from the Team.",
	cannot_remove_yourself: "You can't remove yourself.",
	invitations_unavailable: "The coordinator couldn't list the Team's invitations.",
	removal_preview_stale: "Something changed since the preview. Nothing was changed. Run it again.",
	coordinator_unavailable:
		"The coordinator couldn't be reached, or it couldn't answer. Run it again to see the current state.",
	rate_limited: LIMITED,
};

const refused = (error: TeamMemberRemovalRejection) =>
	new ExportError(error, REFUSED[error], error === "invalid_input" ? 2 : 1);

const say = { output: process.stderr };

/** The admin stopped at a question. Every question comes before the first change. */
class Cancelled extends Error {}

async function confirmed(message: string, initialValue = false): Promise<boolean> {
	const answer = await p.confirm({ message, initialValue, output: process.stderr });
	if (p.isCancel(answer)) throw new Cancelled();
	return answer;
}

function removalContext(store: MemoryStore, options: Options): TeamMemberRemovalContext {
	const config = readCoordinatorSyncConfig(
		options.config ? readCodememConfigFileAtPath(options.config) : readCodememConfigFile(),
	);
	const keysDir = options.keysDir ?? (process.env.CODEMEM_KEYS_DIR?.trim() || undefined);
	return {
		coordinator: {
			...coordinatorTarget(options),
			groupIds: config.syncCoordinatorGroups,
			work: waitingWork(),
		},
		localIdentityId: store.actorId,
		localDeviceId: store.deviceId,
		signer: {
			dbPath: store.dbPath,
			...(keysDir ? { keysDir: expandUserPath(keysDir) } : {}),
		},
	};
}

/**
 * A Space with the Team's Projects is taken along. The admin is asked about every other one, and
 * about each device that may be somebody else's.
 */
async function decide(
	{ ownEntries, ...person }: TeamMemberRemovalPreview,
	keepSpaces: readonly string[],
): Promise<OwnEntryDecision[]> {
	const decisions: OwnEntryDecision[] = [];
	for (const space of ownEntries?.spaces ?? []) {
		const { scopeId, devices, holdsTeamProjects } = space;
		const isTaken =
			!keepSpaces.includes(scopeId) &&
			(holdsTeamProjects ||
				(await confirmed(
					`${spaceName(space)} has none of this Team's Projects. Remove direct access to it for ${personName(person)}'s devices (${deviceNames(devices)}) too?`,
				)));
		for (const device of devices) {
			const question = isTaken ? disputedQuestion(device, space) : null;
			const isOut = isTaken && (question === null || (await confirmed(question)));
			const { deviceId } = device;
			decisions.push({ scopeId, deviceId, decision: isOut ? "take_out" : "keep" });
		}
	}
	return decisions;
}

function requireKnownSpaces({ ownEntries }: TeamMemberRemovalPreview, keep: readonly string[]) {
	const known = new Set(ownEntries?.spaces.map(({ scopeId }) => scopeId));
	const unknown = keep.find((scopeId) => !known.has(scopeId));
	if (unknown)
		throw new ExportError(
			"usage_error",
			`This person's devices have no direct access to Space ${plain(unknown)}. Check --keep-space.`,
			2,
		);
}

type Recorded = Exclude<TeamMemberRemovalCommitResult, { state: "rejected" }>;

function reportEmailInvitations(
	{ emailInvitations }: Recorded,
	preview: TeamMemberRemovalPreview,
): void {
	if (!emailInvitations) return;
	if (!emailInvitations.checked) {
		p.log.warn(emailInvitationsUnchecked(personName(preview)), say);
		return;
	}
	const done = emailInvitationsDone(emailInvitations);
	if (done) p.log.info(done, say);
}

function report(result: Recorded, preview: TeamMemberRemovalPreview): void {
	const labels = new Map(preview.ownEntries?.spaces.map((space) => [space.scopeId, space.label]));
	const open = result.invitations.filter(({ result: state }) => state === "unknown");
	if (open.length > 0)
		p.log.warn(
			`These invitations may still work: ${open.map(({ inviteId }) => plain(inviteId)).join(", ")}. Revoke them in the Viewer.`,
			say,
		);
	const accepted = result.invitations.filter(({ result: state }) => state === "accepted");
	if (accepted.length > 0)
		p.log.warn("Somebody accepted an invitation meanwhile. Check the Team's members.", say);
	reportEmailInvitations(result, preview);
	if (!result.appliedHere)
		p.log.warn("This device applies the removal the next time it syncs.", say);
	const { ownEntries = null, teamAccess } = result;
	const kept = ownEntries?.kept ?? [];
	if (ownEntries && kept.length > 0) p.log.info(keptText(ownEntries, labels), say);
	const { stillListed = [] } = result;
	if (stillListed.length > 0) p.log.warn(stillListedText(stillListed, labels), say);
	if (teamAccess !== undefined) p.log.info(teamAccessText(teamAccess, kept, labels), say);
	if (result.state === "removed") {
		p.log.success(`${personName(preview)} is removed.`, say);
		return;
	}
	throw new ExportError(
		"removal_incomplete",
		`${personName(preview)} is removed from the Team, but ${incompleteText(ownEntries, labels)}\nRun this command again to finish the removal.`,
	);
}

async function remove(request: Request, preview: TeamMemberRemovalPreview): Promise<void> {
	const { store, person, context, options } = request;
	const ownEntryDecisions = await decide(preview, options.keepSpace ?? []);
	const invitations = preview.pendingInvitations.map(({ inviteId }) => inviteId);
	const isRevoking =
		invitations.length > 0 &&
		(await confirmed("Revoke the Team's unused invitation links too?", true));
	const count = ownEntryDecisions.filter(({ decision }) => decision === "take_out").length;
	const isEnding = count > 0 || (preview.teamAccess?.ended ?? 0) > 0;
	const ending = isEnding ? " and end their devices' access to these Spaces" : "";
	if (
		!(await confirmed(
			`Remove ${personName(preview)} from ${plain(preview.teamName)}${ending}? The removal from the Team can't be undone.`,
		))
	)
		return p.log.info("Nothing was changed.", say);
	const result = await commitTeamMemberRemoval(
		store.db,
		{
			...person,
			expectedDigest: preview.expectedDigest,
			revokeInvitationIds: isRevoking ? invitations : [],
			ownEntryDecisions,
			keepReview: preview.keepReview,
		},
		context,
	);
	if (result.state === "rejected") throw refused(result.error);
	report(result, preview);
}

const ids = (devices: readonly { readonly deviceId: string }[]) =>
	devices.map(({ deviceId }) => deviceId);

const teamAccessJson = (access: NonNullable<TeamMemberRemovalPreview["teamAccess"]>) => ({
	ended: access.ended,
	spaces: access.spaces.map(({ scopeId, ends, throughOthers }) => ({
		scope_id: scopeId,
		ends: ids(ends),
		through_other_teams: ids(throughOthers),
	})),
	other_teams_keep: access.otherTeamsKeep,
	lost: access.lost.map(({ scopeId, deviceId, problems }) => ({
		scope_id: scopeId,
		device_id: deviceId,
		problems,
	})),
	truncated: access.isTruncated,
	shared_directly_scope_ids: access.sharedDirectly.map(({ scopeId }) => scopeId),
});

/** Null when the coordinator says nothing about them. */
function emailInvitationsJson({ emailInvitations }: TeamMemberRemovalPreview) {
	if (!emailInvitations) return null;
	if (!emailInvitations.checked) return { checked: false };
	const { cancelled, spacesOpen } = emailInvitations;
	return { checked: true, cancelled, spaces_open: spacesOpen };
}

function previewJson(preview: TeamMemberRemovalPreview) {
	const { ownEntries, teamAccess } = preview;
	return {
		team_id: preview.teamId,
		identity_id: preview.identityId,
		removed: false,
		already_removed: preview.alreadyRemoved ?? false,
		device_ids: preview.devices.map(({ deviceId }) => deviceId),
		pending_invitation_ids: preview.pendingInvitations.map(({ inviteId }) => inviteId),
		own_entries: ownEntries
			? {
					spaces: ownEntries.spaces.map((space) => ({
						scope_id: space.scopeId,
						device_ids: space.devices.map(({ deviceId }) => deviceId),
						holds_team_projects: space.holdsTeamProjects,
						gains: space.gains,
						loses: space.loses,
						refused_here: space.refusedHere,
						projects:
							space.projects?.map(({ projectName, revision }) => ({
								project_name: projectName,
								revision,
							})) ?? null,
						other_owners: space.devices.flatMap(({ deviceId, otherOwners }) =>
							otherOwners.map(({ identityId }) => ({
								device_id: deviceId,
								identity_id: identityId,
							})),
						),
					})),
					without_owner: ownEntries.withoutOwner.map(({ deviceId, scopeIds }) => ({
						device_id: deviceId,
						scope_ids: scopeIds,
					})),
					archived_scope_ids: ownEntries.archivedSpaces.map(({ scopeId }) => scopeId),
				}
			: null,
		team_access: teamAccess ? teamAccessJson(teamAccess) : null,
		email_invitations: emailInvitationsJson(preview),
	};
}

/** Names who is in the Team, because this device may have no record of somebody's ID. */
async function notInTeam({ store, person, context }: Request): Promise<ExportError> {
	const error = refused("member_not_found");
	const listed = await listRemovableRosterMembers(store.db, person, context);
	if (listed.state !== "listed" || !listed.people?.length) return error;
	const people = listed.people.map(
		({ identityId, displayName }) => `  ${plain(identityId)}: ${plain(displayName)}`,
	);
	return new ExportError(
		error.code,
		[`${error.message} The coordinator's member list has:`, ...people].join("\n"),
	);
}

async function reviewAndRemove(request: Request): Promise<void> {
	const { store, person, context, options } = request;
	const preview = await previewTeamMemberRemoval(store.db, person, context);
	if (preview.state === "rejected" && preview.accessChecked && !options.json) {
		const done =
			"This person is already removed, and no Space names them or one of their known devices.";
		return p.log.success(done, say);
	}
	if (preview.state === "rejected")
		throw preview.error === "member_not_found" ? await notInTeam(request) : refused(preview.error);
	requireKnownSpaces(preview, options.keepSpace ?? []);
	if (options.json) return console.log(JSON.stringify(previewJson(preview), null, 2));
	console.log(removalPreviewText(preview));
	if (preview.ownEntries?.spaces.some(({ projects }) => projects === null))
		p.log.warn(PROJECTS_UNCHECKED, say);
	// The preview goes to stdout. The admin has to see it to confirm the removal.
	if (![process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY))
		return p.log.info(
			"This was a preview. Nothing was changed. Run it in a terminal to remove the person.",
			say,
		);
	await remove(request, preview);
}

async function removePerson(team: string, person: string, options: Options): Promise<void> {
	try {
		const ids = { teamId: team.trim(), identityId: person.trim() };
		if (!ids.teamId || !ids.identityId)
			throw new ExportError("usage_error", "Enter a Team ID and a person ID.", 2);
		// The store reads who this device's owner is from the config.
		if (options.config) process.env.CODEMEM_CONFIG = options.config;
		const store = new MemoryStore(resolveDbPath(resolveDbOpt(options)));
		try {
			const context = removalContext(store, options);
			await reviewAndRemove({ store, person: ids, context, options });
		} finally {
			store.close();
		}
	} catch (error) {
		if (error instanceof Cancelled) return p.log.info("Nothing was changed.", say);
		const { code, message, exitCode } = asExportError(error);
		if (options.json) return emitJsonError(code, message, exitCode);
		p.log.error(message, say);
		process.exitCode = exitCode;
	}
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function buildCoordinatorTeamRemovePersonCommand(): Command {
	const command = new Command("remove-person")
		.configureHelp(helpStyle)
		.description("Remove a person from a Team, and their devices from its Spaces")
		.argument("<team>", "Team ID")
		.argument("<person>", "person ID")
		.option("--keep-space <scope-id>", "keep their devices' direct access to this Space", collect)
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(removePerson);
}
