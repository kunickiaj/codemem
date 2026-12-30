import { useRef, useState } from "preact/hooks";
import { RadixDialog, RadixDialogTitle } from "../components/primitives/radix-dialog";
import {
	type AccountOperation,
	type AccountView,
	validAccountPictureUrl,
} from "../lib/api/account";
import { accountOperationCopy, unknownAccountOutcome, useMyAccount } from "./my-account-flow";
import { MyAccountOwnerRecovery } from "./my-account-owner-recovery";
import { safeProfileText } from "./my-account-text";

const SWITCH_LABEL = "Switch this device with Google";

const SCHEMA_UPGRADE_MESSAGE =
	"The coordinator needs a database schema upgrade before Google account changes can work. Ask the person who runs it to back up and upgrade the coordinator. Normal device sync is still available.";

const FAILURE_MESSAGES: Partial<Record<NonNullable<AccountOperation["failure"]>, string>> = {
	schema_upgrade_required: SCHEMA_UPGRADE_MESSAGE,
	link_conflict:
		"The account change conflicts with an existing or revoked link. Ask the coordinator operator; this action cannot replace links or move Identities.",
	account_not_linked:
		"That Google account isn’t linked to an Identity yet. Choose Link Google account to link it to this device’s Identity, or switch with another account.",
	already_this_identity: "This device already uses that Google account’s Identity.",
	current_identity_linked:
		"This device’s Identity already has its own Google account. Unlink it first, then sign in again.",
	device_already_bound:
		"This device already switched accounts once and can’t switch again. You can still link a Google account to its current Identity.",
	daily_limit:
		"That account’s Identity reached today’s limit for switching devices. Try again tomorrow.",
	sign_in_unavailable:
		"Signing in can’t switch this device’s Identity. Link a Google account to its current Identity instead.",
	sign_in_not_confirmed:
		"Sign-in didn’t finish, and this device’s Identity didn’t change. Try signing in again. If it fails the same way, ask the person who runs the coordinator to check this device.",
};

/** Replacements for failure text when linking to this device's current Identity isn't available. */
const NO_LINK_FAILURE_MESSAGES: typeof FAILURE_MESSAGES = {
	account_not_linked:
		"That Google account isn’t linked to an Identity yet. Sign in with another account, or first link it on a device that uses your Identity.",
	current_identity_linked:
		"This device’s Identity already has its own Google account. Sign in with that account instead, or ask the person who runs the coordinator to check this device.",
	device_already_bound:
		"This device already switched accounts once and can’t switch again. Ask the person who runs the coordinator to check this device.",
	sign_in_unavailable:
		"Sign-in can’t switch this device’s Identity. Ask the person who runs the coordinator to check this device.",
};

function failureMessage(
	view: AccountView,
	failure: NonNullable<AccountOperation["failure"]>,
): string | undefined {
	const replacement = view.canLink ? undefined : NO_LINK_FAILURE_MESSAGES[failure];
	return replacement ?? FAILURE_MESSAGES[failure];
}

const UNAVAILABLE_MESSAGES = new Map<string, string>([
	[
		"coordinator_incompatible",
		"The coordinator rejected this Viewer’s Google-linking request. Ask the person who runs the coordinator to update it, then check status.",
	],
	[
		"coordinator_unreachable",
		"Can’t reach the coordinator. Check your connection and the coordinator address, then check status again.",
	],
	[
		"coordinator_unavailable",
		"The coordinator service is unavailable. Wait a moment, then check status. If it keeps failing, ask the person who runs it to check the service.",
	],
	[
		"coordinator_rejected",
		"The coordinator rejected this device’s request. Ask the person who runs it to check this device’s enrollment, then check status.",
	],
	["rate_limited", "Too many status requests. Wait a moment, then check status again."],
	[
		"device_unavailable",
		"This Viewer can’t read the existing device identity or key. Check that you opened the correct Codemem profile.",
	],
	["coordinator_auth_schema_upgrade_required", SCHEMA_UPGRADE_MESSAGE],
	["context_changed", "This Viewer’s profile changed during the check. Check status again."],
	[
		"invalid_response",
		"The coordinator returned an unexpected account-linking response. Ask the person who runs it to check that the coordinator and Viewer are up to date.",
	],
]);

