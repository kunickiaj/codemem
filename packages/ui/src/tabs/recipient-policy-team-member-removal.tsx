import { useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import * as api from "../lib/api";
import type { Follow, WorkProgress } from "../lib/api/admin-work";
import type { RemovableMember, TeamInvitationRevokeResult } from "../lib/api/team-member-removal";
import type { OwnEntryDecision, SpaceDevice } from "../lib/api/team-member-removal-own-entries";
import { AdminWorkProgress, useAdminWork } from "./admin-work-progress";
import { EmailInvitationsOutcome, EmailInvitationsReview } from "./team-removal-email-invitations";
import {
	MemberListStatus,
	type RemovableMembers,
	useRemovableMembers,
} from "./team-removal-members";
import {
	type Choices,
	carriedChoices,
	choose,
	decisionsFor,
	OwnEntriesOutcome,
	OwnEntriesReview,
	presetChoices,
} from "./team-removal-own-entries";
import { TeamAccessOutcome, TeamAccessReview } from "./team-removal-team-access";

export interface TeamMemberRemovalActions {
	people: typeof api.loadRemovableMembers;
	preview: typeof api.previewTeamMemberRemoval;
	commit: typeof api.commitTeamMemberRemoval;
	retryRevokes: typeof api.retryTeamInvitationRevokes;
}

// Read at call time, so a module that mocks the API only in part can still load this one.
const defaultActions: TeamMemberRemovalActions = {
	people: (input, follow) => api.loadRemovableMembers(input, follow),
	preview: (input, follow) => api.previewTeamMemberRemoval(input, follow),
	commit: (input, follow) => api.commitTeamMemberRemoval(input, follow),
	retryRevokes: (input, follow) => api.retryTeamInvitationRevokes(input, follow),
};

const ERRORS: Partial<Record<string, string>> = {
	coordinator_admin_required:
		"Only a device that holds the coordinator admin secret can remove people. Use that device.",
	team_not_found: "This Team is no longer available. Refresh Sharing and try again.",
	team_not_linked:
		"This Team isn't connected to a coordinator group yet, so nobody can be removed from it here.",
	team_link_conflict:
		"This Team's coordinator group is unclear, so removals are paused. Connect the Team to one group on the coordinator, then try again.",
	team_coordinator_not_configured:
		"This Team belongs to a coordinator or group this device isn't set up for. Use a device configured for it.",
	member_not_found: "This person is no longer a member. Refresh Sharing.",
	member_unknown_here:
		"This device has no record of this person in the Team, and the coordinator has no member list for it. Use the admin device that added them.",
	member_already_removed: "This person was already removed from the Team. Refresh Sharing.",
	cannot_remove_yourself: "You can't remove yourself from a Team.",
	invitations_unavailable:
		"The Team's pending invitations couldn't be read from the coordinator. Nothing changed. Try again.",
	removal_preview_stale:
		"Something changed since you reviewed this removal. Nothing changed. Review it again.",
	coordinator_unavailable:
		"The coordinator couldn't record the removal. Nothing changed. Try again.",
	rate_limited:
		"The coordinator limits admin requests each minute, counted across all admin devices. Nothing changed. Wait about a minute, then try again.",
};

/** The commit's answer was lost or unreadable, so the removal may have been recorded. */
const COMMIT_OUTCOME_UNKNOWN =
	"codemem couldn't confirm whether the removal was recorded. Close this dialog to refresh Sharing, then check the Team before trying again.";

function errorCode(cause: unknown): string {
	return cause instanceof api.TeamMemberRemovalApiError ? cause.errorCode : "";
}

function errorMessage(cause: unknown): string {
	if (cause instanceof api.TeamMemberRemovalApiError && cause.accessChecked)
		return "This person was already removed, and no Space names them or one of their known devices.";
	return (
		ERRORS[errorCode(cause)] ?? "The removal couldn't be completed. Nothing changed. Try again."
	);
}

/**
 * A commit may have been recorded before its answer was lost: with no known
 * refusal code, and with `coordinator_unavailable`, which core also returns
 * when the coordinator's answer to the record call timed out or was unreadable.
 */
function commitOutcomeUnknown(cause: unknown): boolean {
	const code = errorCode(cause);
	return !ERRORS[code] || code === "coordinator_unavailable";
}

const STILL_OPEN: ReadonlySet<TeamInvitationRevokeResult> = new Set(["unknown"]);

type Step =
	| { kind: "choose" }
	| {
			kind: "review";
			preview: api.TeamMemberRemovalPreview;
			revoke: Set<string>;
			choices: Choices;
	  }
	| {
			kind: "done";
			teamId: string;
			name: string;
			result: api.TeamMemberRemovalCommit;
			/** The review, to name what the result lists. */
			reviewed: api.TeamMemberRemovalPreview;
			choices: Choices;
	  };

/** One request at a time. One that was stopped because the dialog closed changes nothing here. */
function useRequests(onStep: (step: Step) => void) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	// Set once a removal was recorded, or may have been: closing then refreshes Sharing. The dialog
	// may have gone back to a review by then.
	const [needsRefresh, setNeedsRefresh] = useState(false);
	const adminWork = useAdminWork();
	const session = useRef(0);

	const run = async (work: (follow: Follow) => Promise<Step>) => {
		if (busy) return null;
		const id = session.current;
		setBusy(true);
		setError("");
		const result = await adminWork.run(work).then(
			(step) => ({ step }),
			(cause: unknown) => ({ cause }),
		);
		if (session.current !== id) return null;
		setBusy(false);
		if ("step" in result) onStep(result.step);
		return result;
	};
	const read = async (work: (follow: Follow) => Promise<Step>) => {
		const result = await run(work);
		if (result && "cause" in result) setError(errorMessage(result.cause));
	};
	const commit = async (work: (follow: Follow) => Promise<Step>) => {
		// Until the coordinator is known to have refused, the removal may be recorded.
		if (!busy) setNeedsRefresh(true);
		const result = await run(work);
		if (!result || !("cause" in result)) return;
		const unknown = commitOutcomeUnknown(result.cause);
		if (!unknown) setNeedsRefresh(needsRefresh);
		setError(unknown ? COMMIT_OUTCOME_UNKNOWN : errorMessage(result.cause));
	};
	const stop = () => {
		session.current += 1;
		adminWork.stop();
		setBusy(false);
		setError("");
		setNeedsRefresh(false);
	};
	const isLocked = busy && !adminWork.isWaiting;
	return { busy, isLocked, progress: adminWork.progress, error, needsRefresh, read, commit, stop };
}

