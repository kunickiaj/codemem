import { type ComponentChildren, h, render } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { LoadingCardList } from "../components/LoadingCardList";
import { Chip } from "../components/primitives/chip";
import { TextInput } from "../components/primitives/text-input";
import { RelativeTime } from "../components/RelativeTime";
import type { AccountView } from "../lib/api/account";
import { hasSpacePlacementPreview } from "../lib/api/space-placement";
import type {
	DeviceIdentityInventoryV1,
	LegacyTeamSetupPendingCandidateSummaryV1,
	LegacyTeamSetupSummaryResponseV1,
	RecipientPolicyIntentGraphV1,
	RecipientPolicyTeamCreateResultV1,
} from "../lib/api/sync";
import { deviceIdentityAttentionItems } from "../lib/device-identity-inventory";
import {
	projectDisplayNameKey,
	projectIdentitySummaryGroups,
} from "../lib/project-identity-presentation";
import { ProvenanceChip } from "./feed/components/ProvenanceChip";
import { TagChip } from "./feed/components/TagChip";
import { MyAccount } from "./my-account";
import {
	defaultReceivedProjectActions,
	type ReceivedProjectActions,
	ReceivedProjectOnThisDevice,
} from "./received-project-on-this-device";
import { RecipientPolicyInvitations } from "./recipient-policy-invitations";
import {
	openRecipientPolicyManagement,
	type RecipientPolicyManagementProject,
} from "./recipient-policy-management";
import {
	type PersonMergeTarget,
	type PersonSettingsActions,
	RecipientPolicyPersonSettings,
} from "./recipient-policy-person-settings";
import type { ReceivedProjectShare } from "./recipient-policy-projects";
import { type CoordinatorAccess, RecipientPolicyTeamCreate } from "./recipient-policy-team-create";
import { RecipientPolicyTeamDevices } from "./recipient-policy-team-devices";
import {
	RecipientPolicyTeamMemberRemoval,
	type TeamMemberRemovalActions,
} from "./recipient-policy-team-member-removal";
import { RecipientPolicyTeamSettings } from "./recipient-policy-team-settings";
import { SharingSpaces } from "./sharing-spaces";
import { teamSetupRecoveryReason } from "./team-setup-recovery";

export interface RecipientPolicySharingOptions {
	loading?: boolean;
	loadError?: boolean;
	refreshError?: boolean;
	deviceInventoryUnavailable?: boolean;
	received?: ReceivedProjectShare[];
	/** Stops and resumes a received Project on this device; tests replace it. */
	receivedActions?: ReceivedProjectActions;
	/** Reloads after this device stops or resumes a received Project. */
	onReceivedChanged?: () => Promise<unknown> | unknown;
	deviceInventory?: DeviceIdentityInventoryV1;
	onOpenTeamSetup?: (candidateRef: string) => void;
	onReviewDevices?: (deviceId?: string) => void;
	onTeamRenamed?: () => Promise<unknown> | unknown;
	onPeopleChanged?: () => Promise<unknown> | unknown;
	/** True only when this device holds the coordinator admin secret. */
	accessChangesAllowed?: boolean;
	/** What this device can do on the coordinator; decides whether Create Team is available. */
	coordinatorAccess?: CoordinatorAccess;
	onTeamCreated?: () => Promise<unknown> | unknown;
	createTeam?: (displayName: string) => Promise<RecipientPolicyTeamCreateResultV1>;
	personActions?: PersonSettingsActions;
	renameTeam?: typeof import("../lib/api/sync").renameRecipientPolicyTeam;
	/** Teams whose coordinator group is a conflict. Their cards show a warning. */
	teamGroupConflicts?: string[];
	onTeamMemberRemoved?: () => Promise<unknown> | unknown;
	teamMemberRemovalActions?: TeamMemberRemovalActions;
	coordinatorEnrollmentIssueCount?: number;
	teamSetupSummary?: LegacyTeamSetupSummaryResponseV1;
	teamSetupLoading?: boolean;
	teamSetupUnavailable?: boolean;
}

type PendingTeamSetupStatus = LegacyTeamSetupPendingCandidateSummaryV1["status"];

const TEAM_SETUP_STATUS_LABELS: Record<PendingTeamSetupStatus, string> = {
	needs_setup: "Ready to review",
	in_progress: "Setup in progress",
	stale: "Setup needs a fresh review",
};

const TEAM_SETUP_STATUS_CLASSES: Record<PendingTeamSetupStatus, string> = {
	needs_setup: "needs_attention",
	in_progress: "suggested",
	stale: "needs_attention",
};

// Safari/VoiceOver can drop list semantics when CSS removes native markers.
const EXPLICIT_LIST_ROLE = { role: "list" } as const;
const EXPLICIT_LIST_ITEM_ROLE = { role: "listitem" } as const;

function teamSetupStatusLabel(status: unknown): string {
	return typeof status === "string" && Object.hasOwn(TEAM_SETUP_STATUS_LABELS, status)
		? TEAM_SETUP_STATUS_LABELS[status as PendingTeamSetupStatus]
		: "Ready to review";
}

function teamSetupStatusClass(status: unknown): string {
	return typeof status === "string" && Object.hasOwn(TEAM_SETUP_STATUS_CLASSES, status)
		? TEAM_SETUP_STATUS_CLASSES[status as PendingTeamSetupStatus]
		: "needs_attention";
}

interface TeamSetupCandidateGroup {
	displayName: string;
	candidates: LegacyTeamSetupPendingCandidateSummaryV1[];
}

function teamSetupCandidateGroups(
	candidates: LegacyTeamSetupPendingCandidateSummaryV1[],
): TeamSetupCandidateGroup[] {
	const groups = new Map<string, TeamSetupCandidateGroup>();
	for (const candidate of candidates) {
		const key = candidate.displayName.trim().toLowerCase();
		const group = groups.get(key);
		if (group) groups.set(key, { ...group, candidates: [...group.candidates, candidate] });
		else groups.set(key, { displayName: candidate.displayName, candidates: [candidate] });
	}
	return [...groups.values()].map((group) => ({
		...group,
		candidates: [...group.candidates].sort((left, right) =>
			left.candidateRef < right.candidateRef ? -1 : left.candidateRef > right.candidateRef ? 1 : 0,
		),
	}));
}

