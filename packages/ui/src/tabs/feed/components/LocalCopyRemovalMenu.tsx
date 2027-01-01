import type { LocalCopyDetails } from "@codemem/core/feed-contract";
import { useRef, useState } from "preact/hooks";
import { ActionMenu } from "../../../components/primitives/action-menu";
import { prepareLocalCopyRemoval, removeLocalCopy } from "../../../lib/api/local-copy-removal";
import { formatDate } from "../../../lib/format";
import { showGlobalNotice } from "../../../lib/notice";
import { openSyncConfirmDialog } from "../../sync/sync-dialogs";
import { shortTitle } from "../data/helpers";
import { type ChooseCopy, chooseCopyActions } from "./ChooseCopyMenu";

type LocalCopyRemovalMenuProps = {
	chooseCopy?: ChooseCopy;
	memoryId: number;
	/** The version this card shows. The Viewer refuses to remove any other. */
	revision: string;
	title: string;
	onRemoved: () => Promise<void>;
	onFailed: () => Promise<void>;
};

/** Asks about the copy as it is now, which the Viewer has just read. */
function confirmRemoval(memory: LocalCopyDetails): Promise<boolean> {
	return openSyncConfirmDialog({
		autoFocusAction: "cancel",
		title: "Remove from this device?",
		description: `"${shortTitle(memory.title?.trim() || "(untitled)")}" will leave active results on this device, and an inactive record stays here. Copies on other devices aren't affected.`,
		details: [
			memory.resolved_actor_display_name && `From ${memory.resolved_actor_display_name}`,
			memory.project && `Project: ${memory.project}`,
			memory.created_at && `Created ${formatDate(memory.created_at)}`,
		].filter((detail): detail is string => Boolean(detail)),
		confirmLabel: "Remove from this device",
		cancelLabel: "Keep memory",
		tone: "danger",
	});
}

function removalWarning(error: unknown): string {
	if (error instanceof Error && error.message.trim()) return error.message;
	return "Refresh the Feed to check whether the memory was removed.";
}

/** For a memory someone else shared before Spaces, which nothing else on this card can change. */
export function LocalCopyRemovalMenu(props: LocalCopyRemovalMenuProps) {
	const { memoryId, revision, title } = props;
	const [removing, setRemoving] = useState(false);
	const trigger = useRef<HTMLButtonElement | null>(null);
	// Preparing can change the revision, so asking again about this card needs the one it returned.
	const returned = useRef({ shown: "", revision: "" });
	const remove = async () => {
		setRemoving(true);
		try {
			const { shown, revision: latest } = returned.current;
			const prepared = await prepareLocalCopyRemoval(
				memoryId,
				shown === revision ? latest : revision,
			);
			if (prepared) returned.current = { shown: revision, revision: prepared.revision };
			// The card can be gone by now, for example after switching projects.
			if (!trigger.current) return;
			if (prepared) {
				const confirmed = await confirmRemoval(prepared.memory);
				// The dialog keeps focus until it has closed, and doesn't return it.
				setTimeout(() => trigger.current?.focus(), 0);
				if (!confirmed) return;
				await removeLocalCopy(memoryId, prepared.confirmation);
			}
			await props.onRemoved();
		} catch (error) {
			showGlobalNotice(removalWarning(error), "warning");
			await props.onFailed();
		} finally {
			setRemoving(false);
		}
	};
	return (
		<ActionMenu
			label={`Actions for ${title}`}
			triggerRef={(element) => {
				trigger.current = element;
			}}
			actions={[
				...chooseCopyActions(props.chooseCopy, trigger),
				{
					danger: true,
					disabled: removing,
					label: removing ? "Removing…" : "Remove from this device",
					onSelect: () => void remove(),
				},
			]}
		/>
	);
}
