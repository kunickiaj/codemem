import {
	EXACT_PROJECT_SHARES_PAUSED,
	PERSON_INVITATION_LINKS_ACCEPTED,
} from "@codemem/core/recipient-policy-contract";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { NativeSelect } from "../components/primitives/native-select";
import { RadixDialog } from "../components/primitives/radix-dialog";
import * as api from "../lib/api";
import type {
	CreatedRecipientInvite,
	InspectInviteResult,
	InvitationSpace,
	RecipientInvitePreviewRequest,
	RecipientOnboardingPreviewV1,
	RecipientPolicyIntentGraphV1,
} from "../lib/api/sync";
import { isTeamInvitationLink } from "../lib/api/team-invitation";
import type { ImportInviteResult } from "../lib/api/types";
import { humanPresentationLabel, isMachinePresentationLabel } from "../lib/identity-presentation";
import { setPendingPairingCode } from "../lib/pairing-handoff";
import { projectIdentityMemorySummaryGroups } from "../lib/project-identity-presentation";
import { acceptCoordinatorInvite } from "./coordinator-join-confirmation";
import {
	PROJECT_INVITE_PAUSED,
	PROJECT_SHARES_PAUSED_ACTION,
	PROJECT_SHARES_PAUSED_CODE,
} from "./project-share-refusals";
import { openProjectShareFlow } from "./project-sharing";
import { FiledProjectNames } from "./space-access-dialog";
import { TeamInvitationDialog, TeamInvitationStatus } from "./team-invitation";
import { type TeamInvitationControls, useTeamInvitation } from "./team-invitation-state";

type CreateKind = "team_member" | "add_device";
type CreateRequest = { kind: CreateKind; fromAddPeople?: { teamId?: string } };

const OPEN_INVITATION_CREATE_EVENT = "codemem:open-invitation-create";
let pendingInvitationCreate: CreateRequest | null = null;

/**
 * Opens the invitation creator, even if Sharing has not mounted yet. Advanced
 * screens use this so new invitations are always Team or add-device invitations.
 */
export function requestInvitationCreate(
	kind: CreateKind,
	fromAddPeople?: { teamId?: string },
): void {
	const detail = { kind, fromAddPeople };
	// This handoff comes from Sharing itself. Don't queue it if that view just closed.
	if (!fromAddPeople) pendingInvitationCreate = detail;
	window.dispatchEvent(new CustomEvent<CreateRequest>(OPEN_INVITATION_CREATE_EVENT, { detail }));
}
type DialogMode = "create" | "accept";
type ProjectShareInvite = Extract<InspectInviteResult, { kind: "project_share_invite" }>;
type ProjectShareAcceptance = Omit<ImportInviteResult, "status"> & {
	status?: "pending_setup";
	setup_state?: "pending_inviter" | "restart_required";
	restart_required?: boolean;
	detail?: string;
	type?: "project_share";
};
type RecipientAcceptance = {
	/** "connection" is an older code that only connects this device to a coordinator group. */
	kind: CreateKind | "connection";
	restartRequired: boolean;
	detail: string;
	deliveryPending: boolean;
	approvalPending?: boolean;
	adminSecretRemoved: boolean;
};

/**
 * Who reads the details of an invitation. The invited person's device can't tell whether an
 * admin manages access in the group, so what they read has to be true either way.
 */
type Reader = "admin_managed" | "sender" | "invited";

/** The invited person's list holds only the Team's direct Projects. A Space can give more. */
const INVITED_LIST_INCOMPLETE =
	"This list may be incomplete. Where an admin manages access, Team members also get Projects in Spaces shared with the Team, and those aren’t listed here.";

const SPACES_UNREAD =
	"codemem couldn’t read which Projects are in Spaces shared with this Team. Team members may get more Projects than this review lists. To check again, close this dialog and review the invitation again.";

/** What happens after acceptance, where acceptance alone doesn't give access. */
interface NextSteps {
	lead: string;
	steps: readonly string[];
}

const NEXT_STEPS: Record<CreateKind, Partial<Record<Reader, NextSteps>>> = {
	team_member: {
		admin_managed: {
			lead: "Accepting this invitation gives no access by itself.",
			steps: [
				"They accept the invitation.",
				"They sign in on their device.",
				"You add them to the Team.",
			],
		},
		invited: {
			lead: "Accepting may not give you access right away. If an admin manages access:",
			steps: [
				"Accept this invitation.",
				"Sign in on this device.",
				"The admin adds you to the Team.",
			],
		},
	},
	add_device: {
		admin_managed: {
			lead: "Accepting gives the new device no access by itself.",
			steps: [
				"Sign in on the new device.",
				"If needed, an admin includes it in a Team or shares a Space again.",
			],
		},
		invited: {
			lead: "Accepting may not give this device access right away. If an admin manages access:",
			steps: [
				"Accept this invitation.",
				"Sign in on this device.",
				"If needed, the admin includes this device.",
			],
		},
	},
};

const ADMIN_SECRET_REMOVED =
	"The saved admin secret was removed because the coordinator address changed. To manage a coordinator from this device, add its admin secret to the config as sync_coordinator_admin_secret. If the coordinator only moved and keeps its secret, also remove sync_coordinator_admin_secret_bindings from the config.";

const CONNECTION_ONLY_NOTE =
	"This older code only connects this device to a coordinator. It shares no Projects and adds you to no Team. Accept it only if you trust who sent it.";

/**
 * Machine identifiers (device ids, identity ids, uuid fragments) make terrible
 * display names. Seed the name fields empty instead so the required-field
 * validation asks the person for a real name, with placeholder text as the hint.
 */
function humanProvidedNameOrEmpty(value: string | null | undefined): string {
	return humanPresentationLabel(String(value ?? "").trim());
}

function displayNameError(value: string, label: string): string {
	const reviewed = value.trim();
	if (!reviewed) return `${label} is required.`;
	if ([...reviewed].length > 120) return `${label} must use 120 characters or fewer.`;
	if ([...reviewed].some((character) => /[\p{Cc}\p{Cf}]/u.test(character))) {
		return `${label} cannot include control or format characters.`;
	}
	if (isMachinePresentationLabel(reviewed)) {
		return `${label} must use a human-readable name.`;
	}
	return "";
}

function normalizeProjectShareAcceptance(result: ImportInviteResult): ProjectShareAcceptance {
	return {
		...result,
		status: result.status === "pending_setup" ? "pending_setup" : undefined,
		setup_state:
			result.setup_state === "pending_inviter" || result.setup_state === "restart_required"
				? result.setup_state
				: undefined,
		restart_required: result.restart_required === true,
		detail: typeof result.detail === "string" ? result.detail : undefined,
		type: result.type === "project_share" ? "project_share" : undefined,
	};
}

