import { useRef, useState } from "preact/hooks";
import { Chip } from "../components/primitives/chip";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import * as api from "../lib/api";
import type { WorkProgress } from "../lib/api/admin-work";
import { SpaceAccessError } from "../lib/api/space-access";
import { AdminWorkProgress, useAdminWork } from "./admin-work-progress";
import {
	ManagedTeamBody,
	type ManagedTeamCalls,
	managedTeamCalls,
	useManagedTeam,
} from "./managed-team-devices";

/*
 * Which of a Team member's devices receive the Team's Projects. A Team set up
 * from an older group admits only devices someone included, and a device moved
 * to another person record loses its decision, so this is where it is decided
 * again. One device changes at a time, after the reviewer confirms it.
 */

type Device = api.TeamReviewDevice;
type Pending = { device: Device; decision: "included" | "excluded" };

const ERROR_COPY: Record<api.TeamDeviceReviewApiError["errorCode"], string> = {
	invalid_input: "That change could not be read. Refresh Sharing and try again.",
	coordinator_admin_required: "Use an admin device to change which devices receive a Team.",
	team_not_found: "This Team is no longer available. Refresh Sharing and try again.",
	team_not_reviewable:
		"This Team doesn't use reviewed devices, or it is waiting for recovery. Every device of its members follows the Team's setup.",
	device_not_found:
		"This device no longer belongs to a Team member. Refresh the list and try again.",
	device_assignment_changed:
		"This device was moved to another person since you opened the list. Refresh the list and review it again.",
	device_left_out_by_recovery:
		"A Team recovery excluded this device, so it can't receive this Team again.",
	device_excluded_by_setup:
		"This Team's setup excluded this device, so it can't be included here. Team recovery checks devices against that setup.",
	team_device_review_failed: "Devices could not be loaded or saved. Try again.",
};

function errorCopy(cause: unknown): string {
	if (cause instanceof api.TeamDeviceReviewApiError) return ERROR_COPY[cause.errorCode];
	return ERROR_COPY.team_device_review_failed;
}

function deviceLabel(device: Device): string {
	return device.displayName?.trim() || device.deviceId;
}

function deviceStatus(device: Device): string {
	if (device.leftOutByRecovery) return "Excluded by a Team recovery";
	if (device.eligible) return "Receives this Team";
	if (device.decision === "excluded") return "Excluded";
	return "Not included";
}

/** Devices that receive the Team first, each group in the order the server sent. */
function receivingFirst(devices: Device[]): Device[] {
	return [...devices.filter((device) => device.eligible), ...devices.filter((d) => !d.eligible)];
}

function resultCopy(device: Device, teamName: string): string {
	return device.eligible
		? `${deviceLabel(device)} now receives ${teamName}.`
		: `${deviceLabel(device)} no longer receives ${teamName}.`;
}

function confirmCopy({ device, decision }: Pending, teamName: string): string {
	const name = deviceLabel(device);
	return decision === "included"
		? `${name} will receive ${teamName}'s Projects.`
		: `${name} will stop receiving ${teamName}'s Projects. Copies it already holds stay on it.`;
}

interface TeamDevicesProps {
	disabled: boolean;
	displayName: string;
	onChanged?: () => Promise<unknown> | unknown;
	onInvite?: () => void;
	teamId: string;
	loadDevices?: typeof api.loadTeamReviewDevices;
	saveDecision?: typeof api.saveTeamDeviceDecision;
	managedCalls?: ManagedTeamCalls;
}

/** The dialog's state: the loaded devices, the change awaiting confirmation, and progress. */
function useTeamDeviceReview({
	displayName: teamName,
	onChanged,
	teamId,
	loadDevices = api.loadTeamReviewDevices,
	saveDecision = api.saveTeamDeviceDecision,
}: TeamDevicesProps) {
	const [devices, setDevices] = useState<Device[] | null>(null);
	const [pending, setPending] = useState<Pending | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");

	// Each load or save takes a number. Closing or reopening the dialog starts a new one,
	// so a slow request from an earlier session can't overwrite the list or clear busy.
	const operation = useRef(0);
	const run = async (work: (isCurrent: () => boolean) => Promise<void>) => {
		const id = ++operation.current;
		const isCurrent = () => operation.current === id;
		setBusy(true);
		setError("");
		try {
			await work(isCurrent);
		} catch (cause) {
			if (isCurrent()) setError(errorCopy(cause));
		} finally {
			if (isCurrent()) setBusy(false);
		}
	};
	const load = () =>
		run(async (isCurrent) => {
			setDevices(null);
			const loaded = await loadDevices(teamId);
			if (isCurrent()) setDevices(loaded);
		});
	const confirm = () =>
		run(async (isCurrent) => {
			if (!pending) return;
			const { device, decision } = pending;
			const { deviceId, assignmentVersion } = device;
			const saved = await saveDecision({ teamId, deviceId, decision, assignmentVersion });
			if (!isCurrent()) return;
			setDevices((current) =>
				(current ?? []).map((item) => (item.deviceId === saved.deviceId ? saved : item)),
			);
			setStatus(resultCopy(saved, teamName));
			setPending(null);
			await onChanged?.();
		});
	const reset = () => {
		operation.current += 1;
		setBusy(false);
		setPending(null);
		setError("");
		setStatus("");
	};
	return { devices, pending, setPending, busy, error, status, load, confirm, reset };
}