type ConfirmedOwnerStatus = NonNullable<AccountView["ownerProjection"]>["status"];

/** Owner evidence counts only when it describes this exact device, group, and owner. */
function confirmedOwner(view: AccountView): ConfirmedOwnerStatus | null {
	const status = view.ownerProjection?.status;
	if (
		view.ownerProjection?.kind !== "resolved_account_owner" ||
		status?.version !== 1 ||
		status.state !== "owner_confirmed" ||
		status.deviceId !== view.local?.deviceId ||
		status.fingerprint !== view.local?.fingerprint ||
		status.groupId !== view.selectedGroupId ||
		status.ownerIdentity !== view.accountOwner?.identityId ||
		view.accountOwner.memoryActorId !== view.local?.identityId
	)
		return null;
	return status;
}

/** This device runs as a different Identity than the account owner the coordinator confirmed. */
function ownerOnlySummary(view: AccountView): string {
	const status = confirmedOwner(view);
	if (!status) return "The account owner details don’t match this device. Check status again.";
	const local = safeProfileText(view.local?.identityLabel) || "a different Identity";
	const owner = safeProfileText(view.accountOwner?.displayName) || "the account owner";
	if (status.profileState === "account_unlinked")
		return `This device runs as ${local}, and its account owner ${owner} has no linked Google account. To link one, use a device that runs as ${owner}.`;
	if (status.profileState !== "linked")
		return `This device runs as ${local}, and its account owner is ${owner}. The owner’s account details are unavailable. Check status again later.`;
	if (view.canSignIn) {
		const account =
			safeProfileText(view.ownerProjection?.status.profile?.email) ?? `${owner}’s Google account`;
		return `This device runs as ${local}, but the Google account belongs to ${owner}. Sign in with ${account} to switch this device to ${owner}.`;
	}
	return `This device runs as ${local}, but the Google account belongs to ${owner}. To refresh or unlink it, use a device that runs as ${owner}.`;
}

function linkedSummary(view: AccountView): string {
	if (view.canConnectDevice)
		return "Your Google account is linked. Connect this device by signing in with the same account and confirming in your browser. Your Identity and sharing access won’t change.";
	if (view.remote.kind === "status" && view.remote.account) return "";
	if (view.canSignIn)
		return "Linked on another device. Sign in with Google to refresh or unlink it here too.";
	return "Linked on another device. Refresh and Unlink work only on the device that linked this account.";
}

/** The coordinator has this device under review; sign-in is the next step where offered. */
function reviewSummary(view: AccountView): string {
	if (view.blockedReason === "operation_active" && view.canSignIn !== undefined)
		return "Another account operation is in progress in this Viewer. Check its status before starting another.";
	if (view.canSignIn)
		return "Sign in with Google to connect this device to your account. If the device needs to switch Identities, you’ll confirm first.";
	return "This device can’t link Google yet. Check that you opened the right Codemem profile, then ask the person who runs the coordinator to check this device.";
}

function remoteSummary(view: AccountView): string {
	if (view.setup === "group_selection_required")
		return "Choose a group under Technical details to check account status.";
	if (view.setup !== "ready")
		return "Account linking is not ready for this local Identity. Check the Viewer’s coordinator and device setup.";
	if (view.remote.kind === "unsupported")
		return "Google linking is not available on this coordinator. Ask the person who runs it to enable or update its Google-linking service.";
	if (view.remote.kind === "unavailable")
		return (
			view.remote.message ??
			UNAVAILABLE_MESSAGES.get(view.remote.code) ??
			"Google linking is unavailable. Check the selected coordinator, or ask the person who runs it for help."
		);
	if (view.ownerProjection) return ownerOnlySummary(view);
	if (view.remote.kind === "not_checked")
		return "Choose Check status to see whether you can link Google.";
	if (view.remote.state === "review_required") return reviewSummary(view);
	if (view.remote.state === "conflict")
		return "This Identity has a conflicting account link, so linking is off. Ask the person who runs the coordinator to resolve it.";
	if (!view.remote.identityMatches)
		return "The coordinator has a different Identity for this device, so linking is off. Ask the person who runs the coordinator to check this device.";
	if (view.remote.state === "revoked")
		return "This Identity’s account link was revoked, and it can’t be restored here. Ask the person who runs the coordinator if you need it back.";
	if (view.blockedReason === "operation_active")
		return "Another account operation is in progress in this Viewer. Check its status before starting another.";
	if (view.remote.state === "linked") return linkedSummary(view);
	return unlinkedSummary(view);
}