const SECRET_VARIABLE_SET =
	"CODEMEM_SYNC_COORDINATOR_ADMIN_SECRET is set for codemem, but this device has no saved coordinator address. Unset the variable, restart codemem, then review the invitation again.";

const DEVICE_OFF =
	"A coordinator admin turned this device off. Ask them to turn it on, then accept the invitation again.";

/** What to tell the person for each refusal of an invitation they create or review. */
const RECIPIENT_INVITE_GUIDANCE: Record<string, string> = {
	device_disabled: DEVICE_OFF,
	invite_admin_secret_variable_set: SECRET_VARIABLE_SET,
	reviewed_onboarding_stale: "Invitation details changed. Review them again before creating it.",
	recipient_invite_review_unavailable:
		"The invitation review is unavailable. Ask the owner to create a new invitation.",
	recipient_invite_intent_mismatch:
		"The invitation details do not match the reviewed access. Ask the owner to create a new invitation.",
	invite_identity_conflict:
		"This device already belongs to a different Identity. Use a fresh device or ask the owner for the correct invitation.",
	recipient_display_name_invalid:
		"Enter a human-readable Identity name instead of an internal identifier.",
	recipient_display_name_required: "Enter an Identity display name before accepting.",
	recipient_display_name_too_long: "Use an Identity display name with 120 characters or fewer.",
	invite_coordinator_url_refused:
		"This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.",
	[PROJECT_SHARES_PAUSED_CODE]: PROJECT_INVITE_PAUSED,
};

function errorMessage(cause: unknown, fallback: string): string {
	if (!(cause instanceof Error)) return fallback;
	if (cause instanceof api.ProjectInviteAcceptanceError) {
		const guidance: Record<string, string> = {
			device_disabled: DEVICE_OFF,
			invite_admin_secret_variable_set: SECRET_VARIABLE_SET,
			device_display_name_invalid:
				"Enter a human-readable device name instead of an internal identifier.",
			device_display_name_required: "Enter a device display name.",
			device_display_name_too_long: "Use a device display name with 120 characters or fewer.",
			invite_already_bound:
				"This invitation was accepted by another device. Ask the owner to create a new invitation.",
			invite_coordinator_url_refused:
				"This invitation points to a coordinator address codemem does not use. Ask the owner for an invitation from an https:// coordinator.",
			invite_expired: "This invitation expired. Ask the owner to create a new invitation.",
			invite_identity_conflict:
				"This invitation does not match this Identity. Ask the owner to create a new invitation for this recipient.",
			invite_invalid:
				"This invitation is no longer valid. Ask the owner to create a new invitation.",
			inviter_identity_invalid:
				"The owner's device identity could not be verified. Ask the owner to review the share and create a new invitation.",
			project_invite_acceptance_failed:
				"The invitation could not be accepted safely. Retry once, then ask the owner to review the share.",
			project_invite_bootstrap_incomplete:
				"The owner's device is not ready to establish trust yet. Retry once, then ask the owner to review the share.",
			project_invite_self_acceptance_forbidden:
				"The owner cannot accept this recipient invitation on the owner's device.",
			project_invite_trust_state_invalid:
				"The owner's trust setup could not be verified. Ask the owner to review the share.",
			project_sync_enablement_failed:
				"The invitation was accepted, but Project setup could not be enabled because the codemem config is not writable. Make the config writable, then check Sync to finish setup.",
			recipient_display_name_invalid:
				"Enter a human-readable Identity name instead of an internal identifier.",
			recipient_display_name_required: "Enter an Identity display name.",
			recipient_display_name_too_long: "Use an Identity display name with 120 characters or fewer.",
			recipient_identity_in_use:
				"Another device already uses this Identity. On that device, choose Add a device and accept that invitation here. Then accept this invitation again.",
		};
		return guidance[cause.errorCode] ?? fallback;
	}
	return Object.hasOwn(RECIPIENT_INVITE_GUIDANCE, cause.message)
		? (RECIPIENT_INVITE_GUIDANCE[cause.message] ?? fallback)
		: fallback;
}

function memoryLabel(count: number): string {
	return `${count.toLocaleString()} existing ${count === 1 ? "memory" : "memories"}`;
}

function ProjectList({
	preview,
	directOnly,
}: {
	preview: RecipientOnboardingPreviewV1;
	/** The Team's Spaces can hold more Projects than the list. */
	directOnly: boolean;
}) {
	if (preview.projects.length === 0) {
		const none = directOnly
			? "No Projects are shared with this Team directly."
			: "No Projects are currently shared with this Team.";
		return <p className="small">{none}</p>;
	}
	const groups = projectIdentityMemorySummaryGroups(
		preview.projects.map((project) => ({
			canonicalId: project.canonicalProjectIdentity,
			displayName: project.displayName,
			existingMemoryCount: project.existingMemoryCount,
		})),
	);
	return (
		<ul>
			{groups.map((group) => (
				<li key={group.displayName}>
					<strong>{group.displayName}</strong> — {memoryLabel(group.existingMemoryCount)} and future
					activity
					{group.identityCount > 1 ? ` (${group.identityCount} Project identities)` : null}
				</li>
			))}
		</ul>
	);
}

interface ConfirmationProps {
	preview: RecipientOnboardingPreviewV1;
	reader: Reader;
	/** What the sender's review knows about the Team's Spaces. Null when it couldn't be read. */
	spaces?: InvitationSpace[] | null;
}

function NextStepsNote({ note }: { note: NextSteps | undefined }) {
	if (!note) return null;
	return (
		<div role="note">
			<p>
				<strong>{note.lead}</strong>
			</p>
			<ol>
				{note.steps.map((step) => (
					<li key={step}>{step}</li>
				))}
			</ol>
		</div>
	);
}

function SpaceProjects({ spaces }: { spaces: InvitationSpace[] | null }) {
	if (!spaces) return <p role="note">{SPACES_UNREAD}</p>;
	return (
		<>
			<p>
				<strong>Projects in Spaces shared with this Team</strong>
			</p>
			{spaces.length === 0 ? (
				<p className="small">No Spaces are shared with this Team.</p>
			) : (
				<ul>
					{spaces.map((space) => (
						<li key={space.space_id}>
							<strong>{space.name}</strong>
							{space.projects.length === 0 ? (
								<p className="small">No Projects in this Space.</p>
							) : (
								<FiledProjectNames projects={space.projects} />
							)}
						</li>
					))}
				</ul>
			)}
		</>
	);
}

function OtherProjects({ reader }: { reader: Reader }) {
	if (reader === "invited") return <p>{INVITED_LIST_INCOMPLETE}</p>;
	return (
		<p>
			<strong>No other Projects will be shared through this invitation.</strong>
		</p>
	);
}

