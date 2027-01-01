import { type RefObject, render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { DeviceEnrollmentIssues } from "../components/device-enrollment-issues";
import { LoadingCardList } from "../components/LoadingCardList";
import { ActionMenu, type MenuAction } from "../components/primitives/action-menu";
import { Chip } from "../components/primitives/chip";
import { NativeSelect } from "../components/primitives/native-select";
import { PresencePip } from "../components/primitives/presence-pip";
import {
	DirectionalSyncHealth,
	SyncHealthState,
	SyncHealthSummary,
} from "../components/sync-health";
import type {
	RecipientPolicyIntentGraphV1,
	RecipientPolicyReconciliationReadState,
	RecipientPolicyReconciliationStatusV1,
} from "../lib/api/sync";
import {
	commitDeviceIdentityBindings,
	DeviceIdentityBindingApiError,
	type DeviceIdentityBindingPreviewRequestV1,
	type DeviceIdentityBindingPreviewV1,
	type DeviceIdentityInventoryItemV1,
	type DeviceIdentityInventoryV1,
	previewDeviceIdentityBindings,
	type renameKnownDevice,
} from "../lib/api/sync";
import {
	deviceIdentityAttentionItems,
	deviceIdentitySetupGate,
	revokedDeviceTotal,
	serviceDeviceItems,
} from "../lib/device-identity-inventory";
import { copyToClipboard } from "../lib/dom";
import { formatTimestamp } from "../lib/format";
import { hasPendingPairingCode, onPendingPairingCode } from "../lib/pairing-handoff";
import { type SyncPeerUnapplied, type SyncPeerWaiting, state } from "../lib/state";
import { syncHealthLabel as evidenceLabel, type PeerSyncHealth } from "../lib/sync-health";
import { confirmAndBlockEnrolledDevice } from "./device-block-enrolled";
import { confirmAndDisconnectDevice, type DeviceDisconnectDependencies } from "./device-disconnect";
import {
	DevicesToReview,
	type DiscoveredDevicesApi,
	discoveredDevicesApi,
} from "./device-discovered";
import {
	type DeviceHistoryApi,
	DeviceHistoryAttach,
	type LegacyDeviceHistory,
} from "./device-history-attach";
import { DeviceJoinRequests, type DeviceJoinRequestsApi } from "./device-join-requests";
import { type DevicePairingApi, DevicePairingForm } from "./device-pairing-form";
import { DeviceQuestions, type DeviceQuestionsApi } from "./device-questions";
import { DeviceRejoinHistory } from "./device-rejoin-history";
import { DeviceRejoinNotice } from "./device-rejoin-notice";
import {
	confirmAndCommitDeviceRemoval,
	DeviceRemovalCommitError,
	type DeviceRemovalConfirmationDependencies,
	DeviceRemovalPreviewError,
	type DeviceRemovalResult,
	removalCompatibilityNotice,
} from "./device-removal-confirmation";
import { RenameDevicePanel } from "./device-rename";
import { SyncAllDevicesButton } from "./device-sync-all";
import {
	CopiesNotUsed,
	type DeviceCopiesApi,
	DeviceCopiesProvider,
	DeviceCopyChoices,
	useDeviceCopies,
} from "./devices-copies";
import { RefusedAccess } from "./devices-refused-access";
import { DeviceWaitingChanges } from "./devices-waiting-changes";
import type { CoordinatorAccess } from "./recipient-policy-team-create";
import type { TeamSyncDiscoveredRow } from "./sync/team-sync/discovered-devices";
import { directSyncRefusalView } from "./sync/view-model/peer-status";

export type DeviceAvailabilityState = "available" | "offline" | "unknown";
export type DevicesNavigationTarget =
	| "advanced"
	| "advanced_sync"
	| "health"
	| "sharing"
	| "sharing_teams";

export interface DeviceAvailabilityInput {
	deviceId: string;
	state: DeviceAvailabilityState;
}

export interface DevicePeerRuntimeMetadataInput {
	deviceId: string;
	runtimeVersion: string | null;
	runtimeVersionObservedAt: string | null;
}

export interface DevicePeerSyncInput {
	syncHealth?: PeerSyncHealth | null;
	deviceId: string;
	paired: boolean;
	status: "ok" | "error" | "stale" | "unknown";
	lastSyncAt: string | null;
	recentIn: number | null;
	recentOut: number | null;
	statusAvailable: boolean;
	/** Why this device refused to sync with the peer directly, as the server's code. */
	directSyncRefusal?: string | null;
	updateHint?: string | null;
	waiting?: SyncPeerWaiting | null;
	unapplied?: SyncPeerUnapplied | null;
	unappliedEarlier?: string | null;
}

export interface DeviceSyncFeedback {
	message: string;
	tone: "success" | "warning";
}

export interface DevicesProjectInput {
	canonicalProjectIdentity: string;
	displayName: string;
}

export interface DevicesRendererOptions {
	localDeviceId?: string;
	loading?: boolean;
	loadError?: boolean;
	refreshError?: boolean;
	inventoryUnavailable?: boolean;
	onNavigate?: (target: DevicesNavigationTarget) => void;
	onRetry?: () => void | Promise<void>;
	peerRuntimeMetadata?: DevicePeerRuntimeMetadataInput[];
	peerSyncMetadata?: DevicePeerSyncInput[];
	syncStatusUnavailable?: boolean;
	onSyncDevice?: (peerDeviceId: string) => Promise<DeviceSyncFeedback>;
	/** Syncs every paired device. Its result shows in the header status. */
	onSyncAll?: () => Promise<unknown>;
	/** Older devices whose synced memories are not attached to a current device. */
	legacyDevices?: LegacyDeviceHistory[];
	historyApi?: DeviceHistoryApi;
	inventory?: DeviceIdentityInventoryV1;
	rejoinHistoryRevision?: number;
	rejoinHistoryProfile?: string;
	/** Set when a coordinator is configured. Changes each time Devices reloads. */
	joinRequestsRevision?: number;
	joinRequestsApi?: DeviceJoinRequestsApi;
	/** Changes each time Devices reloads, which reads the open questions and the copies again. */
	deviceQuestionsRevision?: number;
	deviceQuestionsApi?: DeviceQuestionsApi;
	deviceCopiesApi?: DeviceCopiesApi;
	pairingApi?: DevicePairingApi;
	/** Team devices the coordinator lists that this device can pair with or approve. */
	discoveredRows?: TeamSyncDiscoveredRow[];
	discoveredApi?: DiscoveredDevicesApi;
	disconnect?: Partial<DeviceDisconnectDependencies>;
	onCommitted?: () => boolean | undefined | Promise<boolean | undefined>;
	previewBindings?: typeof previewDeviceIdentityBindings;
	commitBindings?: typeof commitDeviceIdentityBindings;
	renameDevice?: typeof renameKnownDevice;
	enrolledDeviceBlock?: boolean;
	/** Present when the Viewer host has mounted Remove. */
	removalConfirmation?: Partial<DeviceRemovalConfirmationDependencies>;
	coordinatorEnrollmentIssueCount?: number;
	/** Whether this device may change device Identities: it needs a coordinator and its admin secret. */
	coordinatorAccess?: CoordinatorAccess;
}

/** Hosts that don't report coordinator access leave the server's check as the only one. */
function identityAccess(options: DevicesRendererOptions): CoordinatorAccess {
	return options.coordinatorAccess ?? "ready";
}

function identityMutationsBlocked(options: DevicesRendererOptions): boolean {
	return options.inventoryUnavailable === true || options.refreshError === true;
}

function currentDeviceInventory(options: DevicesRendererOptions) {
	// Full refresh failures retain a consistent snapshot; inventory-only failures mix evidence.
	if (options.inventoryUnavailable === true) return undefined;
	return options.inventory;
}

function directLocalDeviceId(options: DevicesRendererOptions): string | undefined {
	return options.localDeviceId || options.inventory?.items.find((item) => item.isLocal)?.deviceId;
}

function localDeviceName(options: DevicesRendererOptions): string {
	const deviceId = directLocalDeviceId(options);
	return (
		options.inventory?.items.find((item) => item.evidenceDeviceIds.includes(deviceId ?? ""))
			?.displayName ?? "this device"
	);
}

function hasAlternativeIdentity(intent: RecipientPolicyIntentGraphV1, identityId: string | null) {
	return intent.identities.some(
		(identity) =>
			identity.status === "active" &&
			identity.mergedIntoIdentityId === null &&
			identity.identityId !== identityId,
	);
}

export interface DeviceProjectProjection {
	canonicalProjectIdentity: string;
	displayName: string;
	state: RecipientPolicyReconciliationReadState;
	statusLabel: string;
	statusCopy: string;
	deliveredCopiesMayRemain: boolean;
}

export interface DeviceProjection {
	deviceId: string;
	displayName: string;
	identityId: string;
	identityName: string;
	availability: DeviceAvailabilityState;
	availabilityLabel: string;
	isPairedPeer: boolean;
	syncPeer?: DevicePeerSyncInput | null;
	reportedRuntimeVersion: string | null;
	runtimeVersionObservedAt: string | null;
	directProjects: DeviceProjectProjection[];
	inheritedProjects: DeviceProjectProjection[];
	unavailableProjectCount: number;
	statusState: RecipientPolicyReconciliationReadState | "no_projects";
	statusLabel: string;
	statusCopy: string;
	deliveredCopiesMayRemain: boolean;
	action: { label: string; target: DevicesNavigationTarget } | null;
}

export interface DevicesProjection {
	devices: DeviceProjection[];
	revokedDeviceCount: number;
}

type DeviceActionFocusIdentity = {
	control: "action" | "menu";
	deviceId: string;
	target?: DevicesNavigationTarget;
};

const deviceActionFocusIdentities = new WeakMap<HTMLElement, DeviceActionFocusIdentity>();

// A Project left in its shared scope needs nothing, so any other state outranks it.
const STATUS_PRIORITY: Record<RecipientPolicyReconciliationReadState, number> = {
	legacy_scope: 0,
	active: 1,
	verifying: 2,
	pending: 3,
	waiting: 4,
	needs_attention: 5,
};

const PENDING_STATUS = {
	state: "pending",
	label: "Recipient policy pending",
	explanation: "Current access remains in place while this Project is prepared.",
	deliveredCopiesMayRemain: true,
} as const;

const AVAILABILITY_LABELS: Record<DeviceAvailabilityState, string> = {
	available: "Available",
	offline: "Offline",
	unknown: "Presence unavailable",
};

function uniqueSorted(values: Iterable<string>): string[] {
	return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function projectStatus(
	projectId: string,
	statusesByProject: Map<string, RecipientPolicyReconciliationStatusV1["items"][number]>,
) {
	return statusesByProject.get(projectId) ?? PENDING_STATUS;
}

function overallStatus(projects: DeviceProjectProjection[]) {
	return projects.reduce<DeviceProjectProjection | null>((current, project) => {
		if (!current || STATUS_PRIORITY[project.state] > STATUS_PRIORITY[current.state]) return project;
		return current;
	}, null);
}

function actionForDevice(
	availability: DeviceAvailabilityState,
	status: RecipientPolicyReconciliationReadState | "no_projects",
): DeviceProjection["action"] {
	if (status === "needs_attention") return { label: "Review sharing", target: "sharing" };
	if (availability !== "available") return { label: "Check device health", target: "health" };
	if (status === "waiting" || status === "pending" || status === "verifying") {
		return { label: "View sharing status", target: "sharing" };
	}
	return null;
}

function deviceDisplayName(name: string, inventoryItem?: DeviceIdentityInventoryItemV1): string {
	if (inventoryItem && ["Enrolled device", "Peer device"].includes(name))
		return inventoryItem.displayName;
	if (name.trim() && name !== "Canonical device" && name !== "Unnamed device") return name;
	const resolved = inventoryItem?.displayName ?? "Unnamed device";
	return resolved === "Canonical device" ? "Unnamed device" : resolved;
}

function syncPeerLookup(peers?: DevicePeerSyncInput[]): Map<string, DevicePeerSyncInput> {
	return new Map((peers ?? []).map((peer) => [peer.deviceId, peer]));
}

function projectDisplayNames(projects: DevicesProjectInput[]): Map<string, string> {
	return new Map(projects.map((item) => [item.canonicalProjectIdentity, item.displayName]));
}

function activeIdentityNames(intent: RecipientPolicyIntentGraphV1): Map<string, string> {
	return new Map(
		intent.identities
			.filter((item) => item.status === "active" && item.mergedIntoIdentityId === null)
			.map((item) => [item.identityId, item.displayName]),
	);
}

export function projectDevices(
	intent: RecipientPolicyIntentGraphV1,
	reconciliation: RecipientPolicyReconciliationStatusV1,
	projects: DevicesProjectInput[],
	availabilityInput: DeviceAvailabilityInput[],
	peerRuntimeMetadataInput: DevicePeerRuntimeMetadataInput[] = [],
	inventory?: DeviceIdentityInventoryV1,
	localDeviceId = inventory?.items.find((item) => item.isLocal)?.deviceId,
	peerSyncInput?: DevicePeerSyncInput[],
): DevicesProjection {
	const identityNames = activeIdentityNames(intent);
	const projectNames = projectDisplayNames(projects);
	const availability = new Map(availabilityInput.map((item) => [item.deviceId, item.state]));
	const peerMetadata = new Map(peerRuntimeMetadataInput.map((item) => [item.deviceId, item]));
	const syncPeers = syncPeerLookup(peerSyncInput);
	const statuses = new Map(
		reconciliation.items.map((item) => [item.canonicalProjectIdentity, item]),
	);

	const devices = intent.identityDevices
		.filter((device) => device.status === "active" && identityNames.has(device.identityId))
		.map((device): DeviceProjection => {
			const presentation = devicePresentation(device, inventory, availability, localDeviceId);
			const runtimeMetadata = deviceRuntimeMetadata(device.deviceId, inventory, peerMetadata);
			const directProjectIds = uniqueSorted(
				intent.projectRecipients
					.filter(
						(item) =>
							item.status === "active" &&
							item.recipientKind === "identity" &&
							item.identityId === device.identityId,
					)
					.map((item) => item.canonicalProjectIdentity),
			);
			const toProject = (projectId: string) => {
				const displayName = projectNames.get(projectId);
				if (!displayName) return null;
				const status = projectStatus(projectId, statuses);
				return {
					canonicalProjectIdentity: projectId,
					displayName,
					state: status.state,
					statusLabel: status.label,
					statusCopy: status.explanation,
					deliveredCopiesMayRemain: status.deliveredCopiesMayRemain,
				} satisfies DeviceProjectProjection;
			};
			const directProjects = directProjectIds.flatMap((projectId) => {
				const project = toProject(projectId);
				return project ? [project] : [];
			});
			// Team eligibility is intentionally absent until this surface receives
			// authoritative effective-device facts rather than membership intent.
			const inheritedProjects: DeviceProjectProjection[] = [];
			const allProjects = [...directProjects, ...inheritedProjects];
			const status = overallStatus(allProjects);
			return {
				deviceId: device.deviceId,
				...presentation,
				identityId: device.identityId,
				identityName: identityNames.get(device.identityId) ?? "Identity unavailable",
				isPairedPeer: runtimeMetadata !== undefined,
				...(peerSyncInput
					? { syncPeer: deviceSyncPeer(device.deviceId, inventory, syncPeers) }
					: {}),
				reportedRuntimeVersion: runtimeMetadata?.runtimeVersion ?? null,
				runtimeVersionObservedAt: runtimeMetadata?.runtimeVersionObservedAt ?? null,
				directProjects,
				inheritedProjects,
				unavailableProjectCount: directProjectIds.length - directProjects.length,
				statusState: status?.state ?? "no_projects",
				statusLabel: status?.statusLabel ?? "Team access unknown",
				statusCopy: status?.statusCopy ?? "Open Team projects to review shared Project access.",
				deliveredCopiesMayRemain: allProjects.some((project) => project.deliveredCopiesMayRemain),
				action: actionForDevice(presentation.availability, status?.state ?? "no_projects"),
			};
		})
		.sort(
			(left, right) =>
				left.displayName.localeCompare(right.displayName) ||
				left.identityName.localeCompare(right.identityName),
		);
	return {
		devices,
		revokedDeviceCount: revokedCount(intent, identityNames, inventory),
	};
}

function revokedCount(
	intent: RecipientPolicyIntentGraphV1,
	identityNames: Map<string, string>,
	inventory: DeviceIdentityInventoryV1 | undefined,
): number {
	const intentRevoked = intent.identityDevices
		.filter((device) => device.status === "revoked" && identityNames.has(device.identityId))
		.map((device) => device.deviceId);
	return revokedDeviceTotal(inventory, intentRevoked);
}

function devicePresentation(
	device: { deviceId: string; displayName: string },
	inventory: DeviceIdentityInventoryV1 | undefined,
	availabilityByDevice: Map<string, DeviceAvailabilityState>,
	localDeviceId: string | undefined,
) {
	const item = inventory?.items.find((item) => item.evidenceDeviceIds.includes(device.deviceId));
	const states = deviceEvidenceIds(device.deviceId, inventory).map((id) =>
		availabilityByDevice.get(id),
	);
	let availability: DeviceAvailabilityState = "unknown";
	if (states.includes("offline")) availability = "offline";
	if (device.deviceId === localDeviceId || states.includes("available")) availability = "available";
	return {
		displayName: deviceDisplayName(device.displayName, item),
		availability,
		availabilityLabel: AVAILABILITY_LABELS[availability],
	};
}

function deviceRuntimeMetadata(
	deviceId: string,
	inventory: DeviceIdentityInventoryV1 | undefined,
	peers: Map<string, DevicePeerRuntimeMetadataInput>,
) {
	const candidates = deviceEvidenceIds(deviceId, inventory)
		.map((id) => peers.get(id))
		.filter((item): item is DevicePeerRuntimeMetadataInput => item !== undefined);
	const usable = candidates.filter((item) => item.runtimeVersion?.trim());
	if (usable.length === 0) return candidates[0];
	// Candidate order is direct ID, then sorted aliases; retain that order on timestamp ties.
	return usable.reduce((current, candidate) =>
		runtimeObservationTime(candidate) > runtimeObservationTime(current) ? candidate : current,
	);
}

function deviceSyncPeer(
	deviceId: string,
	inventory: DeviceIdentityInventoryV1 | undefined,
	peers: Map<string, DevicePeerSyncInput>,
): DevicePeerSyncInput | null {
	const direct = peers.get(deviceId);
	if (direct) return direct;
	const aliases = deviceEvidenceIds(deviceId, inventory)
		.filter((id) => id !== deviceId)
		.map((id) => peers.get(id))
		.filter((peer): peer is DevicePeerSyncInput => peer?.paired === true);
	// Multiple aliases must not turn a row action into a guess about the peer target.
	return aliases.length === 1 ? (aliases[0] ?? null) : null;
}

function runtimeObservationTime(metadata: DevicePeerRuntimeMetadataInput): number {
	const timestamp = Date.parse(metadata.runtimeVersionObservedAt ?? "");
	return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

function deviceEvidenceIds(deviceId: string, inventory?: DeviceIdentityInventoryV1): string[] {
	const item = inventory?.items.find((item) => item.evidenceDeviceIds.includes(deviceId));
	if (item?.state !== "configured" || !item.validatedFingerprint || item.conflictCodes.length > 0)
		return [deviceId];
	return [deviceId, ...item.evidenceDeviceIds.filter((id) => id !== deviceId).sort()];
}

function ProjectList({ empty, projects }: { empty: string; projects: DeviceProjectProjection[] }) {
	if (projects.length === 0) return <p className="small">{empty}</p>;
	return (
		<ul>
			{projects.map((project) => (
				<li key={project.canonicalProjectIdentity}>
					<strong>{project.displayName}</strong>
					<span className="small">
						{" "}
						— {project.statusLabel}. {project.statusCopy}
					</span>
				</li>
			))}
		</ul>
	);
}

interface SetupChoice {
	targetIdentityId: string;
	selected: boolean;
	explicit: boolean;
	itemSignature: string;
}

export function deviceIdentitySetupError(error: unknown): string {
	if (!(error instanceof DeviceIdentityBindingApiError)) {
		return "Identity setup is unavailable. Refresh Devices and try again.";
	}
	const exactMessages: Record<string, string> = {
		binding_preview_busy: "Identity setup is busy. Wait a moment, then retry.",
		binding_commit_busy: "Identity setup is busy. Wait a moment, then retry.",
		binding_evidence_stale:
			"Device information changed after review. Refresh Devices, review the current details, and try again.",
		binding_retry_stale:
			"Device information changed after review. Refresh Devices, review the current details, and try again.",
		binding_rebind_stale:
			"Device information changed after review. Refresh Devices, review the current details, and try again.",
		binding_unchanged_stale:
			"Device information changed after review. Refresh Devices, review the current details, and try again.",
		binding_write_stale:
			"Device information changed after review. Refresh Devices, review the current details, and try again.",
		device_pairing_required: "Pair this device before assigning an Identity.",
		device_service_role:
			"Service devices run coordinator checks and can't be assigned an Identity.",
		device_retired: "This device is blocked and can't be assigned an Identity.",
		device_rebind_confirmation_required:
			"Reassignment requires a separate confirmation of the previous and target Identities.",
		device_inventory_incomplete:
			"The complete device inventory is unavailable. Refresh after coordinator evidence is available.",
		device_inventory_truncated:
			"The complete device inventory is unavailable. Refresh after coordinator evidence is available.",
		binding_write_conflict:
			"Device evidence conflicts with this setup. Refresh Devices and review the device again.",
		binding_commit_conflict:
			"Device evidence conflicts with this setup. Refresh Devices and review the device again.",
		device_evidence_conflict:
			"Device evidence conflicts with this setup. Refresh Devices and review the device again.",
		target_identity_unavailable:
			"A selected device or Identity is no longer available. Refresh Devices and choose again.",
		device_unavailable:
			"A selected device or Identity is no longer available. Refresh Devices and choose again.",
		device_not_found:
			"A selected device or Identity is no longer available. Refresh Devices and choose again.",
		deciding_identity_unavailable:
			"The deciding Identity is unavailable. Open Identity administration to restore or replace it, then try again.",
	};
	const exactMessage = exactMessages[error.errorCode];
	if (exactMessage) return exactMessage;
	if (error.statusCode === 503) return "Identity setup is busy. Wait a moment, then retry.";
	if (error.statusCode === 409) {
		return "Device evidence conflicts with this setup. Refresh Devices and review the device again.";
	}
	if (error.statusCode === 404) {
		return "A selected device or Identity is no longer available. Refresh Devices and choose again.";
	}
	return "Identity setup could not be completed. Refresh Devices and try again.";
}

function newSetupChoice(
	item: DeviceIdentityInventoryItemV1,
	identityIds: Set<string>,
): SetupChoice {
	return {
		targetIdentityId:
			item.state === "setup_required" &&
			item.suggestedIdentityId &&
			identityIds.has(item.suggestedIdentityId)
				? item.suggestedIdentityId
				: "",
		selected: false,
		explicit: false,
		itemSignature: setupItemSignature(item),
	};
}

function setupItemSignature(item: DeviceIdentityInventoryItemV1): string {
	return JSON.stringify({
		deviceId: item.deviceId,
		evidenceDeviceIds: [...item.evidenceDeviceIds].sort(),
		state: item.state,
		identityId: item.identityId,
		suggestedIdentityId: item.suggestedIdentityId,
		validatedFingerprint: item.validatedFingerprint,
		isLocal: item.isLocal,
		sources: [...item.sources].sort(),
		conflictCodes: [...item.conflictCodes].sort(),
	});
}

function previewMatchesBindings(
	preview: DeviceIdentityBindingPreviewV1,
	request: DeviceIdentityBindingPreviewRequestV1,
	items: DeviceIdentityInventoryItemV1[],
	expectedAction: "bind" | "rebind",
): boolean {
	if (preview.status !== "ready" || preview.outcomes.length !== request.bindings.length) {
		return false;
	}
	const matchedOutcomes = new Set<number>();
	return request.bindings.every((binding) => {
		const item = items.find((candidate) => candidate.deviceId === binding.deviceId);
		const outcomeIndex = preview.outcomes.findIndex(
			(outcome, index) =>
				!matchedOutcomes.has(index) &&
				item?.evidenceDeviceIds.includes(outcome.deviceId) === true &&
				outcome.targetIdentityId === binding.targetIdentityId &&
				outcome.action === expectedAction,
		);
		if (outcomeIndex < 0) return false;
		matchedOutcomes.add(outcomeIndex);
		return true;
	});
}

const DEVICE_COMMIT_STATUS_ID = "devices-commit-status";

function setDeviceCommitStatus(message: string, tone: "success" | "warning" = "success"): void {
	const status = document.getElementById(DEVICE_COMMIT_STATUS_ID);
	if (!status) return;
	status.textContent = message;
	status.dataset.tone = tone;
}

function SetupRecoveryAction({
	item,
	options,
	onOpenPairing,
}: {
	item: DeviceIdentityInventoryItemV1;
	options: DevicesRendererOptions;
	onOpenPairing: PairingEntryHandler;
}) {
	if (item.state === "pairing_required") {
		return (
			<>
				<p>
					To assign an Identity, pair {item.displayName} with {localDeviceName(options)}. Manual
					pairing requires access to both devices.
				</p>
				<div className="device-identity-card-actions">
					<button
						aria-label={`Pair ${item.displayName}`}
						className="settings-button"
						onClick={(event) =>
							onOpenPairing(event.currentTarget, { deviceName: item.displayName })
						}
						type="button"
					>
						Set up manual pairing
					</button>
				</div>
			</>
		);
	}
	if (item.state !== "conflicted") return null;
	return (
		<p>
			Device evidence conflicts, so {item.displayName} cannot be assigned an Identity yet. Unpair or
			remove it below, then pair it again.
		</p>
	);
}

/** Lets a person remove an unused device without pairing or setting it up first. */
/** A card that has no Identity projection still needs the paired ID to unpair by. */
function inventoryItemTarget(
	item: DeviceIdentityInventoryItemV1,
	options: DevicesRendererOptions,
): DeviceTarget {
	return {
		deviceId: item.deviceId,
		displayName: item.displayName,
		syncPeer: options.peerSyncMetadata
			? deviceSyncPeer(item.deviceId, options.inventory, syncPeerLookup(options.peerSyncMetadata))
			: undefined,
	};
}

function SetupCardRemoval({
	item,
	options,
}: {
	item: DeviceIdentityInventoryItemV1;
	options: DevicesRendererOptions;
}) {
	const actions = deviceRemovalMenuActions(inventoryItemTarget(item, options), item, options);
	if (actions.length === 0) return null;
	return (
		<div className="device-identity-card-actions">
			{actions.map((action) => (
				<button
					key={action.label}
					aria-label={action.ariaLabel}
					className="settings-button"
					disabled={action.disabled}
					onClick={action.onSelect}
					type="button"
				>
					{action.label}
				</button>
			))}
		</div>
	);
}

function SetupGuidance({
	required,
	recovery,
	identityCount,
	onNavigate,
}: {
	required: number;
	recovery: string | null;
	identityCount: number;
	onNavigate: DevicesRendererOptions["onNavigate"];
}) {
	if (!required) return null;
	return (
		<>
			{recovery ? <p className="small">{recovery}</p> : null}
			{identityCount === 0 ? (
				<div>
					<p>No active Identity is available. Create or restore an Identity before setup.</p>
					<button
						className="settings-button"
						onClick={() => onNavigate?.("advanced_sync")}
						type="button"
					>
						Open Identity administration
					</button>
				</div>
			) : null}
		</>
	);
}

function SetupWorkflow({
	intent,
	inventory,
	items,
	onOpenPairing,
	options,
}: {
	intent: RecipientPolicyIntentGraphV1;
	inventory: DeviceIdentityInventoryV1;
	items: DeviceIdentityInventoryItemV1[];
	onOpenPairing: PairingEntryHandler;
	options: DevicesRendererOptions;
}) {
	const identities = intent.identities.filter(
		(identity) => identity.status === "active" && identity.mergedIntoIdentityId === null,
	);
	const identityNames = new Map(
		identities.map((identity) => [identity.identityId, identity.displayName]),
	);
	const identityIds = new Set(identityNames.keys());
	const [choices, setChoices] = useState<Record<string, SetupChoice>>(() =>
		Object.fromEntries(items.map((item) => [item.deviceId, newSetupChoice(item, identityIds)])),
	);
	const [reviewed, setReviewed] = useState<{
		preview: DeviceIdentityBindingPreviewV1;
		request: DeviceIdentityBindingPreviewRequestV1;
	} | null>(null);
	const [reviewConfirmed, setReviewConfirmed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [errorMessage, setErrorMessage] = useState("");
	const reviewHeading = useRef<HTMLHeadingElement>(null);
	const reviewRevision = useRef(0);
	const previewApi = options.previewBindings ?? previewDeviceIdentityBindings;
	const commitApi = options.commitBindings ?? commitDeviceIdentityBindings;
	const mutationsBlocked = identityMutationsBlocked(options);
	const previewReady =
		reviewed !== null && previewMatchesBindings(reviewed.preview, reviewed.request, items, "bind");
	const selectedItems = useMemo(
		() =>
			items.filter((item) => item.state === "setup_required" && choices[item.deviceId]?.selected),
		[choices, items],
	);
	const inventorySignature = JSON.stringify({
		items: inventory.items.map(setupItemSignature),
		coordinatorEvidence: inventory.coordinatorEvidence,
		truncated: inventory.truncated,
	});
	const identitySignature = identities
		.map((identity) => `${identity.identityId}:${identity.displayName}`)
		.sort()
		.join("|");

	useEffect(() => {
		if (reviewed) reviewHeading.current?.focus();
	}, [reviewed]);

	useEffect(() => {
		reviewRevision.current += 1;
		setBusy(false);
		setChoices((current) =>
			Object.fromEntries(
				items.map((item) => {
					const existing = current[item.deviceId];
					if (!existing) return [item.deviceId, newSetupChoice(item, identityIds)];
					if (item.state !== "setup_required") {
						return [item.deviceId, newSetupChoice(item, identityIds)];
					}
					const targetStillActive =
						existing.targetIdentityId !== "" && identityIds.has(existing.targetIdentityId);
					if (existing.itemSignature === setupItemSignature(item) && targetStillActive) {
						return [item.deviceId, existing];
					}
					if (existing.explicit && targetStillActive) {
						return [
							item.deviceId,
							{
								...existing,
								selected: false,
								itemSignature: setupItemSignature(item),
							},
						];
					}
					return [item.deviceId, newSetupChoice(item, identityIds)];
				}),
			),
		);
		setReviewed(null);
		setReviewConfirmed(false);
	}, [inventorySignature, identitySignature]);

	const update = (deviceId: string, changes: Partial<SetupChoice>) => {
		reviewRevision.current += 1;
		setBusy(false);
		setChoices((current) => ({
			...current,
			[deviceId]: { ...current[deviceId], ...changes } as SetupChoice,
		}));
		setReviewed(null);
		setReviewConfirmed(false);
		setErrorMessage("");
		setDeviceCommitStatus("");
	};

	const request = (
		selected: DeviceIdentityInventoryItemV1[],
	): DeviceIdentityBindingPreviewRequestV1 => ({
		bindings: selected.map((item) => {
			const choice = choices[item.deviceId];
			return {
				deviceId: item.deviceId,
				targetIdentityId: choice?.targetIdentityId ?? "",
				// The API requires this marker to preview a binding. Final consent remains gated by
				// the reviewed digest and the confirmation control shown after the server preview.
				confirmed: true,
			};
		}),
	});

	const review = async (selected: DeviceIdentityInventoryItemV1[]) => {
		if (mutationsBlocked) {
			setErrorMessage("Refresh Devices before reviewing Identity setup.");
			return;
		}
		if (selected.some((item) => item.state !== "setup_required")) {
			setErrorMessage("Only devices that require Identity setup can be reviewed here.");
			return;
		}
		const setupGate = deviceIdentitySetupGate(inventory, identityAccess(options));
		if (setupGate.blocked) {
			setErrorMessage(setupGate.recovery ?? "Identity setup is unavailable.");
			return;
		}
		if (
			selected.length === 0 ||
			selected.some((item) => !choices[item.deviceId]?.targetIdentityId)
		) {
			setErrorMessage("Choose an Identity for every selected device before review.");
			return;
		}
		setBusy(true);
		setErrorMessage("");
		setDeviceCommitStatus("");
		const revision = reviewRevision.current;
		try {
			const previewRequest = request(selected);
			const preview = await previewApi(previewRequest);
			if (revision === reviewRevision.current) {
				if (!previewMatchesBindings(preview, previewRequest, selected, "bind")) {
					setErrorMessage("Identity setup preview was incomplete. Refresh and try again.");
				} else {
					setReviewed({ preview, request: previewRequest });
				}
			}
		} catch (error) {
			if (revision === reviewRevision.current) setErrorMessage(deviceIdentitySetupError(error));
		}
		if (revision === reviewRevision.current) setBusy(false);
	};

	const commit = async () => {
		if (!reviewed || !reviewConfirmed || mutationsBlocked || !previewReady) return;
		setBusy(true);
		setErrorMessage("");
		try {
			await commitApi({
				...reviewed.request,
				reviewedInventoryDigest: reviewed.preview.reviewedInventoryDigest,
			});
			setReviewed(null);
			setReviewConfirmed(false);
			setDeviceCommitStatus("Identity setup completed.");
			const refreshed = await options.onCommitted?.();
			setDeviceCommitStatus(
				refreshed === false
					? "Identity setup completed, but refreshing Devices and Sharing failed. Refresh to see current state."
					: refreshed === true
						? "Identity setup completed. Devices and Sharing were refreshed."
						: "Identity setup completed.",
			);
			document.getElementById("devices-heading")?.focus();
		} catch (error) {
			setErrorMessage(deviceIdentitySetupError(error));
		}
		setBusy(false);
	};

	const setupRequired = items.filter((item) => item.state === "setup_required");
	if (items.length === 0) return null;
	const gate = deviceIdentitySetupGate(inventory, identityAccess(options));
	const setupBlocked = gate.blocked || mutationsBlocked;
	return (
		<>
			{errorMessage ? <p role="alert">{errorMessage}</p> : null}
			<SetupGuidance
				required={setupRequired.length}
				recovery={gate.recovery}
				identityCount={identities.length}
				onNavigate={options.onNavigate}
			/>
			{setupRequired.length > 1 ? (
				<div className="device-identity-setup-summary">
					<strong>{setupRequired.length.toLocaleString()} devices need Identity setup</strong>
					<button
						className="settings-button"
						disabled={busy || mutationsBlocked || selectedItems.length === 0}
						onClick={() => void review(selectedItems)}
						type="button"
					>
						Review {selectedItems.length.toLocaleString()} selected
					</button>
				</div>
			) : null}
			<ul className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
				{items.map((item, index) => {
					const choice = choices[item.deviceId];
					const titleId = `device-inventory-title-${index}`;
					return (
						<li key={item.deviceId}>
							<article
								aria-labelledby={titleId}
								className="peer-card peer-card--padded recipient-policy-sharing-card device-identity-setup-card"
								id={`device-identity-card-${item.deviceId}`}
								tabIndex={-1}
							>
								<div className="peer-title recipient-policy-sharing-card-title">
									<h3 id={titleId}>
										{item.displayName}
										{item.isLocal ? " (this device)" : ""}
									</h3>
									<span className="badge actor-badge">
										{item.state === "setup_required"
											? "Setup required"
											: item.state === "pairing_required"
												? "Pairing required"
												: item.state === "conflicted"
													? "Review required"
													: "Configured"}
									</span>
								</div>
								{item.state === "setup_required" ? (
									<>
										<fieldset>
											<legend>Assign an existing Identity</legend>
											{setupRequired.length > 1 ? (
												<label>
													<input
														aria-label={`Select for setup: ${item.displayName}`}
														checked={choice?.selected ?? false}
														disabled={setupBlocked}
														onInput={(event) =>
															update(item.deviceId, { selected: event.currentTarget.checked })
														}
														type="checkbox"
													/>{" "}
													Select for setup
												</label>
											) : null}
											<label htmlFor={`${titleId}-identity`}>Identity</label>
											<NativeSelect
												aria-label={`Choose an Identity for ${item.displayName}`}
												disabled={setupBlocked}
												id={`${titleId}-identity`}
												onInput={(event) =>
													update(item.deviceId, {
														targetIdentityId: event.currentTarget.value,
														explicit: true,
													})
												}
												value={choice?.targetIdentityId ?? ""}
											>
												<option value="">Choose Identity…</option>
												{identities.map((identity) => (
													<option key={identity.identityId} value={identity.identityId}>
														{identity.displayName}
													</option>
												))}
											</NativeSelect>
											{item.suggestedIdentityId && identityNames.has(item.suggestedIdentityId) ? (
												<p className="small">
													Suggested from historical device information. Review it before applying
													setup.
												</p>
											) : null}
										</fieldset>
										<div className="device-identity-card-actions">
											<button
												aria-label={`Review this device: ${item.displayName}`}
												className="settings-button"
												disabled={busy || setupBlocked || !choice?.targetIdentityId}
												onClick={() => void review([item])}
												type="button"
											>
												Review this device
											</button>
										</div>
									</>
								) : (
									<SetupRecoveryAction
										item={item}
										options={options}
										onOpenPairing={onOpenPairing}
									/>
								)}
								<DeviceRejoinNotice item={item} localDeviceId={directLocalDeviceId(options)} />
								<SetupCardRemoval item={item} options={options} />
							</article>
						</li>
					);
				})}
			</ul>
			{reviewed ? (
				<section
					aria-labelledby="device-identity-review-heading"
					className="peer-card peer-card--padded device-identity-review-panel"
				>
					<h3 id="device-identity-review-heading" ref={reviewHeading} tabIndex={-1}>
						Review Identity setup
					</h3>
					<ul>
						{reviewed.preview.outcomes.map((outcome) => (
							<li key={outcome.deviceId}>
								<strong>{outcome.displayName}:</strong>{" "}
								{outcome.previousIdentityId
									? (identityNames.get(outcome.previousIdentityId) ?? "Unavailable Identity")
									: "No Identity"}{" "}
								→ {identityNames.get(outcome.targetIdentityId) ?? "Unavailable Identity"}
							</li>
						))}
					</ul>
					<p>
						Identity setup records device ownership only. It does not grant Projects, Team
						membership, or sync access.
					</p>
					<label>
						<input
							checked={reviewConfirmed}
							disabled={mutationsBlocked}
							onInput={(event) => setReviewConfirmed(event.currentTarget.checked)}
							type="checkbox"
						/>{" "}
						I reviewed every device and target Identity
					</label>
					<div className="peer-actions">
						<button
							className="settings-button"
							disabled={busy}
							onClick={() => {
								setReviewed(null);
								setReviewConfirmed(false);
							}}
							type="button"
						>
							Back
						</button>
						<button
							className="settings-button sync-dialog-confirm"
							disabled={busy || mutationsBlocked || !reviewConfirmed || !previewReady}
							onClick={() => void commit()}
							type="button"
						>
							Apply setup to {reviewed.request.bindings.length.toLocaleString()}{" "}
							{reviewed.request.bindings.length === 1 ? "device" : "devices"}
						</button>
					</div>
				</section>
			) : null}
		</>
	);
}

type ConfiguredRebindProps = {
	controlKey: string;
	intent: RecipientPolicyIntentGraphV1;
	inventory: DeviceIdentityInventoryV1;
	item: DeviceIdentityInventoryItemV1;
	options: DevicesRendererOptions;
	previousIdentityName: string;
	triggerRef?: RefObject<HTMLButtonElement>;
};

function RebindTrigger({
	blocked,
	id,
	onClick,
	open,
	triggerRef,
}: {
	blocked: boolean;
	id: string;
	onClick: () => void;
	open: boolean;
	triggerRef?: RefObject<HTMLButtonElement>;
}) {
	return (
		<button
			aria-expanded={open}
			className="settings-button"
			disabled={blocked}
			id={id}
			onClick={onClick}
			ref={triggerRef}
			type="button"
		>
			Change Identity…
		</button>
	);
}

function RebindGuidance({ hasAlternative }: { hasAlternative: boolean }) {
	return (
		<>
			<p className="small">This changes who owns the device; it does not rename it.</p>
			{hasAlternative ? null : (
				<p className="small" role="status">
					No other active Identity is available for reassignment.
				</p>
			)}
		</>
	);
}

function ConfiguredRebind(props: ConfiguredRebindProps) {
	if (!hasAlternativeIdentity(props.intent, props.item.identityId)) return null;
	return <ConfiguredRebindForm {...props} />;
}

function ConfiguredRebindForm({
	controlKey,
	intent,
	inventory,
	item,
	options,
	previousIdentityName,
	triggerRef,
}: ConfiguredRebindProps) {
	const identities = intent.identities.filter(
		(identity) =>
			identity.status === "active" &&
			identity.mergedIntoIdentityId === null &&
			identity.identityId !== item.identityId,
	);
	const [open, setOpen] = useState(false);
	const [targetIdentityId, setTargetIdentityId] = useState("");
	const [confirmed, setConfirmed] = useState(false);
	const [reviewed, setReviewed] = useState<{
		preview: DeviceIdentityBindingPreviewV1;
		request: DeviceIdentityBindingPreviewRequestV1;
	} | null>(null);
	const [reviewConfirmed, setReviewConfirmed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const reviewRevision = useRef(0);
	const previousIdentity = previousIdentityName;
	const identityNames = new Map(
		intent.identities.map((identity) => [identity.identityId, identity.displayName]),
	);
	const reviewedOutcome =
		reviewed?.preview.status === "ready" && reviewed.preview.outcomes.length === 1
			? reviewed.preview.outcomes[0]
			: null;
	const previewReady =
		reviewed !== null &&
		previewMatchesBindings(reviewed.preview, reviewed.request, [item], "rebind");
	const gate = deviceIdentitySetupGate(inventory, identityAccess(options));
	const rebindBlocked = gate.blocked || identityMutationsBlocked(options);
	const triggerId = `configured-rebind-trigger-${controlKey}`;
	const targetIdentity =
		identities.find((identity) => identity.identityId === targetIdentityId)?.displayName ?? "";
	const identitySignature = identities
		.map((identity) => identity.identityId)
		.sort()
		.join("|");
	const itemSignature = setupItemSignature(item);
	useEffect(() => {
		reviewRevision.current += 1;
		setBusy(false);
		if (
			targetIdentityId &&
			!identities.some((identity) => identity.identityId === targetIdentityId)
		) {
			setTargetIdentityId("");
			setConfirmed(false);
		}
		setReviewed(null);
		setReviewConfirmed(false);
	}, [identitySignature, itemSignature]);
	const review = async () => {
		if (rebindBlocked) {
			setError(gate.recovery ?? "Identity reassignment is unavailable.");
			return;
		}
		if (!targetIdentityId || !confirmed) {
			setError("Choose a target Identity and confirm the reassignment before review.");
			return;
		}
		setBusy(true);
		setError("");
		setDeviceCommitStatus("");
		const revision = reviewRevision.current;
		try {
			const request: DeviceIdentityBindingPreviewRequestV1 = {
				bindings: [{ deviceId: item.deviceId, targetIdentityId, confirmed, allowRebind: true }],
			};
			const preview = await (options.previewBindings ?? previewDeviceIdentityBindings)(request);
			if (revision === reviewRevision.current) {
				if (preview.status !== "ready") {
					setError(
						deviceIdentitySetupError(
							new DeviceIdentityBindingApiError(
								409,
								preview.errorCode ?? "binding_preview_unavailable",
								preview,
							),
						),
					);
				} else if (!previewMatchesBindings(preview, request, [item], "rebind")) {
					setError("Identity reassignment preview was incomplete. Refresh and try again.");
				} else {
					setReviewed({ preview, request });
				}
			}
		} catch (caught) {
			if (revision === reviewRevision.current) setError(deviceIdentitySetupError(caught));
		}
		if (revision === reviewRevision.current) setBusy(false);
	};
	const commit = async () => {
		if (!reviewed || !reviewConfirmed || rebindBlocked || !previewReady) return;
		setBusy(true);
		setError("");
		try {
			await (options.commitBindings ?? commitDeviceIdentityBindings)({
				...reviewed.request,
				reviewedInventoryDigest: reviewed.preview.reviewedInventoryDigest,
			});
			setOpen(false);
			setTargetIdentityId("");
			setConfirmed(false);
			setReviewed(null);
			setReviewConfirmed(false);
			setDeviceCommitStatus("Identity reassignment completed.");
			const refreshed = await options.onCommitted?.();
			setDeviceCommitStatus(rebindCommitStatus(refreshed));
			(
				document.getElementById(`device-actions-${item.deviceId}`) ??
				document.getElementById("devices-heading")
			)?.focus();
		} catch (caught) {
			setError(deviceIdentitySetupError(caught));
		}
		setBusy(false);
	};
	return (
		<div className="device-identity-rebind">
			<RebindTrigger
				blocked={rebindBlocked}
				id={triggerId}
				onClick={() => {
					reviewRevision.current += 1;
					setBusy(false);
					setOpen(!open);
					setReviewed(null);
					setReviewConfirmed(false);
					setError("");
					setDeviceCommitStatus("");
				}}
				open={open}
				triggerRef={triggerRef}
			/>
			{gate.recovery ? <p className="small">{gate.recovery}</p> : null}
			{open ? (
				<fieldset>
					<legend>Change device Identity</legend>
					<p>
						<strong>Current Identity:</strong> {previousIdentity}
					</p>
					<RebindGuidance hasAlternative={identities.length > 0} />
					<label htmlFor={`configured-rebind-${controlKey}`}>Target Identity</label>
					<NativeSelect
						disabled={rebindBlocked}
						id={`configured-rebind-${controlKey}`}
						onInput={(event) => {
							reviewRevision.current += 1;
							setBusy(false);
							setTargetIdentityId(event.currentTarget.value);
							setConfirmed(false);
							setReviewed(null);
							setReviewConfirmed(false);
						}}
						value={targetIdentityId}
					>
						<option value="">Choose a different Identity…</option>
						{identities.map((identity) => (
							<option key={identity.identityId} value={identity.identityId}>
								{identity.displayName}
							</option>
						))}
					</NativeSelect>
					<label>
						<input
							checked={confirmed}
							disabled={rebindBlocked || !targetIdentityId}
							onInput={(event) => {
								reviewRevision.current += 1;
								setBusy(false);
								setConfirmed(event.currentTarget.checked);
								setReviewed(null);
								setReviewConfirmed(false);
							}}
							type="checkbox"
						/>{" "}
						Confirm reassigning {item.displayName} to {targetIdentity || "the selected Identity"}
					</label>
					<button
						className="settings-button"
						disabled={busy || rebindBlocked}
						onClick={() => void review()}
						type="button"
					>
						Review reassignment
					</button>
					{reviewed ? (
						<div className="device-identity-rebind-review">
							<h4>Review reassignment</h4>
							<p>
								{reviewedOutcome?.displayName}:{" "}
								{reviewedOutcome?.previousIdentityId
									? (identityNames.get(reviewedOutcome.previousIdentityId) ??
										"Unavailable Identity")
									: "No Identity"}{" "}
								→{" "}
								{identityNames.get(reviewedOutcome?.targetIdentityId ?? "") ??
									"Unavailable Identity"}
							</p>
							<p className="small">
								This changes device ownership only. It does not grant Projects, Team membership, or
								sync access.
							</p>
							<label>
								<input
									checked={reviewConfirmed}
									disabled={rebindBlocked}
									onInput={(event) => setReviewConfirmed(event.currentTarget.checked)}
									type="checkbox"
								/>{" "}
								I reviewed the previous and target Identities
							</label>
							<button
								className="settings-button sync-dialog-confirm"
								disabled={busy || rebindBlocked || !reviewConfirmed || !previewReady}
								onClick={() => void commit()}
								type="button"
							>
								Reassign Identity
							</button>
						</div>
					) : null}
					{error ? (
						<p aria-live="assertive" role="alert">
							{error}
						</p>
					) : null}
				</fieldset>
			) : null}
		</div>
	);
}

function rebindCommitStatus(refreshed: boolean | undefined): string {
	if (refreshed === false) {
		return "Identity reassignment completed, but refreshing Devices and Sharing failed. Refresh to see current state.";
	}
	if (refreshed === true) {
		return "Identity reassignment completed. Devices and Sharing were refreshed.";
	}
	return "Identity reassignment completed.";
}

function availabilityPipState(availability: DeviceAvailabilityState) {
	if (availability === "available") return "online" as const;
	return availability;
}

function rebindMenuBlocked(
	inventoryItem: DeviceIdentityInventoryItemV1 | undefined,
	options: DevicesRendererOptions,
): boolean {
	return (
		!inventoryItem ||
		!options.inventory ||
		deviceIdentitySetupGate(options.inventory, identityAccess(options)).blocked ||
		identityMutationsBlocked(options)
	);
}

function deviceSyncMenuAction({
	device,
	options,
	busy,
	onSelect,
}: {
	device: DeviceProjection;
	options: DevicesRendererOptions;
	busy: boolean;
	onSelect: () => void;
}): MenuAction[] {
	if (
		!device.syncPeer?.paired ||
		directLocalDeviceId(options) === device.deviceId ||
		!options.onSyncDevice
	)
		return [];
	return [
		{
			ariaLabel: `Sync ${device.displayName}`,
			disabled:
				busy ||
				!device.syncPeer.statusAvailable ||
				options.syncStatusUnavailable === true ||
				options.refreshError === true,
			onSelect,
			label: busy ? "Syncing…" : "Sync this device",
		},
	];
}

function deviceNavigationMenuAction(
	device: DeviceProjection,
	options: DevicesRendererOptions,
): MenuAction[] {
	const action = device.action;
	if (!action || !options.onNavigate) return [];
	return [
		{
			ariaLabel: `${action.label} for ${device.displayName}`,
			label: action.label,
			onSelect: () => options.onNavigate?.(action.target),
			ref: (element) => {
				if (element)
					deviceActionFocusIdentities.set(element, {
						control: "action",
						deviceId: device.deviceId,
						target: action.target,
					});
			},
		},
	];
}

function deviceRenameMenuAction(options: DevicesRendererOptions, onRename: () => void): MenuAction {
	return {
		// The form cannot accept input while the device list is unavailable.
		disabled: options.inventoryUnavailable === true || options.refreshError === true,
		label: "Rename device…",
		onSelect: onRename,
	};
}

/** Removal and block act on a person's device other than this one. */
type DeviceTarget = Pick<DeviceProjection, "deviceId" | "displayName" | "syncPeer">;

function deviceRemovalMenuActions(
	device: DeviceTarget,
	inventoryItem: DeviceIdentityInventoryItemV1 | undefined,
	options: DevicesRendererOptions,
): MenuAction[] {
	if (
		inventoryItem?.state === "service" ||
		inventoryItem?.isLocal ||
		directLocalDeviceId(options) === device.deviceId
	)
		return [];
	const confirmation = options.removalConfirmation;
	const enrolled = inventoryItem?.sources.includes("coordinator_enrollment") === true;
	// Unpair needs only the saved pairing, so it does not wait for the ownership inventory.
	// The sync status reports a pairing even when the inventory failed to load.
	const inventoryPaired = inventoryItem?.sources.includes("sync_peer") === true;
	const paired = inventoryPaired || device.syncPeer?.paired === true;
	const blocked = identityMutationsBlocked(options);
	const actions: MenuAction[] = [];
	if (confirmation && inventoryItem && (enrolled || inventoryPaired)) {
		actions.push({
			ariaLabel: `Remove ${device.displayName}`,
			disabled: blocked,
			label: "Remove device…",
			onSelect: () => void removeFromMenu(device, options, confirmation),
		});
	}
	if (paired) {
		actions.push({
			ariaLabel: `Unpair ${device.displayName}`,
			disabled: false,
			label: "Unpair device…",
			onSelect: () => void disconnectFromMenu(device, options),
		});
	}
	if (confirmation && options.enrolledDeviceBlock && enrolled) {
		actions.push({
			ariaLabel: `Block ${device.displayName} permanently`,
			disabled: blocked,
			label: "Block device permanently…",
			onSelect: () => void blockFromMenu(device, options, confirmation.confirm),
		});
	}
	return actions;
}

async function disconnectFromMenu(device: DeviceTarget, options: DevicesRendererOptions) {
	// The pairing may be saved under another ID than the one shown, and the route needs that ID.
	const pairedId = device.syncPeer?.deviceId ?? device.deviceId;
	const feedback = await confirmAndDisconnectDevice(
		{ deviceId: pairedId, displayName: device.displayName },
		options.disconnect,
	);
	if (!feedback) return;
	const refreshed = await Promise.resolve()
		.then(() => options.onCommitted?.())
		.catch(() => false);
	const stale = refreshed === false;
	setDeviceCommitStatus(
		stale ? `${feedback.message} Refresh Devices to update this list.` : feedback.message,
		stale ? "warning" : feedback.tone,
	);
	document.getElementById("devices-heading")?.focus();
}

async function blockFromMenu(
	device: DeviceTarget,
	options: DevicesRendererOptions,
	confirm: DeviceRemovalConfirmationDependencies["confirm"] | undefined,
) {
	const name = device.displayName;
	try {
		const outcome = await confirmAndBlockEnrolledDevice(device, confirm);
		if (outcome === null) return;
		const messages = {
			blocked: `${name} is permanently blocked.`,
			"removed-but-block-refused": `${name} was removed. Block it permanently from Removed devices.`,
			"removed-block-unknown": `${name} was removed. Refresh Removed devices to check whether it was blocked.`,
			unknown: `Could not confirm the outcome for ${name}. Refresh Devices before trying again.`,
			refused: `Could not block ${name}. No removal was confirmed.`,
		};
		await Promise.resolve()
			.then(() => options.onCommitted?.())
			.catch(() => {});
		setDeviceCommitStatus(messages[outcome], outcome === "blocked" ? "success" : "warning");
		document.getElementById("devices-heading")?.focus();
	} catch {
		setDeviceCommitStatus(
			`Could not review ${name} for Block. Refresh Devices before trying again.`,
			"warning",
		);
	}
}

async function removeFromMenu(
	device: DeviceTarget,
	options: DevicesRendererOptions,
	confirmation: Partial<DeviceRemovalConfirmationDependencies>,
) {
	let result: Awaited<ReturnType<typeof confirmAndCommitDeviceRemoval>>;
	try {
		result = await confirmAndCommitDeviceRemoval(device, confirmation);
	} catch (error) {
		setDeviceCommitStatus(removalFailureMessage(device.displayName, error), "warning");
		document.getElementById(DEVICE_COMMIT_STATUS_ID)?.focus();
		return;
	}
	if (!result) return;
	const refreshed = await Promise.resolve()
		.then(() => options.onCommitted?.())
		.catch(() => false);
	if ("mode" in result) {
		const message =
			result.mode === "already_removed"
				? `${device.displayName} was already removed. This device cleared its sync progress.`
				: `${device.displayName} is removed from this device. Remove it on your other devices too.`;
		setDeviceCommitStatus(
			refreshed === false ? `${message} Refresh Devices to update this list.` : message,
			refreshed === false ? "warning" : "success",
		);
		document.getElementById("devices-heading")?.focus();
		return;
	}
	const status = coordinatorRemovalStatus(device.displayName, result, refreshed === false);
	setDeviceCommitStatus(status.message, status.tone);
	document.getElementById("devices-heading")?.focus();
}

function removalFailureMessage(name: string, error: unknown): string {
	if (error instanceof DeviceRemovalPreviewError) {
		switch (error.code) {
			case "coordinator_update_required":
				return `Could not review removal of ${name}. Update the coordinator and apply its pending migrations, then try again. No removal was sent.`;
			case "coordinator_admin_required":
				return `Could not review removal of ${name}. This Viewer needs the coordinator admin secret. Contact your coordinator administrator. No removal was sent. To stop syncing with it from this device only, choose Unpair device.`;
			case "device_removal_unavailable":
				if (error.statusCode === 0)
					return `Could not load the removal preview for ${name}. Check your connection to the Viewer and refresh Devices before trying again. No removal was sent.`;
				return `Could not review removal of ${name}. Ask your administrator to check the coordinator's version, migrations, and connectivity, then try again. No removal was sent.`;
			default:
				return `Could not review removal of ${name}. Refresh Devices before trying again. No removal was sent.`;
		}
	}
	if (error instanceof DeviceRemovalCommitError && error.code === "removal_outcome_unknown")
		return `Could not confirm the removal. Refresh Devices to see whether ${name} was removed before you try again.`;
	return `Could not remove ${name}. Refresh Devices before trying again.`;
}

function coordinatorRemovalStatus(
	name: string,
	result: DeviceRemovalResult,
	refreshFailed: boolean,
) {
	const messages = [`${name} is removed.`];
	const supportedIds = new Set(
		result.progress?.filter((peer) => peer.state !== "older").map((peer) => peer.device_id),
	);
	const older = [
		...new Set(
			result.progress
				?.filter((peer) => peer.state === "older" && !supportedIds.has(peer.device_id))
				.map((peer) => peer.display_name?.trim() || peer.device_id),
		),
	];
	if (older.length) messages.push(removalCompatibilityNotice(name, older));
	if (result.progress === null)
		messages.push("Could not check whether other devices have stopped syncing.");
	if (refreshFailed || result.local_cleanup === "deferred" || result.refresh_pending)
		messages.push("Refresh Devices to check local sync status.");
	return {
		message: messages.join(" "),
		tone: messages.length > 1 ? "warning" : "success",
	} as const;
}

function DeviceRowMenu({
	device,
	canReassign,
	inventoryItem,
	onDetails,
	detailsId,
	detailsOpen,
	onRebind,
	onRename,
	onSync,
	syncBusy,
	options,
}: {
	device: DeviceProjection;
	canReassign: boolean;
	inventoryItem?: DeviceIdentityInventoryItemV1;
	onDetails: () => void;
	detailsId: string;
	detailsOpen: boolean;
	onRebind: () => void;
	onRename: () => void;
	onSync: () => void;
	syncBusy: boolean;
	options: DevicesRendererOptions;
}) {
	const rebindBlocked = rebindMenuBlocked(inventoryItem, options);
	const actions: MenuAction[] = [
		...deviceSyncMenuAction({ device, options, busy: syncBusy, onSelect: onSync }),
		...deviceNavigationMenuAction(device, options),
		{
			ariaControls: detailsId,
			ariaExpanded: detailsOpen,
			label: "Device details",
			onSelect: onDetails,
		},
		deviceRenameMenuAction(options, onRename),
		...deviceRemovalMenuActions(device, inventoryItem, options),
		...(inventoryItem && canReassign
			? [
					{
						disabled: rebindBlocked,
						label: "Change Identity…",
						onSelect: onRebind,
						focusAfterClose: () =>
							document.getElementById(`configured-rebind-${device.deviceId}`)?.focus(),
					},
				]
			: []),
	];
	return (
		<ActionMenu
			actions={actions}
			label={`Actions for ${device.displayName}`}
			triggerId={`device-actions-${device.deviceId}`}
			triggerRef={(element) => {
				if (element) {
					deviceActionFocusIdentities.set(element, {
						control: "menu",
						deviceId: device.deviceId,
						target: device.action?.target,
					});
				}
			}}
		/>
	);
}

function rememberDetailsFocus(deviceId: string) {
	return (element: HTMLTableRowElement | null) => {
		if (element) deviceActionFocusIdentities.set(element, { control: "menu", deviceId });
	};
}

function openConfiguredRebind(deviceId: string, trigger: HTMLButtonElement | null) {
	if (trigger?.getAttribute("aria-expanded") !== "true") {
		trigger?.click();
		return;
	}
	document.getElementById(`configured-rebind-${deviceId}`)?.focus();
}

function DeviceNameCell({
	device,
	inventoryItem,
	onRenameClose,
	options,
	renameRequest,
}: {
	device: DeviceProjection;
	inventoryItem?: DeviceIdentityInventoryItemV1;
	onRenameClose: () => void;
	options: DevicesRendererOptions;
	renameRequest: number;
}) {
	return (
		<td className="devices-table-device">
			<strong>{device.displayName}</strong>
			<RenameDevicePanel
				device={device}
				onClose={() => {
					onRenameClose();
					document.getElementById(`device-actions-${device.deviceId}`)?.focus();
				}}
				focusRequest={renameRequest}
				open={renameRequest > 0}
				options={options}
			/>
			{directLocalDeviceId(options) === device.deviceId ? (
				<Chip tone="actor-badge local" variant="badge">
					This device
				</Chip>
			) : null}
			<DeviceNameSyncState device={device} options={options} />
			{inventoryItem ? (
				<DeviceRejoinNotice item={inventoryItem} localDeviceId={directLocalDeviceId(options)} />
			) : null}
		</td>
	);
}

function syncHealthLabel(
	device: DeviceProjection,
	isLocal: boolean,
	statusUnavailable: boolean,
): string {
	const peer = device.syncPeer;
	if (isLocal) return "This device";
	if (statusUnavailable) return "Not verified";
	if (!peer) return "No sync connection";
	if (!peer.paired) return "Pairing required";
	// A refusal names what to fix, so it comes before the failed directions it causes.
	const refusal = directSyncRefusalView(peer.directSyncRefusal);
	if (refusal) return refusal.badgeLabel;
	const sendFailed = peer.syncHealth?.send.state === "needs_attention";
	const receiveFailed = peer.syncHealth?.receive.state === "needs_attention";
	if (sendFailed && receiveFailed) return "Send and receive failed";
	if (sendFailed) return "Send failed";
	if (receiveFailed) return "Receive failed";
	if (peer.syncHealth?.state === "needs_attention") return "Attempt failed";
	// A device whose changes are missing here never reads as OK.
	const missing = peer.waiting ?? peer.unapplied;
	if (peer.syncHealth?.state === "exchange_succeeded" && missing) return missing.label;
	return evidenceLabel(peer.syncHealth);
}

function deviceSyncStatusUnavailable(device: DeviceProjection, options: DevicesRendererOptions) {
	return (
		options.syncStatusUnavailable === true ||
		options.refreshError === true ||
		device.syncPeer?.statusAvailable === false
	);
}

/** Missing changes color a device that would otherwise read as working. */
function syncHealthTone(peer: DevicePeerSyncInput | null | undefined) {
	const health = peer?.syncHealth?.state;
	const incomplete = Boolean(peer?.waiting) || peer?.unapplied?.state === "incomplete";
	return incomplete && health !== "needs_attention" ? "stale" : health;
}

function DeviceNameSyncState({
	device,
	options,
}: {
	device: DeviceProjection;
	options: DevicesRendererOptions;
}) {
	const isLocal = directLocalDeviceId(options) === device.deviceId;
	if (isLocal) return null;
	const unavailable = deviceSyncStatusUnavailable(device, options);
	const showState = device.syncPeer?.paired && !unavailable;
	return (
		<>
			<SyncHealthState
				label={`Sync: ${syncHealthLabel(device, isLocal, unavailable)}`}
				state={showState ? syncHealthTone(device.syncPeer) : undefined}
			/>
			{showState && device.syncPeer ? (
				<DeviceWaitingChanges peerId={device.syncPeer.deviceId} waiting={device.syncPeer.waiting} />
			) : null}
			{showState ? <DeviceUnapplied peer={device.syncPeer} /> : null}
			{showState && device.syncPeer ? (
				<DeviceCopyChoices peerId={device.syncPeer.deviceId} />
			) : null}
		</>
	);
}

function DeviceUnapplied({ peer }: { peer: DevicePeerSyncInput | null | undefined }) {
	const unapplied = peer?.unapplied;
	const earlier = peer?.unappliedEarlier;
	if (!unapplied && !earlier) return null;
	return (
		<div className="small devices-unapplied">
			{unapplied ? <p>{unapplied.message}</p> : null}
			{unapplied?.spaces.map((space) => (
				<p key={`${space.label}:${space.since}`}>
					{space.label ?? "More than one Space"}: {changeCount(space.open + space.seen)} since{" "}
					{formatTimestamp(space.since)}
				</p>
			))}
			{earlier ? <p>{earlier}</p> : null}
		</div>
	);
}

const changeCount = (count: number) => (count === 1 ? "1 change" : `${count} changes`);

function DeviceSyncCell({
	device,
	isLocal,
	statusUnavailable,
	feedback,
	busy,
}: {
	device: DeviceProjection;
	isLocal: boolean;
	statusUnavailable: boolean;
	feedback: DeviceSyncFeedback | null;
	busy: boolean;
}) {
	const peer = device.syncPeer;
	const showCounts = peer?.paired && !statusUnavailable && !isLocal;
	const refusal = showCounts ? directSyncRefusalView(peer?.directSyncRefusal) : null;
	// A refusal already says what to fix, and a working device needs no advice.
	const working = peer?.syncHealth?.state === "exchange_succeeded";
	const nextStep = refusal?.description ?? (showCounts && !working ? peer.updateHint : null);
	return (
		<td className="devices-table-sync" data-label="Sync">
			{busy ? (
				<span aria-live="polite" className="small">
					Syncing {device.displayName}…
				</span>
			) : null}
			{!isLocal && peer?.paired ? (
				<DirectionalSyncHealth health={showCounts ? peer.syncHealth : null} />
			) : null}
			{nextStep ? (
				<span className="small device-sync-refusal" data-tone="warning">
					{nextStep}
				</span>
			) : null}
			{feedback ? (
				<span aria-live="polite" className="small" data-tone={feedback.tone} role="status">
					{feedback.message}
				</span>
			) : null}
		</td>
	);
}

function useDeviceSyncAction(device: DeviceProjection, options: DevicesRendererOptions) {
	const [syncBusy, setSyncBusy] = useState(false);
	const [syncFeedback, setSyncFeedback] = useState<DeviceSyncFeedback | null>(null);
	const inFlight = useRef(false);
	async function syncDevice() {
		const peerId = device.syncPeer?.deviceId;
		if (!peerId || inFlight.current || !options.onSyncDevice) return;
		inFlight.current = true;
		setSyncBusy(true);
		setSyncFeedback(null);
		try {
			setSyncFeedback(await options.onSyncDevice(peerId));
		} catch {
			setSyncFeedback({
				message: "Could not sync this device. Check its pairing and try again.",
				tone: "warning",
			});
		} finally {
			inFlight.current = false;
			setSyncBusy(false);
		}
	}
	return { syncBusy, syncFeedback, syncDevice };
}

function DeviceRowStatusCells({
	device,
	options,
	feedback,
	busy,
}: {
	device: DeviceProjection;
	options: DevicesRendererOptions;
	feedback: DeviceSyncFeedback | null;
	busy: boolean;
}) {
	return (
		<>
			<td className="devices-table-availability" data-label="Availability">
				{device.availabilityLabel}
			</td>
			<td className="devices-table-version" data-label="Version">
				{device.reportedRuntimeVersion ?? "—"}
			</td>
			<DeviceSyncCell
				device={device}
				isLocal={directLocalDeviceId(options) === device.deviceId}
				statusUnavailable={deviceSyncStatusUnavailable(device, options)}
				feedback={feedback}
				busy={busy}
			/>
		</>
	);
}

function DeviceTableDetails({
	device,
	intent,
	inventoryItem,
	options,
	detailsOpen,
	detailsId,
	rebindTriggerRef,
}: {
	device: DeviceProjection;
	intent: RecipientPolicyIntentGraphV1;
	inventoryItem?: DeviceIdentityInventoryItemV1;
	options: DevicesRendererOptions;
	detailsOpen: boolean;
	detailsId: string;
	rebindTriggerRef: RefObject<HTMLButtonElement>;
}) {
	return (
		<tr
			className="devices-table-details"
			hidden={!detailsOpen}
			id={detailsId}
			ref={rememberDetailsFocus(device.deviceId)}
		>
			<td colSpan={6}>
				{device.availability === "unknown" ? (
					<p className="small">
						No current presence is available. This does not mean the machine is powered off.
					</p>
				) : null}
				<p>
					<strong>{device.statusLabel}</strong> — {device.statusCopy}
				</p>
				<ProjectList empty="No direct shares" projects={device.directProjects} />
				{device.unavailableProjectCount > 0 ? (
					<p className="small" role="status">
						Some Project names are unavailable.
					</p>
				) : null}
				{inventoryItem && options.inventory ? (
					<ConfiguredRebind
						controlKey={device.deviceId}
						intent={intent}
						inventory={options.inventory}
						item={inventoryItem}
						options={options}
						previousIdentityName={device.identityName}
						triggerRef={rebindTriggerRef}
					/>
				) : null}
			</td>
		</tr>
	);
}

function DeviceTableRow({
	device,
	intent,
	inventoryItem,
	options,
}: {
	device: DeviceProjection;
	intent: RecipientPolicyIntentGraphV1;
	inventoryItem?: DeviceIdentityInventoryItemV1;
	options: DevicesRendererOptions;
}) {
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [renameRequest, setRenameRequest] = useState(0);
	const { syncBusy, syncFeedback, syncDevice } = useDeviceSyncAction(device, options);
	const rebindTriggerRef = useRef<HTMLButtonElement>(null);
	const detailsId = `device-details-${device.deviceId}`;
	const nameCellProps = {
		device,
		inventoryItem,
		options,
		renameRequest,
		onRenameClose: () => setRenameRequest(0),
	};
	return (
		<>
			<tr
				className="devices-table-row"
				id={`device-identity-card-${device.deviceId}`}
				tabIndex={-1}
			>
				<td>
					<PresencePip
						aria-label={device.availabilityLabel}
						size={6}
						state={availabilityPipState(device.availability)}
					/>
				</td>
				<DeviceNameCell {...nameCellProps} />
				<DeviceRowStatusCells
					device={device}
					options={options}
					feedback={syncFeedback}
					busy={syncBusy}
				/>
				<td>
					<DeviceRowMenu
						device={device}
						canReassign={hasAlternativeIdentity(intent, device.identityId)}
						detailsId={detailsId}
						detailsOpen={detailsOpen}
						inventoryItem={inventoryItem}
						onDetails={() => setDetailsOpen((open) => !open)}
						onRename={() => setRenameRequest((count) => count + 1)}
						onSync={() => void syncDevice()}
						syncBusy={syncBusy}
						onRebind={() => {
							setDetailsOpen(true);
							queueMicrotask(() => openConfiguredRebind(device.deviceId, rebindTriggerRef.current));
						}}
						options={options}
					/>
				</td>
			</tr>
			<DeviceTableDetails
				device={device}
				intent={intent}
				inventoryItem={inventoryItem}
				options={options}
				detailsOpen={detailsOpen}
				detailsId={detailsId}
				rebindTriggerRef={rebindTriggerRef}
			/>
		</>
	);
}

function DeviceIdentityGroup({
	devices,
	intent,
	options,
}: {
	devices: DeviceProjection[];
	intent: RecipientPolicyIntentGraphV1;
	options: DevicesRendererOptions;
}) {
	const first = devices[0];
	if (!first) return null;
	const inventoryItems = new Map(
		(options.inventory?.items ?? []).flatMap((item) =>
			item.state === "configured"
				? item.evidenceDeviceIds.map((deviceId) => [deviceId, item] as const)
				: [],
		),
	);
	const directShares = new Set(
		intent.projectRecipients
			.filter(
				(edge) =>
					edge.status === "active" &&
					edge.recipientKind === "identity" &&
					edge.identityId === first.identityId,
			)
			.map((edge) => edge.canonicalProjectIdentity),
	).size;
	return (
		<section className="devices-identity-group">
			<div className="devices-identity-header">
				<strong>
					{first.identityName}{" "}
					<span>
						· {devices.length} {devices.length === 1 ? "device" : "devices"}
					</span>
				</strong>
				<span className="small">
					Direct shares: {directShares || "none"}
					{options.onNavigate ? (
						<>
							{" · "}
							<button
								className="sync-subview-link"
								onClick={() => options.onNavigate?.("sharing_teams")}
								type="button"
							>
								Team projects →
							</button>
						</>
					) : null}
				</span>
			</div>
			<table aria-label={`${first.identityName} devices`} className="devices-table">
				<thead>
					<tr className="devices-table-head">
						<th aria-label="Status" />
						<th>Device</th>
						<th>Availability</th>
						<th>Version</th>
						<th>Sync</th>
						<th aria-label="Actions" />
					</tr>
				</thead>
				<tbody>
					{devices.map((device) => (
						<DeviceTableRow
							device={device}
							intent={intent}
							inventoryItem={inventoryItems.get(device.deviceId)}
							key={device.deviceId}
							options={options}
						/>
					))}
				</tbody>
			</table>
		</section>
	);
}

function deviceSummaryCounts(devices: DeviceProjection[], unknownFallbackCount: number) {
	return {
		available: devices.filter((device) => device.availability === "available").length,
		offline: devices.filter((device) => device.availability === "offline").length,
		unknown:
			devices.filter((device) => device.availability === "unknown").length + unknownFallbackCount,
	};
}

function ConfiguredDeviceInventory({
	devices,
	intent,
	options,
}: {
	devices: DeviceProjection[];
	intent: RecipientPolicyIntentGraphV1;
	options: DevicesRendererOptions;
}) {
	const groups = new Map<string, DeviceProjection[]>();
	for (const device of devices) {
		groups.set(device.identityId, [...(groups.get(device.identityId) ?? []), device]);
	}
	return (
		<>
			{[...groups.values()].map((group) => (
				<DeviceIdentityGroup
					devices={group}
					intent={intent}
					key={group[0]?.identityId}
					options={options}
				/>
			))}
			{devices.some((device) => device.deliveredCopiesMayRemain) ? (
				<p className="small devices-delivered-copy-warning">
					Changing access stops future delivery. Delivered copies may remain on a device or in
					backups.
				</p>
			) : null}
		</>
	);
}

function DevicesSummaryBar({
	devices,
	options,
	unknownFallbackCount,
}: {
	devices: DeviceProjection[];
	options: DevicesRendererOptions;
	unknownFallbackCount: number;
}) {
	const counts = deviceSummaryCounts(devices, unknownFallbackCount);
	const hasDevices = devices.length + unknownFallbackCount > 0;
	if (!hasDevices && !options.onNavigate) return null;
	return (
		<div className="devices-summary-bar">
			{hasDevices ? (
				<div className="devices-summary-counts">
					{(["available", "offline", "unknown"] as const).map((availability) => (
						<span key={availability}>
							<PresencePip
								aria-label={`${counts[availability]} ${availability}`}
								size={6}
								state={availabilityPipState(availability)}
							/>
							{counts[availability]} {availability}
						</span>
					))}
				</div>
			) : null}
			{options.onNavigate ? (
				<button
					className="settings-button"
					onClick={() => options.onNavigate?.("health")}
					type="button"
				>
					Check device health
				</button>
			) : null}
		</div>
	);
}

/** Codes for a device that simply has no coordinator or no admin secret, so nothing failed. */
const EXPECTED_UNAVAILABLE_CODES = new Set([
	"coordinator_not_configured",
	"coordinator_admin_secret_missing",
]);

function coordinatorNeedsAttention(inventory: DeviceIdentityInventoryV1 | undefined): boolean {
	const evidence = inventory?.coordinatorEvidence;
	if (evidence?.availability !== "unavailable") return false;
	return !EXPECTED_UNAVAILABLE_CODES.has(evidence.safeErrorCode ?? "");
}

function CoordinatorStatus({ options }: { options: DevicesRendererOptions }) {
	if (options.inventory?.coordinatorEvidence.availability !== "unavailable") return null;
	if (
		options.inventory.coordinatorEvidence.safeErrorCode === "coordinator_configuration_required"
	) {
		return (
			<div className="devices-coordinator-status" role="status">
				<Chip tone="badge-offline" variant="badge">
					Complete coordinator setup
				</Chip>
				<span className="small">
					Set the coordinator URL and group in Settings, then refresh Devices.
				</span>
			</div>
		);
	}
	const evidenceTooLarge =
		options.inventory.coordinatorEvidence.safeErrorCode === "coordinator_evidence_too_large";
	if (evidenceTooLarge) {
		return (
			<div className="devices-coordinator-status">
				<PresencePip
					aria-label="Coordinator data exceeds safety limits"
					size={6}
					state="degraded"
				/>
				<Chip tone="badge-offline" variant="badge">
					Coordinator data too large
				</Chip>
				<span className="devices-coordinator-status-spacer" />
				{options.onNavigate ? (
					<button
						className="settings-button"
						onClick={() => options.onNavigate?.("health")}
						type="button"
					>
						Check device health
					</button>
				) : null}
			</div>
		);
	}
	return (
		<div className="devices-coordinator-status">
			<PresencePip aria-label="Coordinator unreachable" size={6} state="degraded" />
			<Chip tone="badge-offline" variant="badge">
				Coordinator unreachable
			</Chip>
			<span className="devices-coordinator-status-spacer" />
			{options.onRetry ? (
				<button className="settings-button" onClick={() => options.onRetry?.()} type="button">
					Retry
				</button>
			) : null}
		</div>
	);
}

function ThisDeviceRow({
	intent,
	options,
}: {
	intent: RecipientPolicyIntentGraphV1;
	options: DevicesRendererOptions;
}) {
	const localDeviceId = directLocalDeviceId(options);
	if (!localDeviceId) return null;
	const localDevice = options.inventory?.items.find((item) => item.deviceId === localDeviceId);
	const localBinding = intent.identityDevices.find((item) => item.deviceId === localDeviceId);
	const identityName = intent.identities.find(
		(identity) =>
			identity.identityId === (localBinding?.identityId ?? localDevice?.identityId) &&
			identity.status === "active",
	)?.displayName;
	const ownershipLabel = identityName ? `Owned by ${identityName}` : "Identity not set";
	return (
		<div className="devices-local-row">
			<PresencePip aria-label="This device online" state="online" />
			<div className="devices-local-copy">
				<strong>{localDevice?.displayName ?? localBinding?.displayName ?? "This device"}</strong>
				<span className="small">{ownershipLabel}</span>
				<span className="small">
					Sync results describe exchanges with {localDeviceName(options)}.
				</span>
			</div>
			<Chip tone="actor-badge local" variant="badge">
				This device
			</Chip>
		</div>
	);
}

type PairingEntryHandler = (
	trigger: HTMLElement,
	options?: { showExplanation?: boolean; deviceName?: string },
) => void;

function DevicesEmptyState({ onOpenPairing }: { onOpenPairing: PairingEntryHandler }) {
	return (
		<div className="devices-empty-state">
			<strong>No other devices</strong>
			<div className="devices-empty-actions">
				<button
					className="settings-button"
					onClick={(event) => onOpenPairing(event.currentTarget, { showExplanation: true })}
					type="button"
				>
					How pairing works
				</button>
			</div>
		</div>
	);
}

function PairingPanel({
	onClose,
	options,
	showExplanation,
	deviceName,
}: {
	onClose: () => void;
	options: DevicesRendererOptions;
	showExplanation: boolean;
	deviceName?: string;
}) {
	const headingRef = useRef<HTMLHeadingElement>(null);
	useEffect(() => headingRef.current?.focus(), []);
	return (
		<aside
			aria-labelledby="devices-pairing-heading"
			className="devices-pairing-panel"
			id="devices-pairing-panel"
		>
			<div className="devices-pairing-header">
				<h3 id="devices-pairing-heading" ref={headingRef} tabIndex={-1}>
					{deviceName ? `Pair ${deviceName}` : "Pair a device"}
				</h3>
				<button className="settings-button" onClick={onClose} type="button">
					Close
				</button>
			</div>
			{showExplanation ? (
				<p>Generate a pairing payload on the device you want to connect, then accept it here.</p>
			) : null}
			<p className="small">
				On {deviceName ?? "the other device"}, run <code>codemem sync enable</code>, then{" "}
				<code>codemem serve restart</code> before generating the payload below. Both devices need
				sync enabled to exchange memories.
			</p>
			<div className="devices-pairing-command">
				<code>codemem sync pair --payload-only</code>
				<button
					className="settings-button"
					onClick={(event) =>
						copyToClipboard(
							"codemem sync pair --payload-only",
							event.currentTarget as HTMLButtonElement,
						)
					}
					type="button"
				>
					Copy pairing command
				</button>
			</div>
			<div className="devices-pairing-acceptance">
				<h4>Accept a pairing payload</h4>
				<p className="small">
					Paste a payload from a device you trust. Accepting it trusts that device.
				</p>
				<DevicePairingForm api={options.pairingApi} onPaired={options.onCommitted} />
			</div>
			<div className="devices-pairing-reciprocal">
				<h4>Complete pairing on the other device</h4>
				<p className="small">
					On this device, enable sync and restart the server, then run the same pairing command. On
					the other device, open Devices → Pair a device and accept this device’s payload. Each
					device must accept the other’s payload before they can exchange memories.
				</p>
			</div>
		</aside>
	);
}

function ConfiguredFallbackInventory({
	intent,
	inventory,
	items,
	options,
}: {
	intent: RecipientPolicyIntentGraphV1;
	inventory: DeviceIdentityInventoryV1;
	items: DeviceIdentityInventoryItemV1[];
	options: DevicesRendererOptions;
}) {
	return (
		<ul className="recipient-policy-sharing-grid recipient-policy-sharing-responsive-grid">
			{items.map((item, index) => {
				const titleId = `configured-inventory-title-${index}`;
				const previousIdentityName =
					intent.identities.find((identity) => identity.identityId === item.identityId)
						?.displayName ?? "Unavailable Identity";
				return (
					<li key={item.deviceId}>
						<article
							aria-labelledby={titleId}
							className="peer-card peer-card--padded recipient-policy-sharing-card"
							id={`device-identity-card-${item.deviceId}`}
							tabIndex={-1}
						>
							<div className="peer-title recipient-policy-sharing-card-title">
								<h3 id={titleId}>{item.displayName}</h3>
								<span className="badge actor-badge">Configured · Availability unknown</span>
							</div>
							<p>
								<strong>Owning Identity:</strong> {previousIdentityName}
							</p>
							{item.validatedFingerprint ? (
								<DeviceRejoinNotice item={item} localDeviceId={directLocalDeviceId(options)} />
							) : null}
							<ConfiguredRebind
								controlKey={item.deviceId}
								intent={intent}
								inventory={inventory}
								item={item}
								options={options}
								previousIdentityName={previousIdentityName}
							/>
							<SetupCardRemoval item={item} options={options} />
						</article>
					</li>
				);
			})}
		</ul>
	);
}

function CoordinatorEnrollmentAttention({ options }: { options: DevicesRendererOptions }) {
	const count = options.coordinatorEnrollmentIssueCount ?? 0;
	if (count === 0) return null;
	return (
		<aside
			aria-labelledby="devices-coordinator-reconciliation-heading"
			className="peer-card peer-card--padded recipient-policy-sharing-attention"
		>
			<h3 id="devices-coordinator-reconciliation-heading">Coordinator setup issues</h3>
			<p>
				{count.toLocaleString()} setup issue{count === 1 ? " needs" : "s need"} review.
			</p>
			<DeviceEnrollmentIssues inventory={options.inventory} onNavigate={options.onNavigate} />
		</aside>
	);
}

function DevicesView({
	intent,
	onOpenPairing,
	options,
	projection,
}: {
	intent: RecipientPolicyIntentGraphV1;
	onOpenPairing: PairingEntryHandler;
	options: DevicesRendererOptions;
	projection: DevicesProjection;
}) {
	if (options.loading) {
		return <LoadingCardList label="Loading Devices" />;
	}
	if (options.loadError) {
		return (
			<p aria-live="assertive" role="alert">
				Devices are unavailable. Refresh and try again.
			</p>
		);
	}
	const refreshError = options.refreshError ? (
		<p aria-live="assertive" role="alert">
			Refresh failed; showing previous device information. Identity setup is disabled until a
			refresh succeeds.
		</p>
	) : null;
	const visibleProjectedDevices = projection.devices.filter(
		(device) =>
			!options.inventory?.items.some(
				(item) => item.state !== "configured" && item.evidenceDeviceIds.includes(device.deviceId),
			),
	);
	const localDeviceId = directLocalDeviceId(options);
	const otherProjectedDevices = visibleProjectedDevices.filter(
		(device) => device.deviceId !== localDeviceId,
	);
	const projectedDeviceIds = new Set(otherProjectedDevices.map((device) => device.deviceId));
	const inventoryUnavailable = options.inventoryUnavailable ? (
		<p aria-live="polite" className="small" role="status">
			Device ownership information is temporarily unavailable. Existing device details remain
			visible, but Identity setup is disabled until a refresh succeeds.
		</p>
	) : null;
	const setupItems = deviceIdentityAttentionItems(options.inventory);
	const configuredFallbackItems =
		options.inventory?.items.filter(
			(item) =>
				item.state === "configured" &&
				!item.isLocal &&
				!item.evidenceDeviceIds.some((deviceId) => projectedDeviceIds.has(deviceId)),
		) ?? [];
	const configuredFallbackWorkflow = options.inventory ? (
		<ConfiguredFallbackInventory
			intent={intent}
			inventory={options.inventory}
			items={configuredFallbackItems}
			options={options}
		/>
	) : null;
	const coordinatorAttention = <CoordinatorEnrollmentAttention options={options} />;
	const inventoryWorkflow = options.inventory ? (
		<>
			{options.inventory.truncated ? (
				<p aria-live="assertive" role="alert">
					The device inventory is incomplete. Identity setup is unavailable until a complete refresh
					succeeds.
				</p>
			) : null}
			<SetupWorkflow
				intent={intent}
				inventory={options.inventory}
				items={setupItems}
				onOpenPairing={onOpenPairing}
				options={options}
			/>
		</>
	) : null;
	const hasOtherInventoryItems = (options.inventory?.items ?? []).some(
		(item) => !item.isLocal && item.state !== "service" && item.state !== "retired",
	);
	const coordinatorServices = <CoordinatorServices items={serviceDeviceItems(options.inventory)} />;
	const connectivityStatus = coordinatorNeedsAttention(options.inventory) ? (
		<CoordinatorStatus options={options} />
	) : (
		<DevicesSummaryBar
			devices={otherProjectedDevices}
			options={options}
			unknownFallbackCount={
				configuredFallbackItems.length + setupItems.filter((item) => !item.isLocal).length
			}
		/>
	);
	if (otherProjectedDevices.length === 0) {
		return (
			<>
				{refreshError}
				{inventoryUnavailable}
				{connectivityStatus}
				<ThisDeviceRow intent={intent} options={options} />
				{coordinatorAttention}
				{inventoryWorkflow}
				{configuredFallbackWorkflow}
				{hasOtherInventoryItems ? null : <DevicesEmptyState onOpenPairing={onOpenPairing} />}
				<RevokedDeviceNote count={projection.revokedDeviceCount} />
				{coordinatorServices}
			</>
		);
	}
	return (
		<>
			{refreshError}
			{inventoryUnavailable}
			{connectivityStatus}
			{coordinatorAttention}
			{inventoryWorkflow}
			{configuredFallbackWorkflow}
			<ThisDeviceRow intent={intent} options={options} />
			<ConfiguredDeviceInventory
				devices={otherProjectedDevices}
				intent={intent}
				options={options}
			/>
			<RevokedDeviceNote count={projection.revokedDeviceCount} />
			{coordinatorServices}
		</>
	);
}

function RevokedDeviceNote({ count }: { count: number }) {
	if (count === 0) return null;
	return (
		<p className="small" role="status">
			{count.toLocaleString()} revoked {count === 1 ? "device is" : "devices are"} not included in
			the active list.
		</p>
	);
}

/** Devices the coordinator runs. They need no action, so they sit in a collapsed list. */
function CoordinatorServices({ items }: { items: DeviceIdentityInventoryItemV1[] }) {
	if (items.length === 0) return null;
	return (
		<details className="device-sync-details devices-coordinator-services">
			<summary>Coordinator services</summary>
			<ul className="devices-coordinator-services-list">
				{items.map((item) => (
					<li key={item.deviceId}>
						{item.displayName}
						<span className="devices-coordinator-services-note"> · Run by the coordinator</span>
					</li>
				))}
			</ul>
		</details>
	);
}

function DevicesSyncSummary({ options }: { options: DevicesRendererOptions }) {
	const unavailable =
		options.refreshError || options.syncStatusUnavailable || options.loading || options.loadError;
	const waiting = state.lastSyncStatus?.waiting_spaces_notes ?? [];
	return (
		<>
			<SyncHealthSummary
				health={state.lastSyncStatus?.sync_health}
				unavailable={unavailable}
				incomplete={state.lastSyncStatus?.unapplied_incomplete}
			/>
			{unavailable
				? null
				: waiting.map((note) => (
						<p key={note} className="small">
							{note}
						</p>
					))}
			{!unavailable && state.lastSyncStatus?.unapplied_note ? (
				<p className="small">{state.lastSyncStatus.unapplied_note}</p>
			) : null}
			{options.rejoinHistoryRevision !== undefined ? (
				<DeviceRejoinHistory
					key={options.rejoinHistoryProfile}
					profile={options.rejoinHistoryProfile}
					localDeviceId={directLocalDeviceId(options)}
					inventory={options.inventory}
					refreshRevision={options.rejoinHistoryRevision}
				/>
			) : null}
		</>
	);
}

function useDevicePairing(options: DevicesRendererOptions) {
	const [pairingOpen, setPairingOpen] = useState(false);
	const [showPairingExplanation, setShowPairingExplanation] = useState(false);
	const [pairingDeviceName, setPairingDeviceName] = useState<string>();
	const pairingTrigger = useRef<HTMLElement | null>(null);
	const openPairing: PairingEntryHandler = (trigger, pairingOptions = {}) => {
		pairingTrigger.current = trigger;
		setShowPairingExplanation(pairingOptions.showExplanation ?? false);
		setPairingDeviceName(pairingOptions.deviceName);
		setPairingOpen(true);
	};
	const closePairing = () => {
		setPairingOpen(false);
		queueMicrotask(() => pairingTrigger.current?.focus());
	};
	// Sharing hands a pairing code to Devices. Open the form that will take it.
	useEffect(() => {
		if (hasPendingPairingCode()) setPairingOpen(true);
		return onPendingPairingCode(() => setPairingOpen(true));
	}, []);
	const panel = pairingOpen ? (
		<PairingPanel
			onClose={closePairing}
			options={options}
			showExplanation={showPairingExplanation}
			deviceName={pairingDeviceName}
		/>
	) : null;
	return { open: pairingOpen, onOpen: openPairing, panel };
}

function DevicesHeader({
	count,
	options,
	pairing,
}: {
	/** Null while the list is loading or failed, when a count would mislead. */
	count: number | null;
	options: DevicesRendererOptions;
	pairing: ReturnType<typeof useDevicePairing>;
}) {
	return (
		<div className="recipient-policy-sharing-header">
			<h2 id="devices-heading" tabIndex={-1}>
				Devices {count !== null ? <span className="devices-heading-count">· {count}</span> : null}
			</h2>
			<div className="devices-header-actions">
				{options.onSyncAll ? (
					<SyncAllDevicesButton
						disabled={options.loading === true || options.loadError === true}
						onSyncAll={options.onSyncAll}
					/>
				) : null}
				<button
					aria-controls="devices-pairing-panel"
					aria-expanded={pairing.open}
					className="settings-save"
					onClick={(event) => pairing.onOpen(event.currentTarget)}
					type="button"
				>
					Pair a device
				</button>
			</div>
		</div>
	);
}

function visibleDevicesCount(options: DevicesRendererOptions, projection: DevicesProjection) {
	const visibleProjectedDevices = projection.devices.filter(
		(device) =>
			!options.inventory?.items.some(
				(item) => item.state !== "configured" && item.evidenceDeviceIds.includes(device.deviceId),
			),
	);
	const projectedDeviceIds = new Set(visibleProjectedDevices.map((device) => device.deviceId));
	const configuredFallbackCount =
		options.inventory?.items.filter(
			(item) =>
				item.state === "configured" &&
				!item.evidenceDeviceIds.some((deviceId) => projectedDeviceIds.has(deviceId)),
		).length ?? 0;
	return (
		visibleProjectedDevices.length +
		deviceIdentityAttentionItems(options.inventory).length +
		configuredFallbackCount
	);
}

/** Devices that wait for something from the person, apart from requests to join a group. */
function DevicesForReview({ options }: { options: DevicesRendererOptions }) {
	return (
		<>
			{options.deviceQuestionsRevision !== undefined ? (
				<DeviceQuestions
					api={options.deviceQuestionsApi}
					revision={options.deviceQuestionsRevision}
				/>
			) : null}
			{options.deviceQuestionsRevision !== undefined ? (
				<RefusedAccess revision={options.deviceQuestionsRevision} />
			) : null}
			<DevicesToReview
				api={options.discoveredApi ?? discoveredDevicesApi(() => void options.onCommitted?.())}
				onDone={() => options.onCommitted?.()}
				rows={options.discoveredRows ?? []}
			/>
			<DeviceHistoryAttach
				api={options.historyApi}
				devices={options.legacyDevices ?? []}
				onAttached={() => options.onCommitted?.()}
			/>
		</>
	);
}

interface DevicesRootProps {
	intent: RecipientPolicyIntentGraphV1;
	options: DevicesRendererOptions;
	projection: DevicesProjection;
}

/** Rows and the list below them show copies from one read. */
function DevicesWithCopies(props: DevicesRootProps) {
	const { deviceCopiesApi, deviceQuestionsRevision, onCommitted } = props.options;
	const copies = useDeviceCopies({
		api: deviceCopiesApi,
		onChanged: onCommitted,
		revision: deviceQuestionsRevision,
	});
	return (
		<DeviceCopiesProvider value={copies}>
			<DevicesRoot {...props} />
		</DeviceCopiesProvider>
	);
}

function DevicesRoot({ intent, options, projection }: DevicesRootProps) {
	const visibleDeviceCount = visibleDevicesCount(options, projection);
	const showDeviceCount = !options.loading && !options.loadError;
	const pairing = useDevicePairing(options);
	return (
		<section
			aria-labelledby="devices-heading"
			className="recipient-policy-sharing recipient-policy-sharing-responsive-surface"
		>
			<DevicesHeader
				count={showDeviceCount ? visibleDeviceCount : null}
				options={options}
				pairing={pairing}
			/>
			{pairing.panel}
			<DevicesSyncSummary options={options} />
			{options.joinRequestsRevision !== undefined && !options.loading && !options.loadError ? (
				<DeviceJoinRequests
					api={options.joinRequestsApi}
					onReviewed={options.onCommitted}
					openRevision={options.joinRequestsRevision}
				/>
			) : null}
			{!options.loading && !options.loadError ? <DevicesForReview options={options} /> : null}
			<DevicesView
				intent={intent}
				onOpenPairing={pairing.onOpen}
				options={options}
				projection={projection}
			/>
			{!options.loading && !options.loadError ? <CopiesNotUsed /> : null}
			<p aria-live="polite" id={DEVICE_COMMIT_STATUS_ID} role="status" tabIndex={-1} />
		</section>
	);
}

function restoreDeviceActionFocus(
	mount: HTMLElement,
	focusedAction: DeviceActionFocusIdentity,
	focusedElement: Element | null,
): void {
	if (focusedElement?.isConnected && document.activeElement === focusedElement) return;
	const focusTargets = [
		...mount.querySelectorAll<HTMLElement>(".feed-menu-trigger, .feed-menu-item"),
		...document.querySelectorAll<HTMLElement>(
			'[role="menu"][aria-labelledby^="device-actions-"] .feed-menu-item',
		),
	];
	const matchingAction = focusTargets.find((element) => {
		const identity = deviceActionFocusIdentities.get(element);
		return (
			identity?.control === focusedAction.control &&
			identity.deviceId === focusedAction.deviceId &&
			identity.target === focusedAction.target
		);
	});
	const fallbackMenu = focusTargets.find((element) => {
		const identity = deviceActionFocusIdentities.get(element);
		return identity?.control === "menu" && identity.deviceId === focusedAction.deviceId;
	});
	(matchingAction ?? fallbackMenu ?? document.getElementById("tabBtn-devices"))?.focus();
}

function deviceFocusIdentity(element: Element): DeviceActionFocusIdentity | undefined {
	const direct = deviceActionFocusIdentities.get(element as HTMLElement);
	if (direct) return direct;
	const details = element.closest<HTMLElement>(".devices-table-details");
	if (details) return deviceActionFocusIdentities.get(details);
	const menu = element.closest<HTMLElement>('[role="menu"]');
	const triggerId = menu?.getAttribute("aria-labelledby");
	const trigger = triggerId ? document.getElementById(triggerId) : null;
	return trigger ? deviceActionFocusIdentities.get(trigger) : undefined;
}

function hasDevicesFocus(mount: HTMLElement, element: Element | null): element is HTMLElement {
	return (
		element instanceof HTMLElement &&
		(mount.contains(element) || deviceFocusIdentity(element) !== undefined)
	);
}

export function mountDevices(
	mount: HTMLElement,
	intent: RecipientPolicyIntentGraphV1,
	reconciliation: RecipientPolicyReconciliationStatusV1,
	projects: DevicesProjectInput[],
	availability: DeviceAvailabilityInput[],
	options: DevicesRendererOptions = {},
): void {
	const focusedElement = document.activeElement;
	const hadDevicesFocus = hasDevicesFocus(mount, focusedElement);
	const focusedAction = hadDevicesFocus ? deviceFocusIdentity(focusedElement) : undefined;
	const projection = projectDevices(
		intent,
		reconciliation,
		projects,
		availability,
		options.peerRuntimeMetadata,
		currentDeviceInventory(options),
		directLocalDeviceId(options),
		options.peerSyncMetadata,
	);
	render(<DevicesWithCopies intent={intent} options={options} projection={projection} />, mount);
	setDeviceCommitStatus("");
	if (!options.loading && state.pendingDeviceIdentityFocus !== undefined) {
		const deviceId = state.pendingDeviceIdentityFocus;
		const inventoryItem = options.inventory?.items.find(
			(item) => item.deviceId === deviceId || item.evidenceDeviceIds.includes(deviceId ?? ""),
		);
		const focusedCard = [
			...(deviceId ? [deviceId] : []),
			...(inventoryItem ? [inventoryItem.deviceId, ...inventoryItem.evidenceDeviceIds] : []),
		]
			.map((candidateDeviceId) =>
				document.getElementById(`device-identity-card-${candidateDeviceId}`),
			)
			.find((element): element is HTMLElement => element instanceof HTMLElement);
		const target = focusedCard ?? document.getElementById("device-identity-review-heading");
		if (hadDevicesFocus) {
			state.pendingDeviceIdentityFocus = undefined;
		} else if (target) {
			state.pendingDeviceIdentityFocus = undefined;
			target.focus();
			return;
		} else if (!options.inventoryUnavailable && !options.refreshError) {
			state.pendingDeviceIdentityFocus = undefined;
			(
				document.getElementById("devices-heading") ?? document.getElementById("tabBtn-devices")
			)?.focus();
			return;
		}
	}
	if (!focusedAction) return;
	restoreDeviceActionFocus(mount, focusedAction, focusedElement);
}