function unlinkedSummary(view: AccountView): string {
	const link = "No Google account is linked to this Identity. Link Google account adds one to it.";
	if (!view.canSignIn) return link;
	return `${link} If your account is already linked to another Identity, ${SWITCH_LABEL} moves this device there after you confirm.`;
}

function unknownOutcomeSummary(operation: AccountOperation): string {
	if (operation.failure === "bind_unconfirmed")
		return "Sign-in may have finished. Restart the Viewer, then check status.";
	if (operation.failure === "switch_pending")
		return "This device may have switched to your account’s Identity. Restart the Viewer to check again. An unfinished switch can take about 30 minutes to clear.";
	return unknownAccountOutcome(operation);
}

function awaitingBrowserSummary(view: AccountView, operation: AccountOperation): string {
	if (
		operation.intent === "sign_in" &&
		!view.ownerProjection &&
		view.remote.kind === "status" &&
		view.remote.state === "linked" &&
		view.remote.identityMatches
	)
		return "Waiting for Google sign-in. Use the linked account and confirm connecting this device in your browser. Keep this Viewer open.";
	return {
		connect: "Waiting for Google sign-in. Keep this Viewer open on the same computer.",
		sign_in:
			"Waiting for Google sign-in. If the account belongs to another Identity, you’ll confirm before this device switches.",
		refresh:
			"Waiting for Google sign-in to refresh your account. Keep this Viewer open on the same computer.",
		disconnect: "Unlinking Google account…",
	}[operation.intent ?? "connect"];
}

function accountSummary(view: AccountView | null, operation: AccountOperation | null): string {
	const copy = accountOperationCopy(operation);
	if (!view)
		return "Google-linking status could not be loaded. Check that the Viewer is running, then check status again.";
	if (operation?.state === "starting")
		return {
			connect: "Preparing Google sign-in…",
			sign_in: "Preparing Google sign-in…",
			refresh: "Preparing Google sign-in to refresh your profile…",
			disconnect: "Unlinking Google account…",
		}[operation.intent ?? "connect"];
	if (operation?.state === "awaiting_browser") return awaitingBrowserSummary(view, operation);
	if (operation?.state === "outcome_unknown") return unknownOutcomeSummary(operation);
	if (operation?.state === "failed" && operation.failure === "link_stopped")
		return `${copy.subject} stopped. Check status before trying again.`;
	if (operation?.state === "failed")
		return (
			failureMessage(view, operation.failure ?? "request_failed") ??
			`${copy.subject} did not finish. Check status before trying again.`
		);
	if (operation?.state === "cancelled")
		return "Cancellation was reported. Check status to confirm the account state.";
	return remoteSummary(view);
}

function currentBlockGuidance(view: AccountView | null, operation: AccountOperation | null) {
	if (
		!view ||
		!operation ||
		!["failed", "cancelled", "outcome_unknown"].includes(operation.state) ||
		view.remote.kind !== "status"
	)
		return null;
	const { state, identityMatches } = view.remote;
	// The failure text already names the next step; don't repeat the sign-in offer under it.
	if (state === "review_required" && view.canSignIn) return null;
	if (["review_required", "conflict", "revoked"].includes(state) || !identityMatches)
		return remoteSummary(view);
	return null;
}