function TeamConfirmation({ preview, reader, ...props }: ConfirmationProps) {
	const nextSteps = NEXT_STEPS.team_member[reader];
	const team = preview.team?.displayName ?? "this Team";
	// Where an admin manages access, a missing list is one that couldn't be read.
	const spaces = reader === "admin_managed" ? (props.spaces ?? null) : props.spaces;
	const listsSpaces = spaces !== undefined;
	return (
		<div className="sync-dialog-stack">
			<NextStepsNote note={nextSteps} />
			<p>
				<strong>
					Projects shared with {team}
					{listsSpaces ? " directly" : null}
				</strong>
			</p>
			<ProjectList directOnly={listsSpaces || reader === "invited"} preview={preview} />
			{listsSpaces ? <SpaceProjects spaces={spaces} /> : null}
			<p>
				Team members also get Projects that are shared with the Team
				{listsSpaces ? " or added to its Spaces" : null} later.
			</p>
			{listsSpaces ? null : <OtherProjects reader={reader} />}
		</div>
	);
}

function AddDeviceConfirmation({ preview, reader }: ConfirmationProps) {
	const nextSteps = NEXT_STEPS.add_device[reader];
	const direct = preview.projects.filter((project) =>
		project.sources.some((source) => source.kind === "direct"),
	);
	const inherited = preview.projects.filter((project) =>
		project.sources.some((source) => source.kind === "team"),
	);
	return (
		<div className="sync-dialog-stack">
			<NextStepsNote note={nextSteps} />
			<section aria-labelledby="add-device-direct-projects">
				<h3 id="add-device-direct-projects">Direct Projects</h3>
				{direct.length ? (
					<ul>
						{direct.map((project) => (
							<li key={project.canonicalProjectIdentity}>
								{project.displayName} — {memoryLabel(project.existingMemoryCount)} and future
								activity
							</li>
						))}
					</ul>
				) : (
					<p className="small">No Projects are shared directly.</p>
				)}
			</section>
			<section aria-labelledby="add-device-team-projects">
				<h3 id="add-device-team-projects">Projects through Teams</h3>
				{inherited.length ? (
					<ul>
						{inherited.map((project) => {
							const teams = project.sources
								.filter((source) => source.kind === "team")
								.map((source) => source.displayName);
							return (
								<li key={project.canonicalProjectIdentity}>
									{project.displayName} — {memoryLabel(project.existingMemoryCount)} and future
									activity
									{teams.length ? ` through ${teams.join(", ")}` : " through a Team"}
								</li>
							);
						})}
					</ul>
				) : (
					<p className="small">No Projects are inherited through Teams.</p>
				)}
			</section>
			<section aria-labelledby="add-device-excluded-projects">
				<h3 id="add-device-excluded-projects">Not included</h3>
				{preview.excludedProjects.length ? (
					<ul>
						{preview.excludedProjects.map((project) => (
							<li key={project.canonicalProjectIdentity}>
								{project.displayName} — {memoryLabel(project.existingMemoryCount)}
							</li>
						))}
					</ul>
				) : (
					<p className="small">No other Projects are excluded.</p>
				)}
				<p className="small">This device will not receive the Projects listed here.</p>
			</section>
			{preview.projects.length > 0 ? (
				<p className="small" role="note">
					The lists above describe access, not delivery: Project data does not sync to the invited
					device until the Project owner’s device completes access setup for it. Until then, shared
					memories remain on the Identity’s existing devices.
				</p>
			) : null}
		</div>
	);
}

function Confirmation(props: ConfirmationProps) {
	return props.preview.journey === "team" ? (
		<TeamConfirmation {...props} />
	) : (
		<AddDeviceConfirmation {...props} />
	);
}

function SenderConfirmation({
	state,
	preview,
}: {
	state: Pick<InvitationState, "adminAddsAccess" | "teamSpaces">;
	preview: RecipientOnboardingPreviewV1;
}) {
	return (
		<Confirmation
			preview={preview}
			reader={state.adminAddsAccess ? "admin_managed" : "sender"}
			spaces={state.teamSpaces}
		/>
	);
}

function RecipientNameConfirmation({
	error,
	name,
	onChange,
}: {
	error: string;
	name: string;
	onChange: (value: string) => void;
}) {
	return (
		<section aria-labelledby="recipient-onboarding-name-title">
			<h3 id="recipient-onboarding-name-title">Who is accepting</h3>
			<label className="field" htmlFor="recipient-onboarding-name">
				<span>Identity display name</span>
				<input
					aria-describedby={error ? "recipient-onboarding-name-error" : undefined}
					aria-invalid={Boolean(error)}
					id="recipient-onboarding-name"
					onInput={(event) => onChange(event.currentTarget.value)}
					placeholder="Your name — e.g. Alex Rivera"
					value={name}
				/>
			</label>
			{error ? (
				<p className="small" id="recipient-onboarding-name-error" role="alert">
					{error}
				</p>
			) : null}
		</section>
	);
}

function ProjectShareConfirmation({
	deviceName,
	deviceNameError,
	invite,
	onDeviceNameChange,
	onRecipientNameChange,
	recipientName,
	recipientNameError,
}: {
	deviceName: string;
	deviceNameError: string;
	invite: ProjectShareInvite;
	onDeviceNameChange: (value: string) => void;
	onRecipientNameChange: (value: string) => void;
	recipientName: string;
	recipientNameError: string;
}) {
	const projects = invite.projects ?? [];
	return (
		<div className="sync-dialog-stack">
			<section aria-labelledby="project-share-invitation-recipient">
				<h3 id="project-share-invitation-recipient">Who will receive access</h3>
				<p>Review these display names before importing the invitation.</p>
				<label className="field" htmlFor="project-share-recipient-name">
					<span>Identity display name</span>
					<input
						aria-describedby={recipientNameError ? "project-share-recipient-name-error" : undefined}
						aria-invalid={Boolean(recipientNameError)}
						id="project-share-recipient-name"
						onInput={(event) => onRecipientNameChange(event.currentTarget.value)}
						placeholder="Your name — e.g. Alex Rivera"
						value={recipientName}
					/>
				</label>
				{recipientNameError ? (
					<p className="small" id="project-share-recipient-name-error" role="alert">
						{recipientNameError}
					</p>
				) : null}
				<label className="field" htmlFor="project-share-device-name">
					<span>Device display name</span>
					<input
						aria-describedby={deviceNameError ? "project-share-device-name-error" : undefined}
						aria-invalid={Boolean(deviceNameError)}
						id="project-share-device-name"
						onInput={(event) => onDeviceNameChange(event.currentTarget.value)}
						placeholder="This device — e.g. Work Laptop"
						value={deviceName}
					/>
				</label>
				{deviceNameError ? (
					<p className="small" id="project-share-device-name-error" role="alert">
						{deviceNameError}
					</p>
				) : null}
			</section>
			<section aria-labelledby="project-share-invitation-projects">
				<h3 id="project-share-invitation-projects" tabIndex={-1}>
					Exact Projects shared directly
				</h3>
				{invite.inviter_name ? <p>Invitation from {invite.inviter_name}.</p> : null}
				<p>
					You will receive <strong>direct access only</strong> to the exact Projects listed below.
				</p>
				{projects.length ? (
					<ul>
						{projects.map((project, index) => (
							<li key={`${project.display_name}:${index}`}>
								<strong>{project.display_name}</strong> —{" "}
								{memoryLabel(project.existing_memory_count)} and future activity
							</li>
						))}
					</ul>
				) : (
					<p role="alert">
						Project details are unavailable. Ask the owner to create a new invitation before
						accepting.
					</p>
				)}
			</section>
			<p>
				<strong>Accepting this invitation does not join a Team.</strong>
			</p>
			<p>
				<strong>No other Projects are included.</strong>
			</p>
		</div>
	);
}