/** The dialog's steps and the calls behind them. */
function useTeamMemberRemoval(input: {
	actions: TeamMemberRemovalActions;
	onRemoved?: () => Promise<unknown> | unknown;
	teamId: string;
}) {
	const { onRemoved, teamId } = input;
	const actions = { ...input.actions, teamId };
	const [open, setOpen] = useState(false);
	const [step, setStep] = useState<Step>({ kind: "choose" });
	const [chosen, setChosen] = useState("");
	const { read, commit, stop, needsRefresh, ...request } = useRequests(setStep);
	const close = () => {
		if (request.isLocked) return;
		stop();
		setOpen(false);
		setStep({ kind: "choose" });
		setChosen("");
		if (needsRefresh) void onRemoved?.();
	};
	const handlers = {
		onBack: () => setStep({ kind: "choose" }),
		onChoose: setChosen,
		onClose: close,
		onReview: () => read((follow) => review(actions, chosen, follow)),
		onRemove: (current: ReviewState) =>
			commit((follow) => commitReviewed(actions, current, follow)),
		onCheckAgain: (current: DoneState) => read((follow) => reviewAgain(actions, current, follow)),
		onDecide: (current: ReviewState, entry: SpaceDevice, decision: OwnEntryDecision["decision"]) =>
			setStep({ ...current, choices: choose(current.choices, entry, decision) }),
		onRetry: (current: DoneState) => read((follow) => retryFailedRevokes(actions, current, follow)),
		onToggle: (current: ReviewState, inviteId: string) => setStep(toggled(current, inviteId)),
	};
	return { open, setOpen, step, chosen, ...request, close, handlers };
}

type ReviewState = Extract<Step, { kind: "review" }>;
type DoneState = Extract<Step, { kind: "done" }>;