function AccountAvatar({ displayName, pictureUrl }: { displayName?: string; pictureUrl?: string }) {
	const [failedUrl, setFailedUrl] = useState<string>();
	const initials = (displayName ?? "")
		.trim()
		.split(/\s+/u)
		.filter(Boolean)
		.filter((_, index, words) => index === 0 || index === words.length - 1)
		.map((word) => Array.from(word)[0])
		.join("")
		.toLocaleUpperCase();
	const showPhoto = validAccountPictureUrl(pictureUrl) && pictureUrl !== failedUrl;
	return (
		<span className="my-account-avatar" aria-hidden="true">
			<span>{initials || "G"}</span>
			{showPhoto ? (
				<img
					src={pictureUrl}
					alt=""
					width="48"
					height="48"
					referrerPolicy="no-referrer"
					loading="lazy"
					decoding="async"
					crossOrigin="anonymous"
					onError={() => setFailedUrl(pictureUrl)}
				/>
			) : null}
		</span>
	);
}

/** Profile details appear only when this device runs as the linked Identity. */
function VerifiedAccount({ view }: { view: AccountView }) {
	if (
		view.ownerProjection ||
		view.remote.kind !== "status" ||
		view.remote.state !== "linked" ||
		!view.remote.identityMatches ||
		!view.remote.account
	)
		return null;
	const { displayName, email, pictureUrl } = view.remote.account;
	return (
		<div className="my-account-profile">
			<AccountAvatar
				key={`${view.contextId}:${pictureUrl ?? ""}`}
				displayName={displayName}
				pictureUrl={pictureUrl}
			/>
			<div className="my-account-profile-text">
				<strong>{displayName || "Google account"}</strong>
				{email ? (
					<p className="small">
						{email} <span>· Verified email</span>
					</p>
				) : null}
				<p className="small">Linked to Google</p>
			</div>
		</div>
	);
}

function DeviceLinkRecovery({ view }: { view: AccountView | null }) {
	if (view?.remote.kind !== "status" || view.remote.state !== "review_required") return null;
	if (view.canSignIn) return null;
	return (
		<details className="recipient-policy-management-details">
			<summary>What to check before linking</summary>
			<ol>
				<li>Check that the Viewer shows the profile and coordinator you intended to use.</li>
				<li>
					If those are correct, ask the person who runs the coordinator to check that this device is
					enabled and whether an existing account link blocks it.
				</li>
				<li>
					After the issue is resolved, choose <strong>Check status</strong> before trying to link.
				</li>
			</ol>
			<p className="small">
				Do not reset the profile or create another Identity to bypass this refusal.
			</p>
		</details>
	);
}

function ManagementActions({
	flow,
	blocked,
}: {
	flow: ReturnType<typeof useMyAccount>;
	blocked: boolean;
}) {
	const actions = flow.view?.managementActions;
	const [confirmation, setConfirmation] = useState<AccountView | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const close = () => setConfirmation(null);
	return (
		<>
			<RadixDialog
				open={confirmation !== null}
				onOpenChange={(open) => {
					if (!open) close();
				}}
				contentId="account-unlink-confirm"
				overlayId="account-unlink-overlay"
				contentClassName="modal"
				overlayClassName="modal-backdrop"
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (trigger.current?.isConnected) trigger.current.focus();
				}}
				ariaLabelledby="account-unlink-title"
				ariaDescribedby="account-unlink-description"
			>
				<div className="modal-card">
					<div className="modal-header">
						<RadixDialogTitle id="account-unlink-title">Unlink Google account?</RadixDialogTitle>
					</div>
					<div className="modal-body">
						<p id="account-unlink-description">
							This removes this account’s browser connections and profile. Your Identity, keys,
							history and sharing access stay unchanged. Google sign-in is not needed.
						</p>
					</div>
					<div className="modal-footer">
						<button type="button" className="settings-button" onClick={close}>
							Cancel
						</button>
						<button
							type="button"
							className="settings-save danger"
							onClick={() => {
								const captured = confirmation;
								close();
								if (captured) void flow.change("disconnect", captured);
							}}
						>
							Unlink account
						</button>
					</div>
				</div>
			</RadixDialog>
			{actions?.refresh ? (
				<button
					className="settings-button"
					type="button"
					disabled={blocked}
					onClick={() => void flow.change("refresh")}
				>
					Refresh profile
				</button>
			) : null}
			{actions?.disconnect && flow.view?.unlinkTarget ? (
				<button
					ref={trigger}
					className="settings-button danger"
					type="button"
					disabled={blocked}
					onClick={() => setConfirmation(flow.view)}
				>
					Unlink Google account
				</button>
			) : null}
		</>
	);
}