function ProjectShareResult({ result }: { result: ProjectShareAcceptance }) {
	const restartRequired =
		result.restart_required === true || result.setup_state === "restart_required";
	const pending = result.type === "project_share" && result.status === "pending_setup";
	return (
		<div className="sync-dialog-stack" id="project-share-invitation-result" tabIndex={-1}>
			<ProjectShareResultMessage pending={pending} restartRequired={restartRequired} />
			{result.admin_secret_removed === true ? <p>{ADMIN_SECRET_REMOVED}</p> : null}
		</div>
	);
}

function ProjectShareResultMessage({
	pending,
	restartRequired,
}: {
	pending: boolean;
	restartRequired: boolean;
}) {
	if (restartRequired) {
		return (
			<p role="status">
				<strong>Project setup is pending and codemem must be restarted.</strong> Restart codemem to
				start the sync service. Access remains pending until setup and the first sync finish.
			</p>
		);
	}
	if (pending) {
		return (
			<p role="status">
				<strong>Project setup is pending.</strong> The owner still needs to finish access setup, and
				the Projects will appear after the first sync completes.
			</p>
		);
	}
	return (
		<p role="status">
			The invitation was accepted, but Project setup status could not be confirmed. Check Sync
			before expecting Project data.
		</p>
	);
}

const ACCEPTANCE_TITLES: Record<RecipientAcceptance["kind"], string> = {
	team_member: "Team invitation accepted",
	add_device: "Device added",
	connection: "Device connected",
};

const ACCEPTED_NEXT_STEPS: Record<CreateKind, string> = {
	team_member:
		"If an admin manages access, sign in on this device next, under My Account in Sharing. Then the admin adds you to the Team.",
	add_device:
		"If an admin manages access, sign in on this device next, under My Account in Sharing. The admin may also need to include it.",
};

function acceptanceTitle(result: RecipientAcceptance): string {
	if (result.approvalPending) return "Join request sent";
	return ACCEPTANCE_TITLES[result.kind];
}

function RecipientAcceptanceResult({ result }: { result: RecipientAcceptance }) {
	const showDetail = result.restartRequired || result.kind === "connection";
	const nextSteps = result.kind === "connection" ? null : ACCEPTED_NEXT_STEPS[result.kind];
	const describedBy =
		[
			showDetail ? "recipient-invitation-result-detail" : null,
			nextSteps ? "recipient-invitation-result-next" : null,
			result.deliveryPending ? "recipient-invitation-result-delivery" : null,
			result.adminSecretRemoved ? "recipient-invitation-result-secret" : null,
		]
			.filter(Boolean)
			.join(" ") || undefined;
	return (
		<section
			aria-describedby={describedBy}
			aria-labelledby="recipient-invitation-title"
			className="recipient-policy-invitation-result"
			id="recipient-invitation-result"
			tabIndex={-1}
		>
			<span aria-hidden="true" className="recipient-policy-invitation-result-mark">
				✓
			</span>
			<div className="recipient-policy-invitation-result-copy">
				{showDetail ? <p id="recipient-invitation-result-detail">{result.detail}</p> : null}
				{nextSteps ? <p id="recipient-invitation-result-next">{nextSteps}</p> : null}
				{result.deliveryPending ? (
					<p className="small" id="recipient-invitation-result-delivery">
						Existing shared Projects do not sync to this device until the Project owner’s device
						completes access setup for it.
					</p>
				) : null}
				{result.adminSecretRemoved ? (
					<p id="recipient-invitation-result-secret">{ADMIN_SECRET_REMOVED}</p>
				) : null}
			</div>
		</section>
	);
}

function request(kind: CreateKind, targetId: string): RecipientInvitePreviewRequest {
	return kind === "team_member"
		? { kind, policy_team_id: targetId }
		: { kind, target_identity_id: targetId };
}

/** Devices reviews pairing codes. Handing the code over means nobody retypes it. */
function openPairingReviewInDevices(code: string): void {
	setPendingPairingCode(code);
	window.location.hash = "devices";
}

function useInvitationResultFocus(
	inspected: InspectInviteResult | null,
	projectAcceptance: ProjectShareAcceptance | null,
	recipientAcceptance: RecipientAcceptance | null,
): void {
	useEffect(() => {
		if (recipientAcceptance) {
			document.getElementById("recipient-invitation-result")?.focus();
			return;
		}
		if (projectAcceptance) {
			document.getElementById("project-share-invitation-result")?.focus();
			return;
		}
		if (inspected?.kind === "project_share_invite") {
			document.getElementById("project-share-invitation-projects")?.focus();
		}
	}, [inspected, projectAcceptance, recipientAcceptance]);
}

function useInvitationDialogState(teams: RecipientPolicyIntentGraphV1["teams"]) {
	const [mode, setMode] = useState<DialogMode | null>(null);
	const [kind, setKind] = useState<CreateKind>("team_member");
	const [targetId, setTargetId] = useState(teams[0]?.teamId ?? "");
	const [invite, setInvite] = useState("");
	return { mode, setMode, kind, setKind, targetId, setTargetId, invite, setInvite };
}

function useInvitationReviewState() {
	const [preview, setPreview] = useState<RecipientOnboardingPreviewV1 | null>(null);
	const [adminAddsAccess, setAdminAddsAccess] = useState(false);
	const [teamSpaces, setTeamSpaces] = useState<InvitationSpace[] | null | undefined>();
	const [inspected, setInspected] = useState<InspectInviteResult | null>(null);
	const [projectAcceptance, setProjectAcceptance] = useState<ProjectShareAcceptance | null>(null);
	const [recipientAcceptance, setRecipientAcceptance] = useState<RecipientAcceptance | null>(null);
	const [recipientName, setRecipientName] = useState("");
	const [projectRecipientName, setProjectRecipientName] = useState("");
	const [projectDeviceName, setProjectDeviceName] = useState("");
	return {
		preview,
		setPreview,
		adminAddsAccess,
		setAdminAddsAccess,
		teamSpaces,
		setTeamSpaces,
		inspected,
		setInspected,
		projectAcceptance,
		setProjectAcceptance,
		recipientAcceptance,
		setRecipientAcceptance,
		recipientName,
		setRecipientName,
		projectRecipientName,
		setProjectRecipientName,
		projectDeviceName,
		setProjectDeviceName,
	};
}