type TeamActions = TeamMemberRemovalActions & { readonly teamId: string };

/** Reviews an unfinished removal again, without forgetting what the person chose not to remove. */
async function reviewAgain(
	actions: TeamActions,
	{ reviewed, choices }: DoneState,
	follow: Follow,
): Promise<ReviewState> {
	const next = await review(actions, reviewed.identityId, follow);
	const before = { entries: reviewed.ownEntries, choices };
	return { ...next, choices: carriedChoices(before, next.preview.ownEntries) };
}

async function review(
	{ teamId, preview: read }: TeamActions,
	identityId: string,
	follow: Follow,
): Promise<ReviewState> {
	const preview = await read({ teamId, identityId }, follow);
	const revoke = new Set(preview.pendingInvitations.map((invite) => invite.inviteId));
	return { kind: "review", preview, revoke, choices: presetChoices(preview.ownEntries) };
}

async function commitReviewed(
	{ teamId, commit }: TeamActions,
	{ preview, choices, revoke }: ReviewState,
	follow: Follow,
): Promise<DoneState> {
	const { identityId, expectedDigest, keepReview, ownEntries } = preview;
	const result = await commit(
		{
			teamId,
			identityId,
			expectedDigest,
			revokeInvitationIds: [...revoke],
			...(ownEntries ? { ownEntryDecisions: decisionsFor(ownEntries, choices) ?? [] } : {}),
			...(keepReview ? { keepReview } : {}),
		},
		follow,
	);
	const name = preview.displayName;
	return { kind: "done", teamId, name, result, reviewed: preview, choices };
}

async function retryFailedRevokes(
	{ teamId, retryRevokes }: TeamActions,
	current: DoneState,
	follow: Follow,
): Promise<DoneState> {
	const failed = current.result.invitations.filter((row) => STILL_OPEN.has(row.result));
	const inviteIds = failed.map((row) => row.inviteId);
	const retried = await retryRevokes({ teamId, inviteIds }, follow);
	const byId = new Map(retried.map((row) => [row.inviteId, row.result]));
	const invitations = current.result.invitations.map((row) => ({
		...row,
		result: byId.get(row.inviteId) ?? row.result,
	}));
	return { ...current, result: { ...current.result, invitations } };
}

function toggled(current: ReviewState, inviteId: string): ReviewState {
	const revoke = new Set(current.revoke);
	if (revoke.has(inviteId)) revoke.delete(inviteId);
	else revoke.add(inviteId);
	return { ...current, revoke };
}

/**
 * Removing one person from one Team: pick the person, review what they lose and
 * which pending invitations to revoke, then remove. Shown only on a device that
 * holds the coordinator admin secret.
 */
export function RecipientPolicyTeamMemberRemoval({
	actions = defaultActions,
	disabled,
	isOwn = () => false,
	members,
	onRemoved,
	teamId,
	teamName,
}: {
	actions?: TeamMemberRemovalActions;
	disabled: boolean;
	/** Whether the person is the one who uses this device. */
	isOwn?: (identityId: string) => boolean;
	/** The members whom this device knows, without its own person. */
	members: RemovableMember[];
	onRemoved?: () => Promise<unknown> | unknown;
	teamId: string;
	teamName: string;
}) {
	const removal = useTeamMemberRemoval({ actions, onRemoved, teamId });
	const list = useRemovableMembers({
		isOpen: removal.open,
		known: members,
		load: actions.people,
		isOwn,
		teamId,
	});
	const trigger = useRef<HTMLButtonElement>(null);
	return (
		<>
			<button
				aria-disabled={disabled ? "true" : undefined}
				aria-label={`Remove a member from ${teamName}`}
				className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24 danger"
				onClick={() => {
					if (!disabled) removal.setOpen(true);
				}}
				ref={trigger}
				type="button"
			>
				Remove member
			</button>
			<RemovalDialog removal={removal} list={list} teamName={teamName} trigger={trigger} />
		</>
	);
}