function TeamSetupCandidateStatus({
	candidate,
}: {
	candidate: LegacyTeamSetupPendingCandidateSummaryV1;
}) {
	const statusClass = candidate.blockingError
		? "needs_attention"
		: teamSetupStatusClass(candidate.status);
	return (
		<span className="recipient-policy-sharing-team-setup-status">
			<span className={`project-status-badge ${statusClass}`.trim()}>
				{candidate.blockingError ? "Needs recovery" : teamSetupStatusLabel(candidate.status)}
			</span>{" "}
			{candidate.blockingError ? (
				<span className="small">{teamSetupRecoveryReason(candidate)}</span>
			) : null}
		</span>
	);
}

function TeamSetupOverview({
	candidates,
	onOpenTeamSetup,
}: {
	candidates: LegacyTeamSetupPendingCandidateSummaryV1[];
	onOpenTeamSetup?: (candidateRef: string) => void;
}) {
	if (candidates.length === 0) return null;
	const groups = teamSetupCandidateGroups(candidates);
	return (
		<aside
			aria-labelledby="sharing-team-setup-heading"
			className="peer-card peer-card--padded recipient-policy-sharing-attention"
		>
			<h3 id="sharing-team-setup-heading">Teams to finish setting up</h3>
			<p>Confirm who uses each device and which Projects each Team shares, then finish setup.</p>
			<ul
				{...EXPLICIT_LIST_ROLE}
				className="recipient-policy-sharing-team-setup-list"
				aria-label="Team setup status"
			>
				{groups.map((group) => (
					<li
						{...EXPLICIT_LIST_ITEM_ROLE}
						className="recipient-policy-sharing-team-setup-group"
						key={group.displayName}
					>
						{group.candidates.length > 1 ? (
							<div className="recipient-policy-sharing-team-setup-group-title">
								<strong>{group.displayName}</strong>
								<span className="small">{group.candidates.length} Teams</span>
							</div>
						) : null}
						<div className="recipient-policy-sharing-team-setup-rows">
							{group.candidates.map((candidate, index) => {
								const ordinal = `${index + 1} of ${group.candidates.length}`;
								const safeSummary = `${countLabel(candidate.deviceCount, "device")}, ${countLabel(candidate.projectCount, "Project")}`;
								const action = candidate.blockingError
									? "View recovery details"
									: "Finish setting up";
								const actionLabel =
									group.candidates.length > 1
										? `${action} ${group.displayName} ${ordinal}: ${safeSummary}`
										: `${action} ${candidate.displayName}: ${safeSummary}`;
								return (
									<div
										className="recipient-policy-sharing-team-setup-row"
										key={candidate.candidateRef}
									>
										<span className="recipient-policy-sharing-team-setup-label">
											{group.candidates.length > 1 ? (
												<span className="small">
													Team {ordinal} · {safeSummary}
												</span>
											) : (
												<>
													<strong>{candidate.displayName}</strong>
													<span className="small"> · {safeSummary}</span>
												</>
											)}
											<span
												aria-hidden="true"
												className="recipient-policy-sharing-team-setup-separator"
											>
												{" "}
												—{" "}
											</span>
										</span>
										<TeamSetupCandidateStatus candidate={candidate} />
										<span className="recipient-policy-sharing-team-setup-action">
											{onOpenTeamSetup ? (
												<button
													aria-label={actionLabel}
													className="settings-button recipient-policy-sharing-target-24"
													onClick={() => onOpenTeamSetup(candidate.candidateRef)}
													type="button"
												>
													{action}
												</button>
											) : null}
										</span>
									</div>
								);
							})}
						</div>
					</li>
				))}
			</ul>
		</aside>
	);
}

type SharingTab = "teams" | "identities" | "received" | "invitations";

let pendingSharingTab: SharingTab | null = null;

export function requestSharingNavigation(tab: SharingTab): void {
	pendingSharingTab = tab;
	window.dispatchEvent(new CustomEvent("codemem:navigate-sharing", { detail: tab }));
}

const SHARING_TABS: Array<{ id: SharingTab; label: string }> = [
	{ id: "teams", label: "Teams" },
	{ id: "identities", label: "Identities" },
	{ id: "received", label: "From other devices" },
	{ id: "invitations", label: "Invitations" },
];

function useSharingNavigation(setActiveTab: (tab: SharingTab) => void): void {
	useEffect(() => {
		const navigate = (event: Event) => {
			const tab = (event as CustomEvent<SharingTab>).detail;
			if (!SHARING_TABS.some((candidate) => candidate.id === tab)) return;
			pendingSharingTab = null;
			setActiveTab(tab);
		};
		window.addEventListener("codemem:navigate-sharing", navigate);
		if (pendingSharingTab) {
			const tab = pendingSharingTab;
			pendingSharingTab = null;
			setActiveTab(tab);
		}
		return () => window.removeEventListener("codemem:navigate-sharing", navigate);
	}, [setActiveTab]);
}

function SharingTabPanel({
	children,
	hidden,
	tabId,
}: {
	children: ComponentChildren;
	hidden: boolean;
	tabId: SharingTab;
}) {
	// APG keeps tab panels keyboard-reachable when their content has no focusable control.
	return h(
		"div",
		{
			"aria-labelledby": `recipient-policy-sharing-tab-${tabId}`,
			className: "recipient-policy-sharing-panel",
			hidden,
			id: `recipient-policy-sharing-panel-${tabId}`,
			role: "tabpanel",
			tabIndex: 0,
		},
		children,
	);
}

function createTeamControl(options: RecipientPolicySharingOptions) {
	return (
		<RecipientPolicyTeamCreate
			access={options.coordinatorAccess ?? "unknown"}
			createTeam={options.createTeam}
			onCreated={options.onTeamCreated}
			refreshFailed={options.refreshError === true}
		/>
	);
}