function useInvitationFeedbackState() {
	const [created, setCreated] = useState<CreatedRecipientInvite | null>(null);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState("");
	const [error, setError] = useState("");
	return { created, setCreated, busy, setBusy, status, setStatus, error, setError };
}

function useInvitationRefs() {
	return {
		returnFocus: useRef<HTMLElement | null>(null),
		inviteRevision: useRef(0),
		inviteValue: useRef(""),
		accepting: useRef(false),
	};
}

function useInvitationState(teams: RecipientPolicyIntentGraphV1["teams"]) {
	const dialog = useInvitationDialogState(teams);
	const review = useInvitationReviewState();
	const feedback = useInvitationFeedbackState();
	const refs = useInvitationRefs();
	useInvitationResultFocus(review.inspected, review.projectAcceptance, review.recipientAcceptance);
	return { ...dialog, ...review, ...feedback, ...refs };
}

type InvitationState = ReturnType<typeof useInvitationState>;

function useInvitationControls(
	state: InvitationState,
	teams: RecipientPolicyIntentGraphV1["teams"],
	identities: RecipientPolicyIntentGraphV1["identities"],
) {
	const reset = () => {
		state.inviteRevision.current += 1;
		state.inviteValue.current = "";
		state.accepting.current = false;
		state.setInvite("");
		state.setPreview(null);
		state.setInspected(null);
		state.setProjectAcceptance(null);
		state.setRecipientAcceptance(null);
		state.setRecipientName("");
		state.setProjectRecipientName("");
		state.setProjectDeviceName("");
		state.setCreated(null);
		state.setStatus("");
		state.setError("");
	};
	const open = (nextMode: DialogMode, trigger: HTMLElement) => {
		reset();
		state.returnFocus.current = trigger;
		state.setMode(nextMode);
	};
	const close = () => {
		if (state.busy) return;
		state.setMode(null);
		reset();
	};
	const updateInvite = (nextInvite: string) => {
		state.inviteRevision.current += 1;
		state.inviteValue.current = nextInvite;
		state.setInvite(nextInvite);
	};
	const chooseKind = (nextKind: CreateKind, target?: string) => {
		state.setKind(nextKind);
		state.setTargetId(
			target ??
				(nextKind === "team_member" ? (teams[0]?.teamId ?? "") : (identities[0]?.identityId ?? "")),
		);
		reset();
	};
	return { reset, open, close, updateInvite, chooseKind };
}

type InvitationControls = ReturnType<typeof useInvitationControls>;

async function reviewCreateInvitation(state: InvitationState): Promise<void> {
	if (!state.targetId) return;
	state.setBusy(true);
	state.setError("");
	state.setStatus("Reviewing invitation…");
	try {
		const result = await api.previewRecipientInvite(request(state.kind, state.targetId));
		state.setPreview(result.preview);
		state.setAdminAddsAccess(result.admin_adds_access === true);
		state.setTeamSpaces(result.team_spaces);
		state.setStatus(REVIEW_READY);
	} catch (cause) {
		state.setError(errorMessage(cause, "Unable to review this invitation."));
		state.setStatus("");
	} finally {
		state.setBusy(false);
	}
}

async function createRecipientInvitation(state: InvitationState): Promise<void> {
	if (!state.preview) return;
	state.setBusy(true);
	state.setError("");
	state.setStatus("Creating invitation…");
	try {
		const result = await api.createRecipientInvite({
			...request(state.kind, state.targetId),
			reviewed_onboarding_digest: state.preview.reviewedOnboardingDigest,
		});
		state.setCreated(result);
		state.setStatus("Invitation created.");
	} catch (cause) {
		if (cause instanceof Error && cause.message === "reviewed_onboarding_stale") {
			state.setPreview(null);
		}
		state.setError(errorMessage(cause, "Unable to create this invitation."));
		state.setStatus("");
	} finally {
		state.setBusy(false);
	}
}

/** Read out by screen readers. On screen, the review itself is the status. */
const REVIEW_READY = "Review ready.";

function inspectionStatus(result: InspectInviteResult): string {
	if (result.kind === "pair") {
		return "This is a device pairing code. Review it in Devices before trusting that device.";
	}
	return REVIEW_READY;
}

function applyInspectedNames(state: InvitationState, result: InspectInviteResult): void {
	if (result.kind === "team_member") {
		state.setRecipientName(humanProvidedNameOrEmpty(result.recipient_name));
		return;
	}
	if (result.kind === "project_share_invite") {
		state.setProjectRecipientName(humanProvidedNameOrEmpty(result.recipient_name));
		state.setProjectDeviceName(humanProvidedNameOrEmpty(result.device_name));
	}
}

async function inspectRecipientInvitation(state: InvitationState): Promise<void> {
	const reviewedInvite = state.inviteValue.current.trim();
	const reviewedRevision = state.inviteRevision.current;
	if (!reviewedInvite) {
		state.setError("Paste an invitation first.");
		return;
	}
	const isCurrentInspection = () =>
		state.inviteRevision.current === reviewedRevision &&
		state.inviteValue.current.trim() === reviewedInvite;
	state.setBusy(true);
	state.setError("");
	state.setStatus("Reviewing invitation…");
	try {
		const result = await api.inspectCoordinatorInvite(reviewedInvite);
		if (!isCurrentInspection()) return;
		state.setInspected(result);
		applyInspectedNames(state, result);
		state.setStatus(inspectionStatus(result));
	} catch (cause) {
		if (!isCurrentInspection()) return;
		state.setError(errorMessage(cause, "Unable to review this invitation."));
		state.setStatus("");
	} finally {
		state.setBusy(false);
	}
}

/** True when the value was a link of the new kind and needs no review here. */
async function openInvitationLink(
	state: InvitationState,
	team: TeamInvitationControls,
): Promise<boolean> {
	const link = state.inviteValue.current.trim();
	if (!PERSON_INVITATION_LINKS_ACCEPTED || !isTeamInvitationLink(link)) return false;
	state.setBusy(true);
	state.setError("");
	try {
		const result = await team.open(link);
		if (result.kind === "opened") state.setMode(null);
		if (result.kind === "refused") state.setError(result.text);
		return true;
	} finally {
		state.setBusy(false);
	}
}

type AcceptableInspection = Exclude<InspectInviteResult, { kind: "pair" }>;

