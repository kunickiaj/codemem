/* The dialog in which a person chooses which copy of a memory this device uses. It has its own mount,
 * so that a refresh of the page behind it can't close it before the way back. */

import type { ComponentChildren } from "preact";
import { render } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { DialogCloseButton } from "../../components/primitives/dialog-close-button";
import { RadixDialog, RadixDialogTitle } from "../../components/primitives/radix-dialog";
import { ChosenBody, ChosenFooter } from "./copy-chosen";
import { CopyPicker, CopyTexts } from "./copy-list";
import {
	type ChoiceStep,
	type CopyChoiceApi,
	copyChoiceApi,
	type NumberedCopy,
	useCopyChoice,
} from "./use-copy-choice";

type Choice = ReturnType<typeof useCopyChoice>;
type CompareStep = Extract<ChoiceStep, { name: "pick" | "texts" }>;

const TITLES: Record<ChoiceStep["name"], string> = {
	loading: "Choose a copy",
	failed: "Choose a copy",
	nothing: "Choose a copy",
	pick: "Choose a copy",
	texts: "The copies differ",
	chosen: "Copy chosen",
};

/** What the choice does, and what it can lead to. Both steps before it say this. */
function Consequences() {
	return (
		<p className="small">
			This device will show only the copy you choose. The other copies are kept and still sync. The
			next sync tries again to apply changes that didn't go through because of these copies. Some
			can stay listed. If one of them is a deletion, it can remove the memory from this device.
		</p>
	);
}

/** The author's own device can't stop using what it wrote. */
function WrittenHere({ copies }: { copies: readonly NumberedCopy[] }) {
	if (!copies.some(({ answer }) => answer === "written_here")) return null;
	const canChoose = copies.some(({ answer }) => answer === "choice");
	return (
		<p>
			You can't stop using a copy that was written on this device.
			{canChoose ? " You can choose that copy and stop using the others." : ""}
		</p>
	);
}

/** Sync can name one copy better than another, which nothing in their texts shows. */
function BetterForSync({ copies, keep }: { copies: readonly NumberedCopy[]; keep: NumberedCopy }) {
	const better = copies.find(({ id }) => id === keep.better_for_sync);
	if (!better) return null;
	return (
		<p className="copy-choice-warning">
			The device that wrote this memory sends its changes for {better.name}. If you stop using that
			copy, this device may not apply them.
		</p>
	);
}

/** The copies to pick from, or in the second step their texts. */
function CopiesOfStep({ choice, step: { copies, name } }: { choice: Choice; step: CompareStep }) {
	const { busy, select, selectedId } = choice;
	if (name === "texts" && selectedId !== null)
		return <CopyTexts copies={copies} selectedId={selectedId} />;
	return (
		<>
			<WrittenHere copies={copies} />
			<CopyPicker copies={copies} disabled={busy} onSelect={select} selectedId={selectedId} />
		</>
	);
}

function CompareBody({ choice, step }: { choice: Choice; step: CompareStep }) {
	const { copies } = step;
	const keep = copies.find(({ id }) => id === choice.selectedId);
	return (
		<>
			<CopiesOfStep choice={choice} step={step} />
			{keep ? <BetterForSync copies={copies} keep={keep} /> : null}
			<Consequences />
		</>
	);
}

function CompareFooter({
	choice,
	onClose,
	step,
}: {
	choice: Choice;
	onClose: () => void;
	step: CompareStep;
}) {
	const { compared, copies } = step;
	const keep = copies.find(({ id }) => id === choice.selectedId);
	const isSecond = step.name === "texts";
	if (!copies.some(({ answer }) => answer === "choice")) return <CloseOnly onClose={onClose} />;
	const needsTexts = compared.texts_differ && !isSecond;
	const next = () => {
		if (!keep) return;
		if (needsTexts) choice.goTo({ ...step, name: "texts" });
		else void choice.use(compared, copies, keep);
	};
	return (
		<>
			<button
				className="settings-button"
				data-start-here={isSecond ? "" : undefined}
				disabled={choice.busy}
				onClick={isSecond ? () => choice.goTo({ ...step, name: "pick" }) : onClose}
				type="button"
			>
				{isSecond ? "Back" : "Cancel"}
			</button>
			<button
				aria-busy={choice.busy}
				className="settings-save"
				disabled={!keep || choice.busy}
				onClick={next}
				type="button"
			>
				{needsTexts ? "Compare texts" : "Use this copy"}
			</button>
		</>
	);
}

