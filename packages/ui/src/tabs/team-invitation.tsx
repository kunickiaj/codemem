/** Accepting a Team invitation link: sign in, wait for an admin, and sign in again to join. */
import {
	teamInvitationProblemText,
	teamInvitationText,
} from "@codemem/core/recipient-policy-contract";
import { DialogCloseButton } from "../components/primitives/dialog-close-button";
import { RadixDialog } from "../components/primitives/radix-dialog";
import type { TeamInvitationView } from "../lib/api/team-invitation";
import { invitationEnded, type TeamInvitationControls } from "./team-invitation-state";

const hostOf = (coordinator: string) => new URL(coordinator).host;
const dateOf = (time: string) =>
	new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function InvitationFacts({ view }: { view: TeamInvitationView }) {
	const { invitation, device } = view;
	if (!invitation || !device) return null;
	return (
		<dl className="team-invitation-facts">
			<dt>Coordinator</dt>
			<dd>{hostOf(invitation.coordinator)}</dd>
			<dt>Device name</dt>
			<dd>{device.name}</dd>
			<dt>Device key</dt>
			<dd>
				<code>{device.shortKey}</code>
			</dd>
			{invitation.expiresAt ? (
				<>
					<dt>Expires</dt>
					<dd>{dateOf(invitation.expiresAt)}</dd>
				</>
			) : null}
		</dl>
	);
}

const COMPARE =
	"Your browser shows this device name and key too. Only continue there if both match.";

function InvitationBody({ controls }: { controls: TeamInvitationControls }) {
	const { view, error, blockedUrl, signingIn } = controls;
	const text = view && teamInvitationText(view);
	if (!view?.invitation || !text) return null;
	const { state } = view.invitation;
	const ended = invitationEnded(state);
	const signsIn = !ended && state !== "waiting" && view.problem !== "setup_failed";
	const message = error || teamInvitationProblemText(view.problem);
	return (
		<div className="modal-body sync-dialog-stack">
			<div aria-live="polite" role="status">
				{text.text ? <p>{text.text}</p> : null}
				{signingIn ? <p>Finish the sign-in in your browser. The result appears here.</p> : null}
			</div>
			{message ? <p role="alert">{message}</p> : null}
			{blockedUrl ? (
				<p>
					Your browser blocked the sign-in page.{" "}
					<a href={blockedUrl} rel="noreferrer noopener" target="_blank">
						Open the sign-in page
					</a>
				</p>
			) : null}
			{ended ? null : <InvitationFacts view={view} />}
			{signsIn ? <p className="small">{COMPARE}</p> : null}
		</div>
	);
}

function InvitationFooter({ controls }: { controls: TeamInvitationControls }) {
	const { view, busy } = controls;
	const text = view && teamInvitationText(view);
	if (!view?.invitation || !text) return null;
	const ended = invitationEnded(view.invitation.state);
	const checks = view.invitation.state === "waiting" || view.problem === "setup_failed";
	return (
		<div className="modal-footer recipient-policy-sharing-responsive-actions">
			<button
				className="settings-button"
				disabled={busy}
				onClick={() => void controls.remove()}
				type="button"
			>
				{ended ? "Done" : "Remove invitation"}
			</button>
			{text.action ? (
				<button
					className="settings-button sync-dialog-confirm"
					disabled={busy}
					onClick={() => (checks ? void controls.refresh() : controls.signIn())}
					type="button"
				>
					{busy ? "Working…" : text.action}
				</button>
			) : null}
		</div>
	);
}

export function TeamInvitationDialog({ controls }: { controls: TeamInvitationControls }) {
	const { view, shown, setShown, busy } = controls;
	const text = view && teamInvitationText(view);
	if (!shown || !text) return null;
	return (
		<RadixDialog
			ariaLabelledby="team-invitation-title"
			contentClassName="modal recipient-policy-invitation-dialog"
			contentId="teamInvitationDialog"
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				document.getElementById("team-invitation-title")?.focus();
			}}
			onOpenChange={(open) => {
				if (!open) setShown(false);
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="teamInvitationDialogBackdrop"
		>
			<div aria-busy={busy} className="modal-card sync-dialog-card">
				<div className="modal-header">
					<h2 id="team-invitation-title" tabIndex={-1}>
						{text.title}
					</h2>
					<DialogCloseButton
						ariaLabel="Close invitation"
						className="modal-close-button recipient-policy-sharing-target-24"
						onClick={() => setShown(false)}
					/>
				</div>
				<InvitationBody controls={controls} />
				<InvitationFooter controls={controls} />
			</div>
		</RadixDialog>
	);
}

/** Leads back to the invitation that this device follows. */
export function TeamInvitationStatus({ controls }: { controls: TeamInvitationControls }) {
	const text = controls.view && teamInvitationText(controls.view);
	if (!text) return null;
	return (
		<div className="team-invitation-status">
			<p>
				<strong>{text.title}</strong>
			</p>
			<button
				className="settings-button recipient-policy-sharing-target-24"
				onClick={() => controls.setShown(true)}
				type="button"
			>
				Open invitation
			</button>
		</div>
	);
}