function canAcceptInvitation(
	state: InvitationState,
	inspected: InspectInviteResult,
): inspected is AcceptableInspection {
	if (state.busy || state.accepting.current) return false;
	if (state.recipientAcceptance || inspected.kind === "pair") return false;
	if (inspected.kind === "project_share_invite" && !(inspected.projects?.length ?? 0)) return false;
	if (
		inspected.kind === "project_share_invite" &&
		(displayNameError(state.projectRecipientName, "Identity display name") ||
			displayNameError(state.projectDeviceName, "Device display name"))
	) {
		return false;
	}
	if (
		inspected.kind === "team_member" &&
		displayNameError(state.recipientName, "Identity display name")
	) {
		return false;
	}
	return true;
}

async function importInspectedInvitation(
	state: InvitationState,
	inspected: AcceptableInspection,
): Promise<ImportInviteResult> {
	if (inspected.kind === "legacy_team_invite") {
		return acceptCoordinatorInvite(state.invite.trim(), {}, inspected.kind);
	}
	if (inspected.kind === "project_share_invite") {
		return acceptCoordinatorInvite(
			state.invite.trim(),
			{
				recipient_name: state.projectRecipientName.trim(),
				device_name: state.projectDeviceName.trim(),
			},
			inspected.kind,
		);
	}
	const recipientName =
		inspected.kind === "team_member" ? { recipient_name: state.recipientName.trim() } : {};
	return acceptCoordinatorInvite(
		state.invite.trim(),
		{
			...recipientName,
			device_name: inspected.device_name,
			reviewed_onboarding_digest: inspected.onboarding.reviewedOnboardingDigest,
		},
		inspected.kind,
	);
}

function connectionAcceptanceFor(result: ImportInviteResult): RecipientAcceptance {
	const approvalPending = result.status === "pending";
	return {
		kind: "connection",
		restartRequired: false,
		approvalPending,
		detail: approvalPending
			? "A coordinator admin must approve this device. Nothing was shared, and you were not added to a Team."
			: "This device is connected to the coordinator. Nothing was shared, and you were not added to a Team.",
		deliveryPending: false,
		adminSecretRemoved: result.admin_secret_removed === true,
	};
}

function recipientAcceptanceFor(
	inspected: Extract<AcceptableInspection, { kind: "team_member" | "add_device" }>,
	result: ImportInviteResult,
): RecipientAcceptance {
	const restartRequired =
		result.restart_required === true || result.setup_state === "restart_required";
	return {
		kind: inspected.kind,
		restartRequired,
		detail:
			inspected.kind === "team_member"
				? "Restart codemem to finish accepting this invitation."
				: "Restart codemem to finish adding this device.",
		deliveryPending:
			inspected.kind === "add_device" && (inspected.onboarding?.projects?.length ?? 0) > 0,
		adminSecretRemoved: result.admin_secret_removed === true,
	};
}

const ACCEPT_FAILURE_FALLBACKS: Record<AcceptableInspection["kind"], string> = {
	project_share_invite:
		"Unable to accept this Project invitation. Ask the owner to create a new invitation, then try again.",
	legacy_team_invite:
		"This device was not connected. Check that it can reach the coordinator and accept again, or ask for a new code.",
	team_member: "Unable to accept this invitation.",
	add_device: "Unable to accept this invitation.",
};

function acceptFailureFallback(kind: AcceptableInspection["kind"]): string {
	return ACCEPT_FAILURE_FALLBACKS[kind];
}

async function acceptRecipientInvitation(state: InvitationState): Promise<void> {
	const inspected = state.inspected;
	if (!inspected || !canAcceptInvitation(state, inspected)) return;
	state.accepting.current = true;
	state.setBusy(true);
	state.setError("");
	state.setStatus("Accepting invitation…");
	try {
		const result = await importInspectedInvitation(state, inspected);
		if (inspected.kind === "project_share_invite") {
			state.setProjectAcceptance(normalizeProjectShareAcceptance(result));
		} else if (inspected.kind === "legacy_team_invite") {
			state.setRecipientAcceptance(connectionAcceptanceFor(result));
		} else {
			state.setRecipientAcceptance(recipientAcceptanceFor(inspected, result));
		}
		state.setStatus("");
	} catch (cause) {
		state.accepting.current = false;
		state.setError(errorMessage(cause, acceptFailureFallback(inspected.kind)));
		state.setStatus("");
	} finally {
		state.setBusy(false);
	}
}

async function copyCreatedInvitation(state: InvitationState): Promise<void> {
	const value = state.created?.invite.link || state.created?.invite.encoded || "";
	if (!value) {
		state.setError("The invitation text is unavailable.");
		return;
	}
	try {
		await navigator.clipboard.writeText(value);
		state.setStatus("Invitation copied.");
	} catch {
		state.setError("Unable to copy the invitation.");
	}
}

function useInvitationActions(state: InvitationState, team: TeamInvitationControls) {
	const reviewCreate = () => reviewCreateInvitation(state);
	const create = () => createRecipientInvitation(state);
	const inspect = async () => {
		if (!(await openInvitationLink(state, team))) await inspectRecipientInvitation(state);
	};
	const accept = () => acceptRecipientInvitation(state);
	const copy = () => copyCreatedInvitation(state);
	return { reviewCreate, create, inspect, accept, copy };
}

type InvitationActions = ReturnType<typeof useInvitationActions>;

function InvitationLanding({
	teams,
	identities,
	controls,
	dialog,
	team,
}: {
	teams: RecipientPolicyIntentGraphV1["teams"];
	identities: RecipientPolicyIntentGraphV1["identities"];
	controls: InvitationControls;
	team: TeamInvitationControls;
	dialog: ComponentChildren;
}) {
	return (
		<div className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
			<article className="peer-card peer-card--padded recipient-policy-sharing-card">
				<h3>Invite someone</h3>
				<div className="peer-actions recipient-policy-sharing-responsive-actions">
					<button
						className="settings-save recipient-policy-sharing-target-24"
						disabled={teams.length === 0}
						onClick={(event) => {
							controls.chooseKind("team_member");
							controls.open("create", event.currentTarget);
						}}
						type="button"
					>
						Invite a teammate
					</button>
					<button
						className="settings-button recipient-policy-sharing-target-24"
						disabled={identities.length === 0}
						onClick={(event) => {
							controls.chooseKind("add_device");
							controls.open("create", event.currentTarget);
						}}
						type="button"
					>
						Add a device
					</button>
					<button
						className="settings-button recipient-policy-sharing-target-24"
						onClick={() => openProjectShareFlow()}
						type="button"
					>
						{EXACT_PROJECT_SHARES_PAUSED ? PROJECT_SHARES_PAUSED_ACTION : "Share specific projects"}
					</button>
				</div>
				{teams.length === 0 && identities.length === 0 ? (
					<p className="small" role="status">
						No active Teams or Identities are available.
					</p>
				) : null}
			</article>
			<article className="peer-card peer-card--padded recipient-policy-sharing-card">
				<h3>Accept an invite</h3>
				<TeamInvitationStatus controls={team} />
				<button
					className="settings-button recipient-policy-sharing-target-24"
					onClick={(event) => controls.open("accept", event.currentTarget)}
					type="button"
				>
					Review an invite
				</button>
			</article>
			{dialog}
		</div>
	);
}