function CloseOnly({ onClose }: { onClose: () => void }) {
	return (
		<button className="settings-button" data-start-here="" onClick={onClose} type="button">
			Close
		</button>
	);
}

function bodyOf(choice: Choice): ComponentChildren {
	const { step } = choice;
	switch (step.name) {
		case "loading":
			return <p role="status">Loading the copies…</p>;
		case "failed":
			return <p role="alert">{step.message}</p>;
		case "nothing":
			return <p>There is nothing to choose for this memory.</p>;
		case "chosen":
			return <ChosenBody step={step} />;
		default:
			return <CompareBody choice={choice} step={step} />;
	}
}

function footerOf(choice: Choice, onClose: () => void): ComponentChildren {
	const { step } = choice;
	switch (step.name) {
		case "failed":
			return (
				<button className="settings-button" data-start-here="" onClick={choice.retry} type="button">
					Try again
				</button>
			);
		case "chosen":
			return (
				<ChosenFooter
					busy={choice.busy}
					onClose={onClose}
					onShow={(copy) => void choice.show(step, copy)}
					step={step}
				/>
			);
		case "pick":
		case "texts":
			return <CompareFooter choice={choice} onClose={onClose} step={step} />;
		default:
			return <CloseOnly onClose={onClose} />;
	}
}

const STARTS = ["[data-start-here]", "input:checked", "input:not(:disabled)"];

/** Each step starts at its top, with the focus on what it marks, or on a copy. */
function useStepFocus({ alert, step }: Choice) {
	const card = useRef<HTMLDivElement>(null);
	const focusStart = () => {
		const found = STARTS.map((start) => card.current?.querySelector<HTMLElement>(start));
		found.find(Boolean)?.focus();
	};
	useLayoutEffect(() => {
		const body = card.current?.querySelector(".modal-body");
		if (body) body.scrollTop = 0;
		focusStart();
	}, [step, alert]);
	return { card, focusStart };
}

export interface CopyChoiceDialogProps {
	api?: CopyChoiceApi;
	memoryId: number;
	onClose: () => void;
	/** Runs when a choice was stored, taken back, or may have been stored. */
	onStored: () => void;
	restoreFocus: () => void;
}

export function CopyChoiceDialog({
	api = copyChoiceApi,
	memoryId,
	onClose,
	onStored,
	restoreFocus,
}: CopyChoiceDialogProps) {
	const choice = useCopyChoice(memoryId, api, onStored);
	const { card, focusStart } = useStepFocus(choice);
	return (
		<RadixDialog
			ariaLabelledby="copyChoiceTitle"
			contentClassName="modal"
			contentId="copyChoiceDialog"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				restoreFocus();
			}}
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				focusStart();
			}}
			onOpenChange={(open) => {
				if (!open && !choice.busy) onClose();
			}}
			open
			overlayClassName="modal-backdrop"
			overlayId="copyChoiceBackdrop"
		>
			<div className="modal-card copy-choice-card" ref={card}>
				<div className="modal-header">
					<RadixDialogTitle id="copyChoiceTitle">{TITLES[choice.step.name]}</RadixDialogTitle>
					<DialogCloseButton
						ariaLabel="Close copy choice"
						disabled={choice.busy}
						onClick={onClose}
					/>
				</div>
				<div className="modal-body">
					{choice.alert ? <p role="alert">{choice.alert}</p> : null}
					{bodyOf(choice)}
				</div>
				<div className="modal-footer">{footerOf(choice, onClose)}</div>
			</div>
		</RadixDialog>
	);
}

/** Opens the dialog. The answer comes when it is closed: whether the copies in use may differ now. */
export function openCopyChoiceDialog(memoryId: number, restoreFocus: () => void): Promise<boolean> {
	const mount = document.createElement("div");
	document.body.append(mount);
	return new Promise((resolve) => {
		let stored = false;
		const close = () => {
			render(null, mount);
			mount.remove();
			resolve(stored);
		};
		render(
			<CopyChoiceDialog
				memoryId={memoryId}
				onClose={close}
				onStored={() => {
					stored = true;
				}}
				restoreFocus={restoreFocus}
			/>,
			mount,
		);
	});
}