type TeamDeviceReview = ReturnType<typeof useTeamDeviceReview>;

/** The confirmation for the device being changed, shown under its row. */
function InlineConfirm({ displayName, review }: { displayName: string; review: TeamDeviceReview }) {
	const { pending, busy } = review;
	if (!pending) return null;
	const including = pending.decision === "included";
	let label = including ? "Include device" : "Exclude device";
	if (busy) label = "Saving…";
	return (
		<div className="recipient-policy-team-device-confirm">
			<p>{confirmCopy(pending, displayName)}</p>
			<button
				className="settings-button"
				disabled={busy}
				onClick={() => review.setPending(null)}
				type="button"
			>
				Cancel
			</button>
			<button
				aria-busy={busy ? "true" : "false"}
				className={`settings-button sync-dialog-confirm${including ? "" : " danger"}`}
				disabled={busy}
				onClick={() => void review.confirm()}
				type="button"
			>
				{label}
			</button>
		</div>
	);
}

function DeviceRow({
	device,
	displayName,
	review,
}: {
	device: Device;
	displayName: string;
	review: TeamDeviceReview;
}) {
	const decision = device.eligible ? "excluded" : "included";
	const action = device.eligible ? "Exclude" : "Include";
	const owner = device.identityDisplayName?.trim() || device.identityId;
	const choosing = review.pending?.device.deviceId === device.deviceId;
	return (
		<li className="recipient-policy-team-device" data-choosing={choosing ? "true" : undefined}>
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>{deviceLabel(device)}</strong>
					<span className="small">{owner}</span>
				</div>
				<Chip tone={device.eligible ? "badge-online" : "badge-offline"} variant="badge">
					{deviceStatus(device)}
				</Chip>
				{device.leftOutByRecovery || choosing ? null : (
					<button
						aria-label={`${action} ${deviceLabel(device)}`}
						className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
						disabled={review.busy || Boolean(review.pending)}
						onClick={() => review.setPending({ device, decision })}
						type="button"
					>
						{action}
					</button>
				)}
			</div>
			{choosing ? <InlineConfirm displayName={displayName} review={review} /> : null}
		</li>
	);
}

/** Errors and the result of the last change, above the list so they stay in view. */
function DialogMessage({ review }: { review: TeamDeviceReview }) {
	if (review.error) {
		return (
			<p aria-live="assertive" className="recipient-policy-team-devices-message" role="alert">
				{review.error}
			</p>
		);
	}
	if (!review.status) return null;
	return (
		<p aria-live="polite" className="recipient-policy-team-devices-message" role="status">
			{review.status}
		</p>
	);
}

function TeamDevicesBody({
	displayName,
	review,
}: {
	displayName: string;
	review: TeamDeviceReview;
}) {
	const { devices, busy, pending } = review;
	return (
		<div className="modal-body">
			<p className="small" id="recipient-policy-team-devices-description">
				Choose which of the members' devices receive this Team's Projects.
			</p>
			<DialogMessage review={review} />
			{!devices && busy && !pending ? (
				<p aria-live="polite" role="status">
					Loading devices…
				</p>
			) : null}
			{devices?.length === 0 ? <p>No member devices are registered.</p> : null}
			{devices && devices.length > 0 ? (
				<ul className="recipient-policy-team-devices">
					{receivingFirst(devices).map((device) => (
						<DeviceRow
							device={device}
							displayName={displayName}
							key={device.deviceId}
							review={review}
						/>
					))}
				</ul>
			) : null}
		</div>
	);
}

const loadErrorCopy = (cause: unknown) =>
	cause instanceof SpaceAccessError ? cause.message : ERROR_COPY.team_device_review_failed;

/** Shown in place of a screen, while it loads and when it can't be loaded. */
function WaitingBody({
	error,
	onRetry,
	progress,
}: {
	error: string;
	onRetry: () => void;
	progress: WorkProgress | null;
}) {
	return (
		<div className="modal-body">
			<p id="recipient-policy-team-devices-description" role={error ? "alert" : "status"}>
				{error || "Loading devices…"}
			</p>
			<AdminWorkProgress progress={progress} />
			{error ? (
				<button className="settings-button" onClick={onRetry} type="button">
					Try again
				</button>
			) : null}
		</div>
	);
}

/**
 * Which of the two screens the open dialog shows: the coordinator's for a Team that it manages,
 * and this device's review otherwise. A slow answer for a closed dialog is dropped.
 */