/**
 * "Sign in with Google" when the Viewer offers it (canSignIn is present); a
 * Viewer without sign-in keeps the plain link action.
 */
function PrimaryAccountAction({
	flow,
	blocked,
}: {
	flow: ReturnType<typeof useMyAccount>;
	blocked: boolean;
}) {
	const view = flow.view;
	if (!view) return null;
	const signIn = view.canSignIn !== undefined;
	// An owner-only view offers sign-in and nothing else.
	const allowed = signIn ? view.canSignIn : view.canLink && !view.ownerProjection;
	let label = signIn ? "Sign in with Google" : "Link Google account";
	if (view.canConnectDevice) label = "Connect this device";
	return (
		<button
			className="settings-save"
			type="button"
			disabled={blocked || !allowed}
			aria-describedby="my-account-summary"
			onClick={() => void (signIn ? flow.signIn() : flow.link())}
		>
			{label}
		</button>
	);
}

/** No account is linked to this Identity, so linking is the first step and signing in only switches. */
function isUnlinked(view: AccountView): boolean {
	return (
		!view.ownerProjection &&
		view.remote.kind === "status" &&
		view.remote.state === "unlinked" &&
		view.remote.identityMatches
	);
}

function UnlinkedAccountActions({
	flow,
	blocked,
}: {
	flow: ReturnType<typeof useMyAccount>;
	blocked: boolean;
}) {
	return (
		<>
			<button
				className="settings-save"
				type="button"
				disabled={blocked || !flow.view?.canLink}
				aria-describedby="my-account-summary"
				onClick={() => void flow.link()}
			>
				Link Google account
			</button>
			{flow.view?.canSignIn ? (
				<button
					className="settings-button"
					type="button"
					disabled={blocked}
					aria-describedby="my-account-summary"
					onClick={() => void flow.signIn()}
				>
					{SWITCH_LABEL}
				</button>
			) : null}
		</>
	);
}

function StartAccountActions({
	flow,
	blocked,
}: {
	flow: ReturnType<typeof useMyAccount>;
	blocked: boolean;
}) {
	const view = flow.view;
	if (!view) return null;
	if (isUnlinked(view)) return <UnlinkedAccountActions flow={flow} blocked={blocked} />;
	const linked = view.remote.kind === "status" && view.remote.state === "linked";
	if (linked && !view.canSignIn) return null;
	return <PrimaryAccountAction flow={flow} blocked={blocked} />;
}

function AccountActions({ flow }: { flow: ReturnType<typeof useMyAccount> }) {
	const { view, operation, pendingOperation, busy, fallback } = flow;
	const running = operation?.state === "starting" || operation?.state === "awaiting_browser";
	const linked = view?.remote.kind === "status" && view.remote.state === "linked";
	// Owner-only views offer only sign-in; their other actions are off through canLink.
	const blocked =
		busy ||
		Boolean(pendingOperation) ||
		operation?.state === "outcome_unknown" ||
		view?.blockedReason === "operation_active";
	return (
		<div className="peer-actions">
			{running ? null : <StartAccountActions flow={flow} blocked={blocked} />}
			{linked && !running && !view?.ownerProjection ? (
				<ManagementActions flow={flow} blocked={blocked} />
			) : null}
			{fallback && running ? (
				<button className="settings-save" type="button" onClick={flow.openFallback}>
					Open Google sign-in
				</button>
			) : null}
			{running ? (
				<button
					className="settings-button"
					type="button"
					disabled={busy}
					onClick={() => void flow.cancel()}
				>
					Cancel {accountOperationCopy(operation).activity}
				</button>
			) : null}
			{pendingOperation && !running ? (
				<button
					className="settings-button"
					type="button"
					disabled={busy}
					onClick={() => void flow.cancelPrevious()}
				>
					Cancel previous {accountOperationCopy(pendingOperation).attempt}
				</button>
			) : null}
			<button
				className="settings-button"
				type="button"
				disabled={busy || running}
				onClick={() => void flow.refresh()}
			>
				Check status
			</button>
		</div>
	);
}