function receivedView(options: RecipientPolicySharingOptions) {
	return (
		<ReceivedView
			actions={options.receivedActions ?? defaultReceivedProjectActions}
			disabled={options.refreshError === true}
			onChanged={options.onReceivedChanged}
			received={options.received ?? []}
		/>
	);
}

function SharingTabPanelContent({
	accountView,
	active,
	intent,
	options,
	projects,
	tabId,
}: {
	accountView: AccountView | null;
	active: boolean;
	intent: RecipientPolicyIntentGraphV1;
	options: RecipientPolicySharingOptions;
	projects: RecipientPolicyManagementProject[];
	tabId: SharingTab;
}) {
	if (options.loading) {
		if (!active) return null;
		return <LoadingCardList detailRowCount={4} label="Loading Sharing details" />;
	}
	if (options.loadError) {
		if (!active) return null;
		return (
			<p
				aria-live="assertive"
				className="recipient-policy-sharing-state recipient-policy-sharing-error"
				role="alert"
			>
				Sharing details are unavailable. Refresh and try again.
			</p>
		);
	}

	const devices = sharingDevices(
		intent,
		options.refreshError || options.deviceInventoryUnavailable
			? undefined
			: options.deviceInventory,
	);
	switch (tabId) {
		case "teams":
			return (
				<TeamsView
					{...teamsViewProps(options, accountView)}
					devices={devices}
					intent={intent}
					projects={projects}
				/>
			);
		case "identities":
			return (
				<IdentitiesView
					accountView={accountView}
					devices={devices}
					disableMutations={options.refreshError === true}
					intent={intent}
					localIdentityIds={localIdentityIds(accountView, options.deviceInventory)}
					people={peopleManagement(options)}
					projects={projects}
				/>
			);
		case "received":
			return receivedView(options);
		case "invitations":
			return <RecipientPolicyInvitations intent={intent} />;
		default:
			return null;
	}
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
	return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function unavailableProjectNames(count: number, knownNames: string[]): string[] {
	const used = new Set(knownNames.map(projectDisplayNameKey));
	return Array.from({ length: count }, (_, index) => {
		const base =
			count === 1 ? "Unavailable Project" : `Unavailable Project ${index + 1} of ${count}`;
		let label = base;
		let duplicate = 1;
		while (used.has(projectDisplayNameKey(label))) {
			label = `${base} (details unavailable ${duplicate})`;
			duplicate += 1;
		}
		used.add(projectDisplayNameKey(label));
		return label;
	});
}

function activeProjectNames(
	projectIds: Iterable<string>,
	projectsById: Map<string, RecipientPolicyManagementProject>,
): string[] {
	const distinctIds = [...new Set(projectIds)];
	const projects = distinctIds.flatMap((projectId) => {
		const project = projectsById.get(projectId);
		return project ? [{ canonicalId: projectId, displayName: project.displayName }] : [];
	});
	const unavailableCount = distinctIds.length - projects.length;
	const knownNames = projectIdentitySummaryGroups(projects).map((group) => group.displayName);
	const unavailableNames = unavailableProjectNames(unavailableCount, knownNames);
	return [...knownNames, ...unavailableNames].sort((left, right) => left.localeCompare(right));
}

const PROJECT_CHIP_LIMIT = 8;

function ProjectChips({ names }: { names: string[] }) {
	const [expanded, setExpanded] = useState(false);
	if (names.length === 0) return <>None</>;
	const visibleNames = expanded ? names : names.slice(0, PROJECT_CHIP_LIMIT);
	const hiddenCount = Math.max(0, names.length - PROJECT_CHIP_LIMIT);
	return (
		<div className="recipient-policy-sharing-chips">
			{visibleNames.map((name) => (
				<TagChip key={name} tag={name} />
			))}
			{hiddenCount > 0 ? (
				<button
					aria-expanded={expanded}
					className="recipient-policy-sharing-more"
					onClick={() => setExpanded((current) => !current)}
					type="button"
				>
					{expanded ? "Show fewer" : `+${hiddenCount} more`}
				</button>
			) : null}
		</div>
	);
}

function RecipientActions({
	disabled,
	displayName,
	recipient,
}: {
	disabled: boolean;
	displayName: string;
	recipient:
		| { recipientKind: "team"; teamId: string }
		| { recipientKind: "identity"; identityId: string };
}) {
	const openManagement = () => {
		openRecipientPolicyManagement({ mode: "recipient-manage", recipient });
	};
	const openAdd = () => {
		openRecipientPolicyManagement({ mode: "recipient-add", recipient });
	};
	return (
		<div className="peer-actions recipient-policy-sharing-actions recipient-policy-sharing-responsive-actions">
			<button
				aria-disabled={disabled ? "true" : undefined}
				aria-label={`Add projects for ${displayName}`}
				className="settings-save recipient-policy-sharing-target recipient-policy-sharing-target-24"
				onClick={() => {
					if (!disabled) openAdd();
				}}
				type="button"
			>
				Add projects
			</button>
			<button
				aria-disabled={disabled ? "true" : undefined}
				aria-label={`Manage projects for ${displayName}`}
				className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
				onClick={() => {
					if (!disabled) openManagement();
				}}
				type="button"
			>
				Manage projects
			</button>
		</div>
	);
}

/** What the Team cards need to offer member removal and to warn about group conflicts. */
interface TeamMemberRemovalContext {
	allowed: boolean;
	localIdentityIds: Set<string>;
	conflicts: Set<string>;
	onRemoved?: () => Promise<unknown> | unknown;
	actions?: TeamMemberRemovalActions;
}

function teamsViewProps(options: RecipientPolicySharingOptions, accountView: AccountView | null) {
	return {
		accountView,
		createTeamControl: createTeamControl(options),
		disableMutations: options.refreshError === true,
		memberRemoval: teamMemberRemoval(options, accountView),
		onTeamRenamed: options.onTeamRenamed,
		renameTeam: options.renameTeam,
	};
}

function teamMemberRemoval(
	options: RecipientPolicySharingOptions,
	accountView: AccountView | null,
): TeamMemberRemovalContext {
	return {
		allowed: options.accessChangesAllowed === true,
		localIdentityIds: localIdentityIds(accountView, options.deviceInventory),
		conflicts: new Set(options.teamGroupConflicts ?? []),
		onRemoved: options.onTeamMemberRemoved,
		actions: options.teamMemberRemovalActions,
	};
}

function teamMemberNames(
	memberIds: string[],
	activeIdentitiesById: Map<string, RecipientPolicyIntentGraphV1["identities"][number]>,
	accountView: AccountView | null,
): string[] {
	return memberIds.map((identityId) => {
		const identity = activeIdentitiesById.get(identityId);
		return (
			verifiedGoogleLabel(accountView, identityId) ||
			identity?.displayName.trim() ||
			"Unknown member"
		);
	});
}

function TeamsView({
	accountView,
	createTeamControl,
	devices,
	disableMutations,
	intent,
	memberRemoval,
	onTeamRenamed,
	projects,
	renameTeam,
}: {
	accountView: AccountView | null;
	createTeamControl: ComponentChildren;
	devices: SharingDevice[];
	disableMutations: boolean;
	intent: RecipientPolicyIntentGraphV1;
	memberRemoval: TeamMemberRemovalContext;
	onTeamRenamed?: () => Promise<unknown> | unknown;
	projects: RecipientPolicyManagementProject[];
	renameTeam?: typeof import("../lib/api/sync").renameRecipientPolicyTeam;
}) {
	const activeTeams = intent.teams.filter((team) => team.status === "active");
	if (activeTeams.length === 0) {
		return (
			<>
				<p className="small recipient-policy-sharing-empty" role="status">
					No Teams yet. Create one to share Projects with a group of people.
				</p>
				{createTeamControl}
			</>
		);
	}

	return (
		<>
			{createTeamControl}
			<TeamCards
				accountView={accountView}
				activeTeams={activeTeams}
				devices={devices}
				disableMutations={disableMutations}
				intent={intent}
				memberRemoval={memberRemoval}
				onTeamRenamed={onTeamRenamed}
				projects={projects}
				renameTeam={renameTeam}
			/>
		</>
	);
}

function teamCardFacts(
	teamId: string,
	context: {
		accountView: AccountView | null;
		activeIdentitiesById: Map<string, RecipientPolicyIntentGraphV1["identities"][number]>;
		devices: SharingDevice[];
		intent: RecipientPolicyIntentGraphV1;
		projectsById: Map<string, RecipientPolicyManagementProject>;
	},
) {
	const { accountView, activeIdentitiesById, devices, intent, projectsById } = context;
	const memberIds = [
		...new Set(
			intent.teamMemberships
				.filter(
					(membership) =>
						membership.status === "active" &&
						membership.teamId === teamId &&
						activeIdentitiesById.has(membership.identityId),
				)
				.map((membership) => membership.identityId),
		),
	];
	const projectNames = activeProjectNames(
		intent.projectRecipients
			.filter(
				(edge) =>
					edge.status === "active" && edge.recipientKind === "team" && edge.teamId === teamId,
			)
			.map((edge) => edge.canonicalProjectIdentity),
		projectsById,
	);
	return {
		activeDeviceCount: devices.filter((device) => memberIds.includes(device.identityId)).length,
		memberIds,
		memberNames: teamMemberNames(memberIds, activeIdentitiesById, accountView),
		projectNames,
	};
}

function TeamCards({
	accountView,
	activeTeams,
	devices,
	disableMutations,
	intent,
	memberRemoval,
	onTeamRenamed,
	projects,
	renameTeam,
}: {
	accountView: AccountView | null;
	activeTeams: RecipientPolicyIntentGraphV1["teams"];
	memberRemoval: TeamMemberRemovalContext;
	devices: SharingDevice[];
	disableMutations: boolean;
	intent: RecipientPolicyIntentGraphV1;
	onTeamRenamed?: () => Promise<unknown> | unknown;
	projects: RecipientPolicyManagementProject[];
	renameTeam?: typeof import("../lib/api/sync").renameRecipientPolicyTeam;
}) {
	const activeIdentitiesById = new Map(
		intent.identities
			.filter((identity) => identity.status === "active")
			.map((identity) => [identity.identityId, identity]),
	);
	const projectsById = new Map(
		projects.map((project) => [project.canonicalProjectIdentity, project]),
	);
	return (
		<div className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
			{activeTeams.map((team, index) => {
				const { activeDeviceCount, memberIds, memberNames, projectNames } = teamCardFacts(
					team.teamId,
					{
						accountView,
						activeIdentitiesById,
						devices,
						intent,
						projectsById,
					},
				);
				const titleId = `recipient-policy-sharing-team-title-${index}`;
				return (
					<article
						aria-labelledby={titleId}
						className="peer-card peer-card--padded recipient-policy-sharing-card recipient-policy-sharing-team-card"
						key={team.teamId}
					>
						<div className="recipient-policy-sharing-card-header">
							<div className="peer-title recipient-policy-sharing-card-title">
								<h3 id={titleId}>{team.displayName}</h3>
								<Chip tone="actor-badge" variant="badge">
									Team
								</Chip>
								<Chip tone="badge-online" variant="badge">
									Auto-shares with new members
								</Chip>
							</div>
							<div className="recipient-policy-sharing-card-actions">
								<RecipientActions
									disabled={disableMutations}
									displayName={team.displayName}
									recipient={{ recipientKind: "team", teamId: team.teamId }}
								/>
								<RecipientPolicyTeamSettings
									disabled={disableMutations}
									displayName={team.displayName}
									onRenamed={onTeamRenamed}
									renameTeam={renameTeam}
									teamId={team.teamId}
								/>
								<TeamMemberRemovalControl
									disabled={disableMutations}
									memberIds={memberIds}
									memberNames={memberNames}
									memberRemoval={memberRemoval}
									team={team}
								/>
								<RecipientPolicyTeamDevices
									disabled={disableMutations}
									displayName={team.displayName}
									onChanged={onTeamRenamed}
									teamId={team.teamId}
								/>
							</div>
						</div>
						{memberRemoval.conflicts.has(team.teamId) ? <TeamGroupConflictNotice /> : null}
						<div className="recipient-policy-sharing-stats">
							<div>
								<strong>{memberNames.length}</strong>
								<MemberNames names={memberNames} />
							</div>
							<div>
								<strong>{activeDeviceCount}</strong>
								<span>Registered devices</span>
							</div>
							<div>
								<strong>{projectNames.length}</strong>
								<span>Shared projects</span>
							</div>
						</div>
						<div className="recipient-policy-sharing-projects">
							<strong>Shared projects</strong>
							<ProjectChips names={projectNames} />
						</div>
					</article>
				);
			})}
		</div>
	);
}

/** Offered only on an admin device, for members other than this device's own person. */
function TeamMemberRemovalControl({
	disabled,
	memberIds,
	memberNames,
	memberRemoval,
	team,
}: {
	disabled: boolean;
	memberIds: string[];
	memberNames: string[];
	memberRemoval: TeamMemberRemovalContext;
	team: RecipientPolicyIntentGraphV1["teams"][number];
}) {
	const members = memberIds
		.map((identityId, index) => ({ identityId, displayName: memberNames[index] ?? "" }))
		.filter((member) => !memberRemoval.localIdentityIds.has(member.identityId));
	if (!memberRemoval.allowed || members.length === 0) return null;
	return (
		<RecipientPolicyTeamMemberRemoval
			actions={memberRemoval.actions}
			disabled={disabled}
			members={members}
			onRemoved={memberRemoval.onRemoved}
			teamId={team.teamId}
			teamName={team.displayName}
		/>
	);
}

function TeamGroupConflictNotice() {
	return (
		<p className="small recipient-policy-sharing-warning" role="status">
			This Team's coordinator group is unclear, so its members don't receive its Projects and
			removals are paused. An admin can bind the Team to one group on the coordinator to fix this.
		</p>
	);
}

function MemberNames({ names }: { names: string[] }) {
	if (names.length <= 2)
		return (
			<span className="sharing-member-preview">
				{names.length === 1 ? "Member" : "Members"} · {names.join(", ") || "None"}
			</span>
		);
	return (
		<details className="sharing-member-names">
			<summary>
				<span className="sharing-member-preview">Members · {names.slice(0, 2).join(", ")}</span> +
				{names.length - 2} more
			</summary>
			<p>{names.join(", ")}</p>
		</details>
	);
}

type SharingDevice = { deviceId: string; displayName: string; identityId: string };

function sharingDevices(
	intent: RecipientPolicyIntentGraphV1,
	inventory?: DeviceIdentityInventoryV1,
): SharingDevice[] {
	let result: SharingDevice[] = [];
	const known = new Set<string>();
	for (const device of intent.identityDevices) {
		if (device.status !== "active" || known.has(device.deviceId)) continue;
		result.push(device);
		known.add(device.deviceId);
	}
	// Revoked intent also blocks fallback, without hiding an active binding for the same ID.
	for (const device of intent.identityDevices) known.add(device.deviceId);
	// Intent ownership wins even when successful requests straddle a reassignment.
	for (const item of inventory?.items ?? []) {
		if (item.state !== "configured" || !item.identityId) continue;
		const aliases = [item.deviceId, ...item.evidenceDeviceIds];
		const alreadyKnown = aliases.some((id) => known.has(id));
		for (const id of aliases) known.add(id);
		if (alreadyKnown) {
			// Alias evidence deduplicates devices, but cannot choose between intent owners.
			const owners = new Set<string>();
			result = result.filter((device) => {
				if (!aliases.includes(device.deviceId)) return true;
				if (owners.has(device.identityId)) return false;
				owners.add(device.identityId);
				return true;
			});
			continue;
		}
		result.push({
			deviceId: item.deviceId,
			displayName: item.displayName,
			identityId: item.identityId,
		});
	}
	return result;
}

function verifiedGoogleLabel(view: AccountView | null, identityId: string): string | null {
	if (view?.local?.identityId !== identityId) return null;
	const remote = view.remote;
	if (
		remote.kind !== "status" ||
		remote.state !== "linked" ||
		!remote.identityMatches ||
		remote.identityId !== identityId
	)
		return null;
	return remote.account?.displayName || remote.account?.email || null;
}

function identityTeamNames(
	identityId: string,
	intent: RecipientPolicyIntentGraphV1,
	activeTeamsById: Map<string, RecipientPolicyIntentGraphV1["teams"][number]>,
): string[] {
	const teamIds = [
		...new Set(
			intent.teamMemberships
				.filter(
					(membership) =>
						membership.status === "active" &&
						membership.identityId === identityId &&
						activeTeamsById.has(membership.teamId),
				)
				.map((membership) => membership.teamId),
		),
	];
	return teamIds.map((teamId) => activeTeamsById.get(teamId)?.displayName ?? "");
}

function identityDirectProjectNames(
	identityId: string,
	intent: RecipientPolicyIntentGraphV1,
	projectsById: Map<string, RecipientPolicyManagementProject>,
): string[] {
	return activeProjectNames(
		intent.projectRecipients
			.filter(
				(edge) =>
					edge.status === "active" &&
					edge.recipientKind === "identity" &&
					edge.identityId === identityId,
			)
			.map((edge) => edge.canonicalProjectIdentity),
		projectsById,
	);
}

/** The person this device belongs to, from the signed-in account or the local device record. */
function localIdentityIds(
	accountView: AccountView | null,
	inventory?: DeviceIdentityInventoryV1,
): Set<string> {
	const ids = new Set<string>();
	if (accountView?.local?.identityId) ids.add(accountView.local.identityId);
	for (const item of inventory?.items ?? []) {
		if (item.isLocal && item.identityId) ids.add(item.identityId);
	}
	return ids;
}

function personMergeTargets(
	identityId: string,
	activeIdentities: RecipientPolicyIntentGraphV1["identities"],
	localIds: Set<string>,
	accountView: AccountView | null,
): PersonMergeTarget[] {
	return activeIdentities
		.filter((candidate) => candidate.identityId !== identityId)
		.map((candidate) => {
			const name = verifiedGoogleLabel(accountView, candidate.identityId) || candidate.displayName;
			return {
				identityId: candidate.identityId,
				label: localIds.has(candidate.identityId) ? `${name} (you)` : name,
			};
		});
}

interface PeopleManagement {
	accessChangesAllowed: boolean;
	actions?: PersonSettingsActions;
	onChanged?: () => Promise<unknown> | unknown;
}

function peopleManagement(options: RecipientPolicySharingOptions): PeopleManagement {
	return {
		accessChangesAllowed: options.accessChangesAllowed === true,
		actions: options.personActions,
		onChanged: options.onPeopleChanged,
	};
}

function IdentityCardActions({
	disabled,
	identity,
	label,
	others,
	people,
}: {
	disabled: boolean;
	identity: RecipientPolicyIntentGraphV1["identities"][number];
	label: string;
	/** Everyone listed in Sharing, used to offer merge targets. */
	others: {
		accountView: AccountView | null;
		activeIdentities: RecipientPolicyIntentGraphV1["identities"];
		localIds: Set<string>;
	};
	/** Null for the person this device belongs to, who can't be merged away or removed here. */
	people: PeopleManagement | null;
}) {
	return (
		<div className="recipient-policy-sharing-card-actions">
			<RecipientActions
				disabled={disabled}
				displayName={label}
				recipient={{ recipientKind: "identity", identityId: identity.identityId }}
			/>
			{people ? (
				<RecipientPolicyPersonSettings
					accessChangesAllowed={people.accessChangesAllowed}
					actions={people.actions}
					disabled={disabled}
					displayName={identity.displayName}
					identityId={identity.identityId}
					mergeTargets={personMergeTargets(
						identity.identityId,
						others.activeIdentities,
						others.localIds,
						others.accountView,
					)}
					onChanged={people.onChanged}
				/>
			) : null}
		</div>
	);
}

function IdentitiesView({
	accountView,
	devices,
	disableMutations,
	intent,
	localIdentityIds: localIds,
	people,
	projects,
}: {
	accountView: AccountView | null;
	devices: SharingDevice[];
	disableMutations: boolean;
	intent: RecipientPolicyIntentGraphV1;
	localIdentityIds: Set<string>;
	people: PeopleManagement;
	projects: RecipientPolicyManagementProject[];
}) {
	const activeIdentities = intent.identities.filter((identity) => identity.status === "active");
	const activeTeamsById = new Map(
		intent.teams.filter((team) => team.status === "active").map((team) => [team.teamId, team]),
	);
	const projectsById = new Map(
		projects.map((project) => [project.canonicalProjectIdentity, project]),
	);

	if (activeIdentities.length === 0) {
		return (
			<p className="small recipient-policy-sharing-empty" role="status">
				No active Identities are available for Project sharing.
			</p>
		);
	}

	return (
		<div className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
			{activeIdentities.map((identity, index) => {
				const activeDevices = devices.filter((device) => device.identityId === identity.identityId);
				const teamNames = identityTeamNames(identity.identityId, intent, activeTeamsById);
				const directProjectNames = identityDirectProjectNames(
					identity.identityId,
					intent,
					projectsById,
				);
				const verifiedLabel = verifiedGoogleLabel(accountView, identity.identityId);
				const titleId = `recipient-policy-sharing-identity-title-${index}`;
				return (
					<article
						aria-labelledby={titleId}
						className="peer-card peer-card--padded recipient-policy-sharing-card recipient-policy-sharing-identity-card"
						key={identity.identityId}
					>
						<div className="recipient-policy-sharing-card-header">
							<div className="peer-title recipient-policy-sharing-card-title">
								<h3 id={titleId}>{verifiedLabel || identity.displayName}</h3>
								<Chip tone={verifiedLabel ? "actor-badge" : "actor-badge local"} variant="badge">
									{verifiedLabel ? "Verified Google account" : "Local identity"}
								</Chip>
							</div>
							<IdentityCardActions
								disabled={disableMutations}
								identity={identity}
								label={verifiedLabel || identity.displayName}
								people={localIds.has(identity.identityId) ? null : people}
								others={{ accountView, activeIdentities, localIds }}
							/>
						</div>
						{verifiedLabel ? (
							<details className="recipient-policy-management-details">
								<summary>Technical details</summary>
								<p className="small">Codemem Identity ID: {identity.identityId}</p>
							</details>
						) : null}
						<div className="recipient-policy-sharing-identity-rows">
							<div>
								<strong>Devices · {activeDevices.length}</strong>
								<div className="recipient-policy-sharing-chips">
									{activeDevices.map((device) => (
										<ProvenanceChip
											key={device.deviceId}
											label={device.displayName}
											variant="device"
										/>
									))}
								</div>
							</div>
							<div>
								<strong>Teams · {teamNames.length}</strong>
								<div className="recipient-policy-sharing-chips">
									{teamNames.map((name) => (
										<ProvenanceChip key={name} label={name} variant="workspace" />
									))}
								</div>
							</div>
							<div>
								<strong>Shared directly</strong>
								<ProjectChips names={directProjectNames} />
							</div>
						</div>
					</article>
				);
			})}
		</div>
	);
}

function receivedFromLabel(originDevices: ReceivedProjectShare["originDevices"]): string {
	const distinctOrigins = [
		...new Map(originDevices.map((device) => [device.deviceId, device])).values(),
	];
	const names = distinctOrigins
		.map((device) => device.displayName?.trim())
		.filter((name): name is string => Boolean(name));
	if (names.length === 0) {
		return distinctOrigins.length <= 1
			? "Unknown device"
			: `${distinctOrigins.length.toLocaleString()} unknown devices`;
	}
	const visibleNames = names.slice(0, 2);
	const hiddenCount = distinctOrigins.length - visibleNames.length;
	return hiddenCount > 0
		? `${visibleNames.join(" · ")} · +${hiddenCount}`
		: visibleNames.join(" · ");
}

/** Explains once why some rows offer no Stop receiving switch. */
function receivedGroupShareNote(received: ReceivedProjectShare[]): string | null {
	const count = received.filter((share) => !share.onThisDevice).length;
	if (count === 0) return null;
	const subject =
		count === received.length && count > 1
			? `All ${count.toLocaleString()} Projects were`
			: `${count.toLocaleString()} ${count === 1 ? "Project was" : "Projects were"}`;
	return `${subject} shared as part of a group of Projects. This device can't stop receiving ${count === 1 ? "it" : "them"} one at a time.`;
}

function ReceivedView({
	actions,
	disabled,
	onChanged,
	received,
}: {
	actions: ReceivedProjectActions;
	disabled: boolean;
	onChanged?: () => Promise<unknown> | unknown;
	received: ReceivedProjectShare[];
}) {
	const [query, setQuery] = useState("");
	const normalizedQuery = query.trim().toLocaleLowerCase();
	const visibleShares = received.filter((share) =>
		[share.displayName, share.heading?.title ?? ""].some((name) =>
			name.toLocaleLowerCase().includes(normalizedQuery),
		),
	);
	if (received.length === 0) {
		return (
			<p className="small recipient-policy-sharing-empty" role="status">
				No projects from other devices yet
			</p>
		);
	}
	const groupSharedNote = receivedGroupShareNote(received);
	return (
		<div className="recipient-policy-sharing-received">
			<div className="recipient-policy-sharing-toolbar">
				<label htmlFor="recipient-policy-sharing-search">
					<span className="sr-only">Search projects</span>
					<TextInput
						id="recipient-policy-sharing-search"
						onInput={(event) => setQuery(event.currentTarget.value)}
						placeholder="Search Projects…"
						type="search"
						value={query}
					/>
				</label>
			</div>
			{groupSharedNote ? (
				<p className="small recipient-policy-sharing-received-note">{groupSharedNote}</p>
			) : null}
			<table className="recipient-policy-sharing-received-table">
				<thead>
					<tr className="recipient-policy-sharing-received-head">
						<th scope="col">Project</th>
						<th scope="col">From</th>
						<th scope="col">Memories</th>
						<th scope="col">Last session</th>
						<th scope="col">On this device</th>
					</tr>
				</thead>
				<tbody>
					{visibleShares.map((share) => (
						<tr
							className="recipient-policy-sharing-received-row"
							key={share.canonicalProjectIdentity}
						>
							<td>
								<strong>{share.heading?.title ?? share.displayName}</strong>
								{share.heading?.signal ? (
									<span className="recipient-policy-sharing-received-signal mono small">
										{share.heading.signal}
									</span>
								) : null}
							</td>
							<td data-label="From">{receivedFromLabel(share.originDevices)}</td>
							<td data-label="Memories">{share.existingMemoryCount.toLocaleString()}</td>
							<td data-label="Last session">
								{share.latestSessionAt ? (
									<RelativeTime value={share.latestSessionAt} />
								) : (
									"No recent sessions"
								)}
							</td>
							<td data-label="On this device">
								<ReceivedProjectOnThisDevice
									actions={actions}
									disabled={disabled}
									onChanged={onChanged}
									share={share}
								/>
							</td>
						</tr>
					))}
				</tbody>
			</table>
			{visibleShares.length === 0 ? (
				<p className="small recipient-policy-sharing-empty" role="status">
					No matching projects
				</p>
			) : null}
		</div>
	);
}

function TeamSetupStatus({ options }: { options: RecipientPolicySharingOptions }) {
	return (
		<>
			<TeamSetupOverview
				candidates={options.teamSetupSummary?.candidates ?? []}
				onOpenTeamSetup={options.onOpenTeamSetup}
			/>
			{options.teamSetupLoading && !options.teamSetupSummary ? (
				<p aria-live="polite" className="small recipient-policy-sharing-empty" role="status">
					Team setup status is loading.
				</p>
			) : null}
			{options.teamSetupUnavailable ? (
				<p aria-live="polite" className="small recipient-policy-sharing-empty" role="status">
					{options.teamSetupSummary
						? "Team setup status is temporarily unavailable. The previous Team setup status is being shown."
						: "Team setup status is temporarily unavailable."}
				</p>
			) : null}
		</>
	);
}

function DeviceSetupStatus({ options }: { options: RecipientPolicySharingOptions }) {
	if (options.deviceInventoryUnavailable) {
		return (
			<p aria-live="polite" className="small recipient-policy-sharing-empty" role="status">
				Device Identity information is unavailable. Devices needing setup or review cannot be shown
				until a refresh succeeds.
			</p>
		);
	}
	const items = deviceIdentityAttentionItems(options.deviceInventory);
	if (items.length === 0) return null;
	return (
		<aside
			aria-labelledby="sharing-device-setup-heading"
			className="peer-card peer-card--padded recipient-policy-sharing-attention"
		>
			<h3 id="sharing-device-setup-heading">Identity setup needed</h3>
			<p>
				{items.length.toLocaleString()} {items.length === 1 ? "device needs" : "devices need"}{" "}
				setup, pairing, or review before ownership can be shown accurately.
			</p>
			<p className="small">
				Identity setup records device ownership only. It does not grant Projects, Team membership,
				or sync access.
			</p>
			{options.onReviewDevices ? (
				<button
					className="settings-button recipient-policy-sharing-target-24"
					onClick={() => options.onReviewDevices?.(items[0]?.deviceId)}
					type="button"
				>
					Review devices
				</button>
			) : null}
		</aside>
	);
}

function ReconciliationStatus({ options }: { options: RecipientPolicySharingOptions }) {
	const count = options.coordinatorEnrollmentIssueCount ?? 0;
	if (count === 0) return null;
	return (
		<aside
			aria-labelledby="sharing-coordinator-reconciliation-heading"
			className="peer-card peer-card--padded recipient-policy-sharing-attention"
		>
			<h3 id="sharing-coordinator-reconciliation-heading">
				Device setup reconciliation needs attention
			</h3>
			<p>
				{count.toLocaleString()} coordinator enrollment{count === 1 ? " needs" : "s need"} device
				review. Sharing remains unchanged until the device evidence is valid.
			</p>
			<p className="small">
				Coordinator groups are discovery boundaries, not policy Teams, and do not prove device
				ownership.
			</p>
			{options.onReviewDevices ? (
				<button
					className="settings-button recipient-policy-sharing-target-24"
					onClick={() => options.onReviewDevices?.()}
					type="button"
				>
					Review devices
				</button>
			) : null}
		</aside>
	);
}

function useSharingTabs({
	intent,
	options,
}: {
	intent: RecipientPolicyIntentGraphV1;
	options: RecipientPolicySharingOptions;
	projects: RecipientPolicyManagementProject[];
}) {
	const [activeTab, setActiveTab] = useState<SharingTab>(() =>
		intent.teams.some((team) => team.status === "active") ? "teams" : "identities",
	);
	const explicitSelection = useRef(false);
	useSharingNavigation((tab) => {
		explicitSelection.current = true;
		setActiveTab(tab);
	});
	const initialSelectionPending = useRef(options.loading === true || options.loadError === true);
	const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const hasActiveTeams = intent.teams.some((team) => team.status === "active");
	const tabCounts: Partial<Record<SharingTab, number>> = {
		teams: intent.teams.filter((team) => team.status === "active").length,
		identities: intent.identities.filter((identity) => identity.status === "active").length,
		received: options.received?.length ?? 0,
	};
	useEffect(() => {
		if (initialSelectionPending.current && !options.loading && !options.loadError) {
			initialSelectionPending.current = false;
			if (!explicitSelection.current) setActiveTab(hasActiveTeams ? "teams" : "identities");
			return;
		}
		if (!hasActiveTeams && !explicitSelection.current) {
			setActiveTab((current) => (current === "teams" ? "identities" : current));
		}
	}, [hasActiveTeams, options.loadError, options.loading]);

	const activateTab = (index: number) => {
		const tab = SHARING_TABS[index];
		if (!tab) return;
		explicitSelection.current = true;
		setActiveTab(tab.id);
		tabRefs.current[index]?.focus();
	};
	const handleTabKeyDown = (event: KeyboardEvent, index: number) => {
		let nextIndex: number | null = null;
		if (event.key === "ArrowRight") nextIndex = (index + 1) % SHARING_TABS.length;
		else if (event.key === "ArrowLeft") {
			nextIndex = (index - 1 + SHARING_TABS.length) % SHARING_TABS.length;
		} else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = SHARING_TABS.length - 1;
		if (nextIndex === null) return;
		event.preventDefault();
		activateTab(nextIndex);
	};

	const selectTab = (tab: SharingTab) => {
		explicitSelection.current = true;
		setActiveTab(tab);
	};
	return { activeTab, selectTab, tabRefs, tabCounts, handleTabKeyDown };
}

function RecipientPolicySharing(props: {
	intent: RecipientPolicyIntentGraphV1;
	options: RecipientPolicySharingOptions;
	projects: RecipientPolicyManagementProject[];
}) {
	const { intent, options, projects } = props;
	const [accountView, setAccountView] = useState<AccountView | null>(null);
	const onAccountViewChange = useCallback((view: AccountView | null) => setAccountView(view), []);
	const { activeTab, selectTab, tabRefs, tabCounts, handleTabKeyDown } = useSharingTabs(props);
	return (
		<section className="recipient-policy-sharing recipient-policy-sharing-responsive-surface">
			<header className="recipient-policy-sharing-header">
				<h2>Sharing</h2>
			</header>
			<MyAccount onViewChange={onAccountViewChange} />
			<TeamSetupStatus options={options} />
			<DeviceSetupStatus options={options} />
			<ReconciliationStatus options={options} />
			{options.refreshError ? (
				<p
					aria-live="assertive"
					className="recipient-policy-sharing-state recipient-policy-sharing-error"
					role="alert"
				>
					Refresh failed; showing previous Sharing details. Team and Identity Project changes are
					disabled until a refresh succeeds.
				</p>
			) : null}
			{hasSpacePlacementPreview() && <SharingSpaces />}
			<div
				aria-label="Sharing views"
				className="recipient-policy-sharing-tabs recipient-policy-sharing-responsive-tabs"
				role="tablist"
			>
				{SHARING_TABS.map((tab, index) => (
					<button
						aria-controls={`recipient-policy-sharing-panel-${tab.id}`}
						aria-selected={activeTab === tab.id}
						className={`tab-btn recipient-policy-sharing-tab recipient-policy-sharing-target recipient-policy-sharing-target-24${activeTab === tab.id ? " active" : ""}`}
						id={`recipient-policy-sharing-tab-${tab.id}`}
						key={tab.id}
						onClick={() => selectTab(tab.id)}
						onKeyDown={(event) => handleTabKeyDown(event, index)}
						ref={(element) => {
							tabRefs.current[index] = element;
						}}
						role="tab"
						tabIndex={activeTab === tab.id ? 0 : -1}
						type="button"
					>
						{tab.label}
						{tabCounts[tab.id] === undefined ? null : (
							<span className="tertiary"> {tabCounts[tab.id]}</span>
						)}
					</button>
				))}
			</div>
			{SHARING_TABS.map((tab) => (
				<SharingTabPanel hidden={activeTab !== tab.id} key={tab.id} tabId={tab.id}>
					<SharingTabPanelContent
						accountView={accountView}
						active={activeTab === tab.id}
						intent={intent}
						options={options}
						projects={projects}
						tabId={tab.id}
					/>
				</SharingTabPanel>
			))}
		</section>
	);
}

export function mountRecipientPolicySharing(
	mount: HTMLElement,
	projects: RecipientPolicyManagementProject[],
	intent: RecipientPolicyIntentGraphV1,
	options: RecipientPolicySharingOptions = {},
): void {
	render(<RecipientPolicySharing intent={intent} options={options} projects={projects} />, mount);
}