function useManagedScreen(props: TeamDevicesProps, review: TeamDeviceReview) {
	const { teamId, onChanged, managedCalls = managedTeamCalls } = props;
	const managed = useManagedTeam(teamId, managedCalls, onChanged);
	const opened = useRef(0);
	const opening = useAdminWork();
	/** Set until it is known which screen to show, and when that can't be found out. */
	const [waiting, setWaiting] = useState<{ error: string } | null>(null);
	const reset = () => {
		opened.current += 1;
		opening.stop();
		setWaiting(null);
		review.reset();
		managed.reset();
	};
	const load = async () => {
		const id = ++opened.current;
		const isCurrent = () => opened.current === id;
		let isSettled = false;
		setWaiting({ error: "" });
		managed.setCopyError("");
		const showCopy = async () => {
			const copy = await managedCalls.loadCopy(teamId).catch(() => null);
			if (!copy || isSettled || !isCurrent()) return false;
			setWaiting(null);
			managed.setTeam(copy);
			return true;
		};
		const copyShown = showCopy();
		try {
			const team = await opening.run((follow) => managedCalls.load(teamId, follow));
			isSettled = true;
			if (!isCurrent()) return;
			setWaiting(null);
			managed.setTeam(team);
			if (!team) void review.load();
		} catch (cause) {
			const hasCopy = await copyShown;
			if (!isCurrent()) return;
			if (hasCopy) managed.setCopyError(loadErrorCopy(cause));
			else setWaiting({ error: loadErrorCopy(cause) });
		}
	};
	return { managed, waiting, progress: opening.progress, load, reset };
}

function DialogScreen({
	displayName,
	onInvite,
	review,
	screen,
}: {
	displayName: string;
	onInvite?: () => void;
	review: TeamDeviceReview;
	screen: ReturnType<typeof useManagedScreen>;
}) {
	const { managed, waiting } = screen;
	const retry = () => void screen.load();
	if (waiting)
		return <WaitingBody error={waiting.error} onRetry={retry} progress={screen.progress} />;
	if (managed.team)
		return (
			<ManagedTeamBody onInvite={onInvite} onRetry={retry} state={managed} team={managed.team} />
		);
	return <TeamDevicesBody displayName={displayName} review={review} />;
}

function useTeamDevicesDialog(props: TeamDevicesProps) {
	const { disabled, onInvite } = props;
	const [open, setOpen] = useState(false);
	const review = useTeamDeviceReview(props);
	const screen = useManagedScreen(props, review);
	const { managed } = screen;
	const trigger = useRef<HTMLButtonElement>(null);
	// Only a save or an approval in progress holds the dialog open; a slow list load can be closed.
	const isSavingManaged = managed.saving && !managed.isWaiting;
	const isSavingHere = review.busy && Boolean(review.pending);
	const saving = isSavingHere || isSavingManaged || managed.approving;
	const close = () => {
		if (saving) return;
		// Stopped while it waited, so a part of it may be saved.
		const mayHaveChanged = managed.saving;
		setOpen(false);
		screen.reset();
		if (mayHaveChanged) void props.onChanged?.();
	};
	const openDialog = () => {
		if (disabled) return;
		setOpen(true);
		screen.reset();
		void screen.load();
	};
	const invite =
		onInvite &&
		(() => {
			close();
			onInvite();
		});
	return { open, review, screen, trigger, saving, close, openDialog, invite };
}

export function RecipientPolicyTeamDevices(props: TeamDevicesProps) {
	const { disabled, displayName } = props;
	const { open, review, screen, trigger, saving, close, openDialog, invite } =
		useTeamDevicesDialog(props);
	return (
		<>
			<button
				aria-disabled={disabled ? "true" : undefined}
				aria-label={`People and devices in ${displayName}`}
				className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
				onClick={openDialog}
				ref={trigger}
				type="button"
			>
				People and devices
			</button>
			<RadixDialog
				ariaDescribedby="recipient-policy-team-devices-description"
				ariaLabelledby="recipient-policy-team-devices-title"
				contentClassName="modal recipient-policy-team-devices-dialog"
				contentId="recipientPolicyTeamDevicesDialog"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					trigger.current?.focus();
				}}
				onEscapeKeyDown={(event) => {
					if (saving) event.preventDefault();
				}}
				onInteractOutside={(event) => {
					if (saving) event.preventDefault();
				}}
				onOpenChange={(nextOpen) => {
					if (!nextOpen) close();
				}}
				open={open}
				overlayClassName="modal-backdrop"
				overlayId="recipientPolicyTeamDevicesDialogBackdrop"
			>
				<div aria-busy={review.busy ? "true" : "false"} className="modal-card sync-dialog-card">
					<div className="modal-header">
						<h2 id="recipient-policy-team-devices-title">People and devices in {displayName}</h2>
						<DialogCloseButton
							ariaLabel="Close People and devices"
							disabled={saving}
							onClick={close}
						/>
					</div>
					<DialogScreen
						displayName={displayName}
						onInvite={invite}
						review={review}
						screen={screen}
					/>
				</div>
			</RadixDialog>
		</>
	);
}