function RemovalDialog({
	list,
	removal,
	teamName,
	trigger,
}: {
	list: RemovableMembers;
	removal: ReturnType<typeof useTeamMemberRemoval>;
	teamName: string;
	trigger: { current: HTMLButtonElement | null };
}) {
	const { busy, isLocked } = removal;
	return (
		<RadixDialog
			ariaDescribedby="recipient-policy-team-member-removal-description"
			ariaLabelledby="recipient-policy-team-member-removal-title"
			contentClassName="modal recipient-policy-team-member-removal-dialog"
			contentId="recipientPolicyTeamMemberRemovalDialog"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				trigger.current?.focus();
			}}
			onEscapeKeyDown={(event) => {
				if (isLocked) event.preventDefault();
			}}
			onInteractOutside={(event) => {
				if (isLocked) event.preventDefault();
			}}
			onOpenChange={(nextOpen) => {
				if (!nextOpen) removal.close();
			}}
			open={removal.open}
			overlayClassName="modal-backdrop"
			overlayId="recipientPolicyTeamMemberRemovalDialogBackdrop"
		>
			<div aria-busy={busy ? "true" : "false"} className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id="recipient-policy-team-member-removal-title">Remove a member from {teamName}</h2>
					<DialogCloseButton ariaLabel="Close" disabled={isLocked} onClick={removal.close} />
				</div>
				<RemovalStep
					{...removal.handlers}
					busy={busy}
					chosen={removal.chosen}
					error={removal.error}
					list={list}
					progress={removal.progress}
					step={removal.step}
					teamName={teamName}
				/>
			</div>
		</RadixDialog>
	);
}

interface StepProps {
	busy: boolean;
	chosen: string;
	error: string;
	list: RemovableMembers;
	onBack: () => void;
	onCheckAgain: (step: DoneState) => void;
	onDecide: (step: ReviewState, entry: SpaceDevice, decision: OwnEntryDecision["decision"]) => void;
	onChoose: (identityId: string) => void;
	onClose: () => void;
	onRemove: (step: ReviewState) => void;
	onRetry: (step: DoneState) => void;
	onReview: () => void;
	onToggle: (step: ReviewState, inviteId: string) => void;
	progress: WorkProgress | null;
	step: Step;
	teamName: string;
}

function RemovalStep(props: StepProps) {
	const { step } = props;
	if (step.kind === "review") return <ReviewStep {...props} step={step} />;
	if (step.kind === "done") return <DoneStep {...props} step={step} />;
	return <ChooseStep {...props} />;
}

interface StatusProps {
	busy: boolean;
	error: string;
	busyText: string;
	progress: WorkProgress | null;
}

function Status({ busy, error, busyText, progress }: StatusProps) {
	return (
		<>
			{busy ? (
				<p aria-live="polite" role="status">
					{busyText}
				</p>
			) : null}
			<AdminWorkProgress progress={progress} />
			{error ? (
				<p aria-live="assertive" role="alert">
					{error}
				</p>
			) : null}
		</>
	);
}

function ChooseStep({
	busy,
	chosen,
	error,
	list,
	onChoose,
	onClose,
	onReview,
	progress,
}: StepProps) {
	return (
		<>
			<div className="modal-body">
				<p className="small" id="recipient-policy-team-member-removal-description">
					Choose a member. You review the changes before anything is removed.
				</p>
				<fieldset className="recipient-policy-team-member-removal-members">
					<legend>Members</legend>
					{list.members.map((member) => (
						<label className="form-field form-field--inline" key={member.identityId}>
							<input
								checked={chosen === member.identityId}
								disabled={busy}
								name="recipient-policy-team-member-removal-member"
								onChange={() => onChoose(member.identityId)}
								type="radio"
								value={member.identityId}
							/>
							<span>{member.displayName}</span>
						</label>
					))}
				</fieldset>
				<MemberListStatus {...list} />
				<Status busy={busy} busyText="Checking what changes…" error={error} progress={progress} />
			</div>
			<div className="modal-footer">
				<button className="settings-button" disabled={busy} onClick={onClose} type="button">
					Cancel
				</button>
				<button
					className="settings-button sync-dialog-confirm"
					disabled={busy || !chosen}
					onClick={onReview}
					type="button"
				>
					Review removal
				</button>
			</div>
		</>
	);
}