/** Override for which enrollment signs status checks; the Viewer picks one by default. */
function AccountGroupPicker({
	flow,
	selectedGroup,
	locked,
}: {
	flow: ReturnType<typeof useMyAccount>;
	selectedGroup: string;
	locked: boolean;
}) {
	return (
		<div className="peer-scope">
			<label htmlFor="my-account-group">Check status using group</label>
			<select
				id="my-account-group"
				value={flow.group ?? ""}
				disabled={locked}
				onChange={(event) => {
					if (event.currentTarget.disabled) return;
					flow.selectGroup(event.currentTarget.value || undefined);
				}}
			>
				<option value="">Automatic{selectedGroup ? ` (${selectedGroup})` : ""}</option>
				{flow.view?.groups.map((id) => (
					<option key={id} value={id}>
						{id}
					</option>
				))}
			</select>
		</div>
	);
}

function TechnicalDetails({ flow }: { flow: ReturnType<typeof useMyAccount> }) {
	const { view, operation } = flow;
	const showPicker = Boolean(view && view.groups.length > 1);
	if (!view || (!view.local && !showPicker)) return null;
	const locked =
		flow.busy || operation?.state === "starting" || operation?.state === "awaiting_browser";
	return (
		<details
			className="my-account-technical-details"
			open={view.setup === "group_selection_required" || undefined}
		>
			<summary>Technical details</summary>
			{view.local ? (
				<p className="small">
					Codemem Identity: {view.local.identityLabel || view.local.identityId}
					{" · "}Device: {view.local.deviceLabel || view.local.deviceId}
					{view.coordinator ? <> · Coordinator: {view.coordinator.origin}</> : null}
				</p>
			) : null}
			{showPicker ? (
				<AccountGroupPicker
					flow={flow}
					selectedGroup={view.selectedGroupId ?? ""}
					locked={locked}
				/>
			) : null}
		</details>
	);
}

/** Shows account status independently of Sharing's recipient controls. */
export function MyAccount({ onViewChange }: { onViewChange?: (view: AccountView | null) => void }) {
	const flow = useMyAccount(onViewChange);
	const { view, operation, message } = flow;
	const guidance = currentBlockGuidance(view, operation);
	return (
		<section
			className="peer-card peer-card--padded recipient-policy-sharing-card"
			aria-labelledby="my-account-heading"
		>
			<div className="recipient-policy-sharing-card-header">
				<div className="peer-title recipient-policy-sharing-card-title">
					<h3 id="my-account-heading">My Account</h3>
				</div>
			</div>
			{view ? <VerifiedAccount view={view} /> : null}
			<p id="my-account-summary" role="status" aria-live="polite">
				{message || accountSummary(view, operation)}
			</p>
			{guidance ? <p className="small">{guidance}</p> : null}
			{flow.pendingOperation ? (
				<p className="small">
					An earlier {accountOperationCopy(flow.pendingOperation).attempt} may still finish for its
					original Identity. Its current account context is unverified and may differ from the
					Identity shown here. Cancel previous {accountOperationCopy(flow.pendingOperation).attempt}{" "}
					requests cancellation of that earlier attempt. Check status to confirm.
				</p>
			) : null}
			<TechnicalDetails flow={flow} />
			<DeviceLinkRecovery view={view} />
			<AccountActions flow={flow} />
			<MyAccountOwnerRecovery view={view} refresh={flow.refresh} selectedGroup={flow.group} />
		</section>
	);
}
