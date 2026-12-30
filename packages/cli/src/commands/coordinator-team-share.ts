import * as p from "@clack/prompts";
import {
	type AccessReview,
	askWithin,
	CoordinatorAccessEditError,
	connect,
	coordinatorListScopesAction,
	coordinatorReadSpaceAudienceAction,
	isRequestLimit,
	resolveDbPath,
	reviewSpaceAccess,
	SpaceAccessChangeError,
	type SpaceAccessContext,
	type SpaceAccessReview,
	type SpaceSaveOutcome,
	saveSpaceAccess,
	shownCoordinatorUrl,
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
import { nameWithId, plain, readAccessNames } from "./access-names.js";
import {
	accessError,
	confirmed,
	evidenceText,
	note,
	reviewJson,
	type SpaceOptions,
	signingDevice,
} from "./coordinator-domain-access.js";
import { coordinatorTarget, ExportError } from "./coordinator-export-refusals.js";
import { teamGroup } from "./coordinator-team-devices.js";
import { shownCommand } from "./shown-command.js";
import { LOCAL_CHECK, teamLines } from "./space-access-text.js";
import {
	type LeftOut,
	nowThroughTeam,
	type ShareNames,
	type SpaceShare,
	shareResultText,
	shareReviewText,
} from "./team-share-text.js";
import { REQUEST_LIMIT, waitingWork } from "./waiting-work.js";

interface Request {
	readonly groupId: string;
	readonly teamId: string;
	readonly scopeIds: readonly string[];
	readonly options: SpaceOptions;
}

interface Reviewed {
	readonly localCheck: AccessReview["localCheck"];
	readonly shares: readonly SpaceShare[];
}

const say = { output: process.stderr };
const plural = (count: number) => (count === 1 ? "1 Space" : `${count} Spaces`);

/** What the coordinator says about one Space only. Any other error ends the whole review. */
const SPACE_PROBLEMS: Record<string, string> = {
	space_not_found: "The group has no active Space with this ID.",
	audience_too_large: "The change is too large for the coordinator.",
	audience_revision_conflict: "Somebody else changed this Space.",
	audience_plan_changed: "Something about this Space changed since it was read.",
	audience_unavailable: "The coordinator can't read this Space. Check its migrations.",
};

function problemOfSpace(error: unknown): Pick<LeftOut, "code" | "reason"> | null {
	if (!(error instanceof CoordinatorAccessEditError) || isRequestLimit(error)) return null;
	const { code } = error;
	if (code === "audience_evidence_incomplete") return { code, reason: evidenceText(error) };
	const reason = Object.hasOwn(SPACE_PROBLEMS, code) ? SPACE_PROBLEMS[code] : undefined;
	return reason ? { code, reason } : null;
}

/** Why the Space isn't shared together with the others, although its review worked. */
function blockedBy(
	{ refusedHere, needsReview, preview }: SpaceAccessReview,
	command: string | null,
): Pick<LeftOut, "code" | "reason" | "command"> | null {
	if (refusedHere.length > 0)
		return {
			code: "device_refused_here",
			reason: "This device's own sharing records refuse a device that would get access.",
		};
	if (needsReview.length > 0)
		return {
			code: "device_needs_review",
			reason: "First include the devices in their Team, or take them out of the Space.",
		};
	if (preview.loses.length === 0) return null;
	const reason = "A device would lose access.";
	if (command) return { code: "device_loses_access", reason, command };
	return { code: "device_loses_access", reason: `${reason} Use domain access for this Space.` };
}

async function reviewSpace(
	context: SpaceAccessContext,
	scopeId: string,
	{ groupId, teamId, options }: Request,
): Promise<SpaceShare> {
	try {
		const { entries } = await coordinatorReadSpaceAudienceAction(context.target, {
			groupId,
			scopeId,
		});
		if (entries.some((entry) => entry.kind === "team" && entry.teamId === teamId))
			return { scopeId, state: "already_shared" };
		const change = {
			groupId,
			scopeId,
			addDeviceIds: [],
			removeDeviceIds: [],
			addTeamIds: [teamId],
		};
		const [review] = (await reviewSpaceAccess(context, [change], { addsBack: true })).spaces;
		if (!review) throw new Error("space_review_missing");
		const single = ["domain", "access", groupId, scopeId, "--add-team", teamId];
		const blocked = blockedBy(review, shownCommand(single, options));
		if (blocked) return { scopeId, state: "left_out", review, ...blocked };
		return { scopeId, state: "ready", review };
	} catch (error) {
		const problem = problemOfSpace(error);
		if (!problem) throw error;
		return { scopeId, state: "left_out", ...problem };
	}
}

const readyReviews = (shares: readonly SpaceShare[]) =>
	shares.flatMap((share) => (share.state === "ready" ? [share.review] : []));

/** The people are shown once for all Spaces, so every review has to be about the same Team. */
function requireOneTeam({ teamId }: Request, shares: readonly SpaceShare[]): void {
	const reviews = shares.flatMap((share) =>
		"review" in share && share.review ? [share.review] : [],
	);
	const seen = new Map(reviews.map(({ addedTeams, edit }) => [JSON.stringify(addedTeams), edit]));
	const [, other] = [...seen.values()];
	if (other) throw new SpaceAccessChangeError("team_changed", other.scopeId, teamId);
}

async function reviewSpaces(context: SpaceAccessContext, request: Request): Promise<Reviewed> {
	const { work } = context.target;
	const shares: SpaceShare[] = [];
	work?.startStep("checking", request.scopeIds.length);
	for (const scopeId of request.scopeIds) {
		shares.push(await reviewSpace(context, scopeId, request));
		work?.finishSpace();
	}
	requireOneTeam(request, shares);
	const { localCheck } = await reviewSpaceAccess(context, []);
	return { localCheck, shares };
}

async function readNames(context: SpaceAccessContext, request: Request): Promise<ShareNames> {
	const { groupId, options } = request;
	const { remoteUrl, adminSecret, work } = context.target;
	const spaces = await askWithin(work, () =>
		coordinatorListScopesAction({ remoteUrl, adminSecret, groupId, requireList: true }),
	);
	return {
		...(await readAccessNames(groupId, options, work)),
		spaces: new Map(spaces.map(({ scope_id, label }) => [scope_id, label])),
	};
}

function shareJson(share: SpaceShare, reviewed: Reviewed) {
	const problem =
		share.state === "left_out"
			? { reason: share.code, message: share.reason, command: share.command ?? null }
			: {};
	const review =
		"review" in share && share.review
			? reviewJson(share.review, { localCheck: reviewed.localCheck, spaces: [] })
			: {};
	return { ...review, scope_id: share.scopeId, state: share.state, ...problem };
}

const reviewedJson = ({ groupId, teamId }: Request, reviewed: Reviewed) => ({
	group_id: groupId,
	team_id: teamId,
	saved: false,
	spaces: reviewed.shares.map((share) => shareJson(share, reviewed)),
});

function showReview(
	context: SpaceAccessContext,
	{ groupId, teamId, options }: Request,
	{ reviewed, names }: { reviewed: Reviewed; names: ShareNames },
): void {
	const reviews = readyReviews(reviewed.shares);
	const [first] = reviews;
	console.log(`Coordinator: ${shownCoordinatorUrl(context.target.remoteUrl)}`);
	if (first) console.log(teamLines(first, names).join("\n"));
	console.log(shareReviewText(reviewed.shares, names));
	const warnings = reviews.flatMap(({ preview }) => preview.warnings.map((row) => row.message));
	for (const message of new Set(warnings)) p.log.warn(plain(message), say);
	const unchecked = LOCAL_CHECK[reviewed.localCheck];
	if (first && unchecked) p.log.warn(unchecked, say);
	if (!reviews.some((review) => nowThroughTeam(review).length > 0)) return;
	const words = ["domain", "access", groupId, "SPACE", "--add-team", teamId];
	const command = shownCommand([...words, "--add-device", "DEVICE"], options);
	if (command)
		note(`To keep a device's direct access as well, share that Space alone with: ${command}`);
}

const NOT_SAVED: Record<string, string> = {
	audience_plan_changed: "Something changed since the preview.",
	audience_projects_changed: "The Projects in this Space changed since the preview.",
	device_not_returnable: "One of these devices can't have the Space back any more.",
	team_changed: "Somebody changed the Team since the preview.",
	device_refused_here: "This device's own sharing records now refuse one of these devices.",
};

function notSavedReason(error: Error): string {
	if (isRequestLimit(error)) return REQUEST_LIMIT;
	// The Space was read again after such an error, and it holds somebody else's change.
	if (error instanceof CoordinatorAccessEditError && error.mayHaveApplied)
		return SPACE_PROBLEMS.audience_revision_conflict as string;
	const code =
		error instanceof CoordinatorAccessEditError || error instanceof SpaceAccessChangeError
			? error.code
			: "";
	if (Object.hasOwn(NOT_SAVED, code)) return NOT_SAVED[code] as string;
	return (
		problemOfSpace(error)?.reason ??
		"The coordinator couldn't be reached, or it refused the change."
	);
}

/** Reports every Space. The command fails while one of the chosen Spaces isn't shared. */
function report(
	outcomes: readonly SpaceSaveOutcome[],
	leftOut: readonly LeftOut[],
	names: ShareNames,
): void {
	const idsOf = (state: SpaceSaveOutcome["state"]) =>
		outcomes.filter((outcome) => outcome.state === state).map(({ scopeId }) => scopeId);
	const saved = idsOf("saved");
	const isDone = saved.length === outcomes.length;
	if (saved.length > 0)
		p.log.success(
			`Shared ${plural(saved.length)}. Devices get the change the next time they sync.`,
			say,
		);
	if (isDone && leftOut.length === 0) return;
	const text = shareResultText(
		{
			saved,
			notSaved: outcomes.flatMap((outcome) =>
				outcome.state === "not_saved"
					? [[outcome.scopeId, notSavedReason(outcome.error)] as const]
					: [],
			),
			unknown: idsOf("unknown"),
			notStarted: idsOf("not_started"),
			leftOut,
		},
		names,
	);
	const next = isDone ? "" : "\nTo review and share the rest, run the same command again.";
	throw new ExportError("share_incomplete", `${text}${next}`);
}

/**
 * This device's records can refuse a device since the review. The save checks every Space for that
 * before it sends the first one, so nothing was saved then.
 */
async function saveAll(
	context: SpaceAccessContext,
	access: AccessReview,
	confirmation: { readonly adminDevicesUpgraded: boolean },
): Promise<readonly SpaceSaveOutcome[]> {
	try {
		return await saveSpaceAccess(context, access, confirmation);
	} catch (error) {
		if (!(error instanceof SpaceAccessChangeError)) throw error;
		return access.spaces.map(({ edit: { scopeId } }) =>
			scopeId === error.scopeId
				? { scopeId, state: "not_saved", error }
				: { scopeId, state: "not_started" },
		);
	}
}

async function save(
	context: SpaceAccessContext,
	{ teamId }: Request,
	{ reviewed, names }: { reviewed: Reviewed; names: ShareNames },
): Promise<void> {
	const { localCheck, shares } = reviewed;
	const spaces = readyReviews(shares);
	const needsUpgrade = spaces.some(({ preview }) => preview.needsUpgradeConfirmation);
	if (
		needsUpgrade &&
		!(await confirmed("Does every device with the coordinator's admin secret run 0.55 or newer?"))
	)
		return note(
			"Nothing was saved. Update those devices first, because an older one could undo it.",
		);
	const question = `Share ${plural(spaces.length)} with Team ${nameWithId(names.teams, teamId)}?`;
	if (!(await confirmed(question))) return note("Nothing was saved.");
	// The admin has read the review since, so the save counts and waits on its own.
	const target = { ...context.target, work: waitingWork() };
	const outcomes = await saveAll(
		{ ...context, target },
		{ localCheck, spaces },
		{ adminDevicesUpgraded: needsUpgrade },
	);
	report(outcomes, leftOutOf(shares), names);
}

const leftOutOf = (shares: readonly SpaceShare[]) =>
	shares.filter((share): share is LeftOut => share.state === "left_out");

const isInTerminal = () => [process.stdin, process.stdout, process.stderr].every((s) => s.isTTY);

async function share(context: SpaceAccessContext, request: Request): Promise<void> {
	const reviewed = await reviewSpaces(context, request);
	if (leftOutOf(reviewed.shares).length > 0) process.exitCode = 1;
	if (request.options.json)
		return console.log(JSON.stringify(reviewedJson(request, reviewed), null, 2));
	const names = await readNames(context, request);
	showReview(context, request, { reviewed, names });
	if (readyReviews(reviewed.shares).length === 0) return note("There is nothing to save.");
	if (!isInTerminal())
		return note("This was a preview. Nothing was saved. Run it in a terminal to save the change.");
	await save(context, request, { reviewed, names });
}

async function run(team: string, spaces: string[], options: SpaceOptions): Promise<void> {
	try {
		const teamId = team.trim();
		const scopeIds = [...new Set(spaces.map((space) => space.trim()))];
		if (!teamId || scopeIds.includes(""))
			throw new ExportError("usage_error", "Enter a Team ID and Space IDs.", 2);
		const coordinator = coordinatorTarget(options);
		const db = connect(resolveDbPath(resolveDbOpt(options)));
		try {
			const device = signingDevice(db, options);
			const target = { ...coordinator, device, work: waitingWork() };
			const groupId = await teamGroup(target, teamId);
			await share({ target, db }, { groupId, teamId, scopeIds, options });
		} finally {
			db.close();
		}
	} catch (error) {
		const { code, message, exitCode } = accessError(error);
		if (options.json) return emitJsonError(code, message, exitCode);
		p.log.error(message, say);
		process.exitCode = exitCode;
	}
}

export function buildCoordinatorTeamShareCommand(): Command {
	const command = new Command("share")
		.configureHelp(helpStyle)
		.description("Share several Spaces with a Team")
		.argument("<team>", "Team ID")
		.argument("<scope-id...>", "Sharing domain IDs")
		.option("--keys-dir <path>", "signing-key directory");
	addDbOption(command);
	addConfigOption(command);
	addJsonOption(command);
	return command.action(run);
}
