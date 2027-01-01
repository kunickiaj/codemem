import { useEffect, useRef, useState } from "preact/hooks";
import { ActionMenu, type MenuAction } from "../../../components/primitives/action-menu";
import { DialogCloseButton } from "../../../components/primitives/dialog-close-button";
import { RadixDialog, RadixDialogTitle } from "../../../components/primitives/radix-dialog";
import { type MemoryCorrection, requestMemoryCorrection } from "../../../lib/api/memories";
import { type ChooseCopy, chooseCopyActions } from "./ChooseCopyMenu";
import { CorrectionDialog } from "./CorrectionDialog";

type CorrectionTarget = { memoryId: number; onSaved: () => Promise<void> };

// Ownership alone doesn't imply write access. Check eligibility only for the open menu.
function useCorrectionAction(target?: CorrectionTarget) {
	const [open, setOpen] = useState(false);
	const [memory, setMemory] = useState<MemoryCorrection | null>(null);
	const [editing, setEditing] = useState<MemoryCorrection | null>(null);
	const [failed, setFailed] = useState(false);
	const memoryId = target?.memoryId;
	useEffect(() => {
		setMemory(null);
		setFailed(false);
		if (!open || !memoryId) return;
		const controller = new AbortController();
		const signal = controller.signal;
		requestMemoryCorrection(memoryId, { signal })
			.then((result) => {
				if (!signal.aborted) setMemory(result);
			})
			.catch(() => {
				if (!signal.aborted) setFailed(true);
			});
		return () => controller.abort();
	}, [open, memoryId]);
	const actions: MenuAction[] = [];
	if (memory) actions.push({ label: "Correct memory…", onSelect: () => setEditing(memory) });
	if (failed)
		actions.push({ label: "Corrections unavailable", disabled: true, onSelect: () => {} });
	return { actions, editing, setOpen, close: () => setEditing(null) };
}

/** Sends no request, because a server from an earlier version would make the change. */
function ProjectChangeUnavailable(props: { onClose: () => void; restoreFocus: () => void }) {
	return (
		<RadixDialog
			open
			contentClassName="modal"
			contentId="projectChangeDialog"
			overlayClassName="modal-backdrop"
			overlayId="projectChangeBackdrop"
			ariaLabelledby="projectChangeTitle"
			ariaDescribedby="projectChangeReason"
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				props.restoreFocus();
			}}
			onOpenChange={(open) => {
				if (!open) props.onClose();
			}}
		>
			<div className="modal-card">
				<div className="modal-header">
					<RadixDialogTitle id="projectChangeTitle">Project change unavailable</RadixDialogTitle>
					<DialogCloseButton ariaLabel="Close explanation" onClick={props.onClose} />
				</div>
				<div className="modal-body" id="projectChangeReason">
					Changing this memory's project would also change it for the rest of its session, and
					codemem can't confirm that the same devices would keep receiving those memories. No
					memories changed.
				</div>
			</div>
		</RadixDialog>
	);
}

export function FeedItemMenu({
	chooseCopy,
	correction,
	disabled,
	onForget,
	title,
}: {
	chooseCopy?: ChooseCopy;
	correction?: CorrectionTarget;
	disabled: boolean;
	onForget: () => void;
	title: string;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	const restoreFocus = () => trigger.current?.focus();
	const { actions, editing, setOpen, close } = useCorrectionAction(correction);
	const [explaining, setExplaining] = useState(false);
	return (
		<>
			<ActionMenu
				label={`Actions for ${title}`}
				triggerRef={(element) => {
					trigger.current = element;
				}}
				onOpenChange={correction ? setOpen : undefined}
				actions={[
					{
						label: "Project change unavailable…",
						onSelect: () => setExplaining(true),
					},
					...chooseCopyActions(chooseCopy, trigger),
					{
						danger: true,
						disabled,
						label: disabled ? "Forgetting…" : "Forget memory",
						onSelect: onForget,
					},
					...actions,
				]}
			/>
			{explaining && (
				<ProjectChangeUnavailable
					onClose={() => setExplaining(false)}
					restoreFocus={restoreFocus}
				/>
			)}
			{editing && correction && (
				<CorrectionDialog
					{...correction}
					memory={editing}
					title={title}
					onClose={close}
					restoreFocus={restoreFocus}
				/>
			)}
		</>
	);
}
