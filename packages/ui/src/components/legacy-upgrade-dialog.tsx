import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
	olderMemorySummary,
	type SyncLegacySharedReviewItem,
	SyncSharingReview,
} from "../tabs/sync/components/sync-sharing-review";
import { RadixDialog, type RadixDialogProps, RadixDialogTitle } from "./primitives/radix-dialog";

export type LegacyUpgradeReviewSummary = {
	groupCount: number;
	memoryCount: number;
};

export type LegacyUpgradeDialogActions = {
	onDismiss: () => void;
	onReviewProjects: () => void;
	readReview: () => SyncLegacySharedReviewItem | null;
};

let showDialog: ((summary: LegacyUpgradeReviewSummary) => void) | null = null;
let hideDialog: (() => void) | null = null;

function focusLegacyUpgradePrimary(
	event: Parameters<NonNullable<RadixDialogProps["onOpenAutoFocus"]>>[0],
	returnFocus: { current: HTMLElement | null },
): void {
	returnFocus.current =
		document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const primary = document.getElementById("legacyUpgradeReviewGroups");
	if (!primary) return;
	event.preventDefault();
	primary.focus();
}

function restoreLegacyUpgradeFocus(
	event: Parameters<NonNullable<RadixDialogProps["onCloseAutoFocus"]>>[0],
	returnFocus: { current: HTMLElement | null },
): void {
	event.preventDefault();
	if (returnFocus.current?.isConnected) returnFocus.current.focus();
	returnFocus.current = null;
}

type Stage = "summary" | "review";

function LegacyUpgradeSummaryBody({ summary }: { summary: LegacyUpgradeReviewSummary }) {
	return (
		<>
			<div className="small" id="legacyUpgradeDescription">
				These memories were shared before codemem had Spaces. You can review them, but you can’t
				move them to a Space in this version.
			</div>
			<div className="legacy-upgrade-summary" id="legacyUpgradeSummary">
				{olderMemorySummary(summary.memoryCount, summary.groupCount)}
			</div>
			<div className="small">
				You can also review them in Advanced → Sync. Closing this notice doesn’t change sharing or
				remove copies from other devices.
			</div>
			<label className="field-checkbox" htmlFor="legacyUpgradeDontShow">
				<input className="cm-checkbox" id="legacyUpgradeDontShow" type="checkbox" />
				<span>Don’t show this again</span>
			</label>
		</>
	);
}

function LegacyUpgradeReviewBody({
	actions,
	onClose,
}: {
	actions: LegacyUpgradeDialogActions;
	onClose: () => void;
}) {
	const review = actions.readReview();
	const region = useRef<HTMLElement>(null);
	useEffect(() => region.current?.focus(), []);
	return (
		<section
			aria-labelledby="legacyUpgradeTitle"
			id="legacyUpgradeReview"
			ref={region}
			tabIndex={-1}
		>
			{review ? (
				<SyncSharingReview
					items={[]}
					legacyReview={review}
					onLegacyReview={() => {
						onClose();
						actions.onReviewProjects();
					}}
					onReview={onClose}
				/>
			) : (
				<div className="small" id="legacyUpgradeDescription">
					There are no older shared memories to show.
				</div>
			)}
		</section>
	);
}

function LegacyUpgradeFooter({
	actions,
	onClose,
	onStartReview,
	reviewing,
}: {
	actions: LegacyUpgradeDialogActions;
	onClose: () => void;
	onStartReview: () => void;
	reviewing: boolean;
}) {
	return (
		<div className="modal-footer">
			<div className="legacy-upgrade-actions">
				{reviewing ? (
					<button
						className="settings-button"
						id="legacyUpgradeClose"
						onClick={onClose}
						type="button"
					>
						Close
					</button>
				) : (
					<>
						<button
							className="settings-button"
							id="legacyUpgradeReviewProjects"
							onClick={() => {
								onClose();
								actions.onReviewProjects();
							}}
							type="button"
						>
							Manage all projects
						</button>
						<button
							className="settings-button"
							id="legacyUpgradeNotNow"
							onClick={onClose}
							type="button"
						>
							Close
						</button>
						<button
							className="settings-save"
							id="legacyUpgradeReviewGroups"
							onClick={onStartReview}
							type="button"
						>
							View memories
						</button>
					</>
				)}
			</div>
		</div>
	);
}

function LegacyUpgradeDialog({ actions }: { actions: LegacyUpgradeDialogActions }) {
	const [summary, setSummary] = useState<LegacyUpgradeReviewSummary | null>(null);
	const [stage, setStage] = useState<Stage>("summary");
	const returnFocus = useRef<HTMLElement | null>(null);
	showDialog = (next) => {
		setStage("summary");
		setSummary(next);
	};
	hideDialog = () => setSummary(null);

	const close = () => {
		actions.onDismiss();
		setSummary(null);
	};
	const reviewing = stage === "review";

	return (
		<RadixDialog
			ariaDescribedby={reviewing ? undefined : "legacyUpgradeDescription legacyUpgradeSummary"}
			ariaLabelledby="legacyUpgradeTitle"
			contentClassName={
				reviewing
					? "modal legacy-upgrade-modal legacy-upgrade-modal--review"
					: "modal legacy-upgrade-modal"
			}
			contentId="legacyUpgradeModal"
			onCloseAutoFocus={(event) => restoreLegacyUpgradeFocus(event, returnFocus)}
			onInteractOutside={(event) => event.preventDefault()}
			onOpenAutoFocus={(event) => focusLegacyUpgradePrimary(event, returnFocus)}
			onOpenChange={(open) => {
				if (!open) close();
			}}
			open={summary != null}
			overlayClassName="modal-backdrop"
			overlayId="legacyUpgradeModalBackdrop"
		>
			<div className="modal-card">
				<div className="modal-header">
					<RadixDialogTitle id="legacyUpgradeTitle">
						{reviewing ? "Review older shared memories" : "Memories shared before Spaces"}
					</RadixDialogTitle>
				</div>
				<div className="modal-body">
					{summary && !reviewing ? <LegacyUpgradeSummaryBody summary={summary} /> : null}
					{summary && reviewing ? (
						<LegacyUpgradeReviewBody actions={actions} onClose={close} />
					) : null}
				</div>
				<LegacyUpgradeFooter
					actions={actions}
					onClose={close}
					onStartReview={() => {
						// The checkbox leaves the page with the summary, so save its choice first.
						actions.onDismiss();
						setStage("review");
					}}
					reviewing={reviewing}
				/>
			</div>
		</RadixDialog>
	);
}

export function mountLegacyUpgradeDialog(
	mount: HTMLElement,
	actions: LegacyUpgradeDialogActions,
): void {
	render(<LegacyUpgradeDialog actions={actions} />, mount);
}

export function showLegacyUpgradeDialog(summary: LegacyUpgradeReviewSummary): void {
	showDialog?.(summary);
}

export function hideLegacyUpgradeDialog(): void {
	hideDialog?.();
}