function removalText(preview: api.TeamMemberRemovalPreview, teamName: string): string {
	const { alreadyRemoved, displayName, ownEntries, teamAccess } = preview;
	if (!alreadyRemoved)
		return `Removing ${displayName} is permanent. They stop receiving ${teamName}'s Projects, and can rejoin only as a new person, through a new Team invitation.`;
	const hasAccess =
		ownEntries?.spaces.length || teamAccess?.ended || teamAccess?.sharedDirectly.length;
	if (hasAccess)
		return `${displayName} was already removed from ${teamName}, but some Spaces are still shared with them or their devices.`;
	const has = preview.emailInvitations?.checked === false ? "may still have" : "still has";
	return `${displayName} was already removed from ${teamName}, but ${has} pending email invitations.`;
}

function ReviewStep({
	busy,
	error,
	onBack,
	onDecide,
	onRemove,
	onToggle,
	progress,
	step,
	teamName,
}: StepProps & { step: Extract<Step, { kind: "review" }> }) {
	const { preview } = step;
	const undecided = !decisionsFor(preview.ownEntries, step.choices);
	return (
		<>
			<div className="modal-body">
				<p id="recipient-policy-team-member-removal-description">
					{removalText(preview, teamName)}
				</p>
				<DeviceList devices={preview.devices} />
				{preview.teamAccess ? (
					<TeamAccessReview access={preview.teamAccess} personName={preview.displayName} />
				) : null}
				{preview.ownEntries ? (
					<OwnEntriesReview
						busy={busy}
						choices={step.choices}
						entries={preview.ownEntries}
						onChoose={(entry, decision) => onDecide(step, entry, decision)}
						personName={preview.displayName}
					/>
				) : null}
				{preview.emailInvitations ? (
					<EmailInvitationsReview
						canInviteByEmail={preview.canInviteByEmail === true}
						invitations={preview.emailInvitations}
						personName={preview.displayName}
					/>
				) : null}
				<InvitationChoices
					busy={busy}
					onToggle={(inviteId) => onToggle(step, inviteId)}
					step={step}
				/>
				{undecided ? (
					<p className="small">
						To continue, choose Remove direct access or Keep direct access for every device.
					</p>
				) : null}
				<Status
					busy={busy}
					busyText={`Removing ${preview.displayName}…`}
					error={error}
					progress={progress}
				/>
			</div>
			<div className="modal-footer">
				<button className="settings-button" disabled={busy} onClick={onBack} type="button">
					Back
				</button>
				<button
					className="settings-button sync-dialog-confirm danger"
					disabled={busy || undecided}
					onClick={() => onRemove(step)}
					type="button"
				>
					{preview.alreadyRemoved ? "Finish removal" : `Remove ${preview.displayName}`}
				</button>
			</div>
		</>
	);
}

function DeviceList({ devices }: { devices: api.TeamMemberRemovalPreview["devices"] }) {
	if (devices.length === 0) return <p className="small">No enrolled devices.</p>;
	return (
		<>
			<p className="small">These devices stop receiving the Team's Projects:</p>
			<ul>
				{devices.map((device) => (
					<li key={device.deviceId}>{device.displayName || "Unnamed device"}</li>
				))}
			</ul>
		</>
	);
}

function InvitationChoices({
	busy,
	onToggle,
	step,
}: {
	busy: boolean;
	onToggle: (inviteId: string) => void;
	step: Extract<Step, { kind: "review" }>;
}) {
	const { displayName, pendingInvitations: invitations } = step.preview;
	if (invitations.length === 0)
		return <p className="small">The Team has no pending invitation links.</p>;
	return (
		<fieldset className="recipient-policy-team-member-removal-invitations">
			<legend>Revoke pending invitation links</legend>
			<p className="small">
				The coordinator doesn't know who an invitation link is for. Revoke any that {displayName}{" "}
				could still use to rejoin.
			</p>
			{invitations.map((invite) => (
				<label className="form-field form-field--inline" key={invite.inviteId}>
					<input
						checked={step.revoke.has(invite.inviteId)}
						disabled={busy}
						onChange={() => onToggle(invite.inviteId)}
						type="checkbox"
					/>
					<span>{invitationLabel(invite)}</span>
				</label>
			))}
		</fieldset>
	);
}

type ReviewedInvitation = api.TeamMemberRemovalPreview["pendingInvitations"][number];