function InvitationDialogInput({
	state,
	controls,
	teams,
	identities,
}: {
	state: InvitationState;
	controls: InvitationControls;
	teams: RecipientPolicyIntentGraphV1["teams"];
	identities: RecipientPolicyIntentGraphV1["identities"];
}) {
	if (state.mode === "create" && !state.preview && !state.created) {
		const choices = state.kind === "team_member" ? teams : identities;
		return (
			<label className="field" htmlFor="recipient-invitation-target">
				<span>{state.kind === "team_member" ? "Team" : "Identity"}</span>
				<NativeSelect
					id="recipient-invitation-target"
					onChange={(event) => state.setTargetId(event.currentTarget.value)}
					value={state.targetId}
				>
					{state.kind === "team_member" && !state.targetId ? (
						<option disabled value="">
							{teams.length > 0 ? "Choose a Team" : "No active Teams"}
						</option>
					) : null}
					{choices.map((item) => (
						<option
							key={"teamId" in item ? item.teamId : item.identityId}
							value={"teamId" in item ? item.teamId : item.identityId}
						>
							{item.displayName}
						</option>
					))}
				</NativeSelect>
			</label>
		);
	}
	if (state.mode === "accept" && !state.inspected && !state.recipientAcceptance) {
		return (
			<label className="field" htmlFor="recipient-invitation-value">
				<span>Invitation</span>
				<textarea
					id="recipient-invitation-value"
					onInput={(event) => {
						controls.updateInvite(event.currentTarget.value);
						state.setInspected(null);
						state.setProjectAcceptance(null);
						state.setStatus("");
						state.setError("");
					}}
					rows={5}
					value={state.invite}
				/>
			</label>
		);
	}
	return null;
}

function InvitationDialogReview({ state }: { state: InvitationState }) {
	const recipientPreview =
		state.inspected?.kind === "team_member" || state.inspected?.kind === "add_device"
			? state.inspected.onboarding
			: null;
	const projectShareInvite =
		state.inspected?.kind === "project_share_invite" ? state.inspected : null;
	const recipientNameError =
		state.inspected?.kind === "team_member"
			? displayNameError(state.recipientName, "Identity display name")
			: "";
	const projectRecipientNameError = projectShareInvite
		? displayNameError(state.projectRecipientName, "Identity display name")
		: "";
	const projectDeviceNameError = projectShareInvite
		? displayNameError(state.projectDeviceName, "Device display name")
		: "";
	return (
		<>
			{state.preview ? <SenderConfirmation state={state} preview={state.preview} /> : null}
			{recipientPreview && !state.recipientAcceptance ? (
				<Confirmation preview={recipientPreview} reader="invited" />
			) : null}
			{state.inspected?.kind === "team_member" && !state.recipientAcceptance ? (
				<RecipientNameConfirmation
					error={recipientNameError}
					name={state.recipientName}
					onChange={(value) => {
						state.setRecipientName(value);
						state.setError("");
					}}
				/>
			) : null}
			{projectShareInvite && !state.projectAcceptance ? (
				<ProjectShareConfirmation
					deviceName={state.projectDeviceName}
					deviceNameError={projectDeviceNameError}
					invite={projectShareInvite}
					onDeviceNameChange={(value) => {
						state.setProjectDeviceName(value);
						state.setError("");
					}}
					onRecipientNameChange={(value) => {
						state.setProjectRecipientName(value);
						state.setError("");
					}}
					recipientName={state.projectRecipientName}
					recipientNameError={projectRecipientNameError}
				/>
			) : null}
			{state.projectAcceptance ? <ProjectShareResult result={state.projectAcceptance} /> : null}
			{state.recipientAcceptance ? (
				<RecipientAcceptanceResult result={state.recipientAcceptance} />
			) : null}
		</>
	);
}

function CreatedInvitation({
	state,
	actions,
}: {
	state: InvitationState;
	actions: InvitationActions;
}) {
	return (
		<div>
			<p>Share the invitation with the recipient.</p>
			{state.adminAddsAccess && state.kind === "team_member" ? (
				<p>
					After they accept and sign in, open People and devices on the Team and choose Add people.
				</p>
			) : null}
			<button
				className="settings-button sync-dialog-confirm"
				onClick={() => void actions.copy()}
				type="button"
			>
				Copy invitation
			</button>
		</div>
	);
}

function InvitationDialogMessages({
	state,
	actions,
}: {
	state: InvitationState;
	actions: InvitationActions;
}) {
	return (
		<>
			{state.created ? <CreatedInvitation actions={actions} state={state} /> : null}
			{state.inspected?.kind === "legacy_team_invite" && !state.recipientAcceptance ? (
				<p>{CONNECTION_ONLY_NOTE}</p>
			) : null}
			{state.inspected?.kind === "pair" ? (
				<div>
					<p>
						Devices shows the device this code belongs to so you can check it before trusting it.
						The code is already filled in.
					</p>
					<button
						className="settings-button sync-dialog-confirm"
						onClick={() => {
							const code = state.invite.trim();
							// Close first so the dialog does not cover Devices.
							state.setMode(null);
							openPairingReviewInDevices(code);
						}}
						type="button"
					>
						Review in Devices
					</button>
				</div>
			) : null}
			<p
				aria-live="polite"
				className={state.status === REVIEW_READY ? "sr-only" : "small"}
				role="status"
			>
				{state.status}
			</p>
			{state.error ? (
				<p aria-live="assertive" role="alert">
					{state.error}
				</p>
			) : null}
		</>
	);
}

function InvitationDialogBody({
	state,
	controls,
	actions,
	teams,
	identities,
}: {
	state: InvitationState;
	controls: InvitationControls;
	actions: InvitationActions;
	teams: RecipientPolicyIntentGraphV1["teams"];
	identities: RecipientPolicyIntentGraphV1["identities"];
}) {
	return (
		<div className="modal-body">
			<InvitationDialogInput
				controls={controls}
				identities={identities}
				state={state}
				teams={teams}
			/>
			<InvitationDialogReview state={state} />
			<InvitationDialogMessages actions={actions} state={state} />
		</div>
	);
}

function invitationDialogTitle(state: InvitationState): string {
	if (state.recipientAcceptance) return acceptanceTitle(state.recipientAcceptance);
	if (state.projectAcceptance) return "Project invitation accepted";
	if (state.mode === "create") return "Create invitation";
	return "Review invitation";
}

