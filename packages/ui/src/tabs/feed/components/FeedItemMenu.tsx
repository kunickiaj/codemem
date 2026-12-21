import { useEffect, useRef, useState } from "preact/hooks";
import { ActionMenu, type MenuAction } from "../../../components/primitives/action-menu";
import { type MemoryCorrection, requestMemoryCorrection } from "../../../lib/api/memories";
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

export function FeedItemMenu({
	assignProjectDisabled,
	correction,
	disabled,
	onAssignProject,
	onForget,
	title,
}: {
	assignProjectDisabled: boolean;
	correction?: CorrectionTarget;
	disabled: boolean;
	onAssignProject: () => void;
	onForget: () => void;
	title: string;
}) {
	const trigger = useRef<HTMLButtonElement>(null);
	const { actions, editing, setOpen, close } = useCorrectionAction(correction);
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
						disabled: assignProjectDisabled,
						label: assignProjectDisabled ? "Moving…" : "Assign to project…",
						onSelect: onAssignProject,
					},
					{
						danger: true,
						disabled,
						label: disabled ? "Forgetting…" : "Forget memory",
						onSelect: onForget,
					},
					...actions,
				]}
			/>
			{editing && correction && (
				<CorrectionDialog
					{...correction}
					memory={editing}
					title={title}
					onClose={close}
					restoreFocus={() => trigger.current?.focus()}
				/>
			)}
		</>
	);
}