function invitationLabel(invite: ReviewedInvitation): string {
	return `Created ${invite.createdAt.slice(0, 10)}, expires ${invite.expiresAt.slice(0, 10)}`;
}

function failedRevokeText(count: number): string {
	if (count === 1) return "1 invitation couldn't be revoked and can still be used.";
	return `${count} invitations couldn't be revoked and can still be used.`;
}

function acceptedText(invite: ReviewedInvitation | undefined): string {
	const name = invite ? `The invitation created ${invite.createdAt.slice(0, 10)}` : "An invitation";
	return `${name} was accepted before it could be revoked. Check the Team's members.`;
}

function InvitationsOutcome({ step }: { step: DoneState }) {
	const { emailInvitations } = step.result;
	return (
		<>
			{emailInvitations ? (
				<EmailInvitationsOutcome
					invitations={emailInvitations}
					personName={step.name}
					personId={step.reviewed.identityId}
					teamId={step.teamId}
				/>
			) : null}
			<AcceptedInvitations step={step} />
		</>
	);
}

/** Invitations someone accepted before they could be revoked. */
function AcceptedInvitations({ step }: { step: DoneState }) {
	const accepted = step.result.invitations
		.filter((row) => row.result === "accepted")
		.map((row) => ({
			inviteId: row.inviteId,
			text: acceptedText(
				step.reviewed.pendingInvitations.find((invite) => invite.inviteId === row.inviteId),
			),
		}));
	if (accepted.length === 0) return null;
	return (
		<ul className="small" role="alert">
			{accepted.map((row) => (
				<li key={row.inviteId}>{row.text}</li>
			))}
		</ul>
	);
}

function DoneStep({
	busy,
	error,
	onCheckAgain,
	onClose,
	onRetry,
	progress,
	step,
}: StepProps & { step: DoneState }) {
	const { ownEntries: left, incomplete } = step.result;
	const failed = step.result.invitations.filter((row) => STILL_OPEN.has(row.result)).length;
	return (
		<>
			<div className="modal-body">
				<p aria-live="polite" id="recipient-policy-team-member-removal-description" role="status">
					{step.name} was removed from the Team.
					{incomplete ? " Removing their devices' access to Spaces isn't finished." : null}
				</p>
				{left === null ? (
					<p className="small" role="alert">
						Their devices' direct access to Spaces wasn't checked.
					</p>
				) : null}
				{left && step.reviewed.ownEntries ? (
					<OwnEntriesOutcome
						result={left}
						reviewed={step.reviewed.ownEntries}
						stillListed={step.result.stillListed ?? []}
					/>
				) : null}
				{step.result.teamAccess !== undefined && step.reviewed.teamAccess ? (
					<TeamAccessOutcome
						ended={step.result.teamAccess}
						kept={left?.kept ?? []}
						reviewed={step.reviewed.teamAccess}
					/>
				) : null}
				{step.result.appliedHere ? null : (
					<p className="small">
						This device hasn't applied the removal yet. It will at its next coordinator check.
					</p>
				)}
				<InvitationsOutcome step={step} />
				{incomplete ? (
					<p className="small">
						To finish the removal, select Review remaining access. If you close this dialog, codemem
						checks every 15 minutes and lists the access that their devices still have under
						Devices.
					</p>
				) : null}
				{failed > 0 ? (
					<p className="small" role="alert">
						{failedRevokeText(failed)}
					</p>
				) : null}
				<Status
					busy={busy}
					busyText={incomplete ? "Working…" : "Revoking invitations…"}
					error={error}
					progress={progress}
				/>
			</div>
			<div className="modal-footer">
				{incomplete ? (
					<button
						className="settings-button sync-dialog-confirm"
						disabled={busy}
						onClick={() => onCheckAgain(step)}
						type="button"
					>
						Review remaining access
					</button>
				) : null}
				{failed > 0 ? (
					<button
						className="settings-button danger"
						disabled={busy}
						onClick={() => onRetry(step)}
						type="button"
					>
						Retry revoking
					</button>
				) : null}
				<button className="settings-button" disabled={busy} onClick={onClose} type="button">
					Done
				</button>
			</div>
		</>
	);
}