function createInvitationActionButton(
	state: InvitationState,
	actions: InvitationActions,
): ComponentChildren {
	let label = "Review invitation";
	if (state.busy) label = "Working…";
	else if (state.preview) label = "Create invitation";
	return (
		<button
			className="settings-button sync-dialog-confirm"
			disabled={state.busy || !state.targetId}
			onClick={() => void (state.preview ? actions.create() : actions.reviewCreate())}
			type="button"
		>
			{label}
		</button>
	);
}

function reviewInvitationActionButton(
	state: InvitationState,
	actions: InvitationActions,
): ComponentChildren {
	return (
		<button
			className="settings-button sync-dialog-confirm"
			disabled={state.busy}
			onClick={() => void actions.inspect()}
			type="button"
		>
			{state.busy ? "Reviewing…" : "Review invitation"}
		</button>
	);
}

function acceptInvitationActionButton(
	state: InvitationState,
	actions: InvitationActions,
): ComponentChildren {
	const recipientPreview =
		state.inspected?.kind === "team_member" ||
		state.inspected?.kind === "add_device" ||
		state.inspected?.kind === "legacy_team_invite";
	const projectShareInvite = state.inspected?.kind === "project_share_invite";
	if (
		state.recipientAcceptance ||
		state.projectAcceptance ||
		(!recipientPreview && !projectShareInvite)
	)
		return null;
	const recipientNameError =
		state.inspected?.kind === "team_member"
			? displayNameError(state.recipientName, "Identity display name")
			: "";
	const projectRecipientNameError = projectShareInvite
		? displayNameError(state.projectRecipientName, "Identity display name")
		: "";
	const projectDeviceNameError = projectShareInvite
		? displayNameError(state.projectDeviceName, "Device display name")
		: "";
	const missingProjectDetails =
		state.inspected?.kind === "project_share_invite" && !state.inspected.projects?.length;
	const invalidProject =
		projectShareInvite &&
		(missingProjectDetails || projectRecipientNameError || projectDeviceNameError);
	let label = "Accept invitation";
	if (state.busy) label = "Accepting…";
	else if (projectShareInvite) label = "Accept Project access";
	return (
		<button
			className="settings-button sync-dialog-confirm"
			disabled={state.busy || Boolean(recipientNameError) || Boolean(invalidProject)}
			onClick={() => void actions.accept()}
			type="button"
		>
			{label}
		</button>
	);
}

function invitationActionButton({
	state,
	actions,
}: {
	state: InvitationState;
	actions: InvitationActions;
}): ComponentChildren {
	if (state.mode === "create" && !state.created)
		return createInvitationActionButton(state, actions);
	if (state.mode === "accept" && !state.inspected && !state.recipientAcceptance) {
		return reviewInvitationActionButton(state, actions);
	}
	return acceptInvitationActionButton(state, actions);
}

function InvitationDialogFooter({
	state,
	controls,
	actions,
}: {
	state: InvitationState;
	controls: InvitationControls;
	actions: InvitationActions;
}) {
	const done = state.created || state.projectAcceptance || state.recipientAcceptance;
	return (
		<div className="modal-footer recipient-policy-sharing-responsive-actions">
			<button
				className="settings-button"
				disabled={state.busy}
				onClick={controls.close}
				type="button"
			>
				{done ? "Done" : "Cancel"}
			</button>
			{invitationActionButton({ actions, state })}
		</div>
	);
}

function InvitationDialog({
	state,
	controls,
	actions,
	teams,
	identities,
}: {
	state: InvitationState;
	controls: InvitationControls;
	actions: InvitationActions;
	teams: RecipientPolicyIntentGraphV1["teams"];
	identities: RecipientPolicyIntentGraphV1["identities"];
}) {
	return (
		<RadixDialog
			ariaLabelledby="recipient-invitation-title"
			contentClassName="modal recipient-policy-invitation-dialog"
			contentId="recipientInvitationDialog"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				state.returnFocus.current?.focus();
				state.returnFocus.current = null;
			}}
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				document.getElementById("recipient-invitation-title")?.focus();
			}}
			onOpenChange={(nextOpen) => {
				if (!nextOpen) controls.close();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="recipientInvitationDialogBackdrop"
		>
			<div aria-busy={state.busy} className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id="recipient-invitation-title" tabIndex={-1}>
						{invitationDialogTitle(state)}
					</h2>
					<DialogCloseButton
						ariaLabel="Close invitation"
						className="modal-close-button recipient-policy-sharing-target-24"
						disabled={state.busy}
						onClick={controls.close}
					/>
				</div>
				<InvitationDialogBody
					actions={actions}
					controls={controls}
					identities={identities}
					state={state}
					teams={teams}
				/>
				<InvitationDialogFooter actions={actions} controls={controls} state={state} />
			</div>
		</RadixDialog>
	);
}

function useInvitationCreateRequests(
	controls: InvitationControls,
	teams: RecipientPolicyIntentGraphV1["teams"],
	identities: RecipientPolicyIntentGraphV1["identities"],
) {
	useEffect(() => {
		const openCreate = ({ kind, fromAddPeople }: CreateRequest) => {
			pendingInvitationCreate = null;
			const hasTargets = kind === "team_member" ? teams.length > 0 : identities.length > 0;
			if (!fromAddPeople && !hasTargets) return;
			// A Space isn't an invitation target. Only preselect the exact Team the admin came from.
			const team = fromAddPeople && teams.find(({ teamId }) => teamId === fromAddPeople.teamId);
			controls.chooseKind(kind, fromAddPeople ? (team?.teamId ?? "") : undefined);
			controls.open(
				"create",
				document.getElementById("recipient-policy-sharing-tab-invitations") ?? document.body,
			);
		};
		const onRequest = (event: Event) => openCreate((event as CustomEvent<CreateRequest>).detail);
		window.addEventListener(OPEN_INVITATION_CREATE_EVENT, onRequest);
		if (pendingInvitationCreate) openCreate(pendingInvitationCreate);
		return () => window.removeEventListener(OPEN_INVITATION_CREATE_EVENT, onRequest);
	});
}

export function RecipientPolicyInvitations({ intent }: { intent: RecipientPolicyIntentGraphV1 }) {
	const teams = intent.teams.filter((team) => team.status === "active");
	const identities = intent.identities.filter((identity) => identity.status === "active");
	const state = useInvitationState(teams);
	const controls = useInvitationControls(state, teams, identities);
	useInvitationCreateRequests(controls, teams, identities);
	const team = useTeamInvitation();
	const actions = useInvitationActions(state, team);
	const dialog = state.mode ? (
		<InvitationDialog
			actions={actions}
			controls={controls}
			identities={identities}
			state={state}
			teams={teams}
		/>
	) : null;
	return (
		<InvitationLanding
			controls={controls}
			dialog={
				<>
					{dialog}
					<TeamInvitationDialog controls={team} />
				</>
			}
			identities={identities}
			team={team}
			teams={teams}
		/>
	);
}
