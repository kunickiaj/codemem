import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
	SpacesPanel,
	type SpacesPanelData,
	type SpacesPanelState,
} from "../components/spaces-panel";
import { loadManagedSpaces, type ManagedSpace } from "../lib/api/space-access";
import { loadSpacePlacement } from "../lib/api/space-placement";
import { ShareSpacesDialog } from "./share-spaces-dialog";
import { SpaceAccessDialog } from "./space-access-dialog";
import { spaceInvitationCalls } from "./space-invitation-approval";

/** The list counts the memories of every Space, which takes a while in a large store. */
const PLACEMENT_MAX_AGE_MS = 30_000;

type ReadState<T> = { value: T | null; failed: boolean };

/**
 * Reads when the page first shows, and again with its refreshes once the value is older than
 * `maxAgeMs`. A failed read keeps the last value, and the next refresh tries again. A refresh leaves a read that is still running alone. Otherwise a
 * read slower than the time between two refreshes would never finish.
 */
function usePageRead<T>(
	load: (signal: AbortSignal) => Promise<T>,
	{ revision, maxAgeMs }: { revision: number | undefined; maxAgeMs: number },
) {
	const [state, setState] = useState<ReadState<T>>({ value: null, failed: false });
	const running = useRef<AbortController | null>(null);
	const loadedAt = useRef(Number.NEGATIVE_INFINITY);
	const read = useCallback(() => {
		running.current?.abort();
		const controller = new AbortController();
		running.current = controller;
		void load(controller.signal).then(
			(value) => {
				if (controller.signal.aborted) return;
				running.current = null;
				loadedAt.current = Date.now();
				setState({ value, failed: false });
			},
			() => {
				if (controller.signal.aborted) return;
				running.current = null;
				setState(({ value }) => ({ value, failed: true }));
			},
		);
	}, [load]);
	// `revision` isn't used inside. A new one is what asks for a read.
	useEffect(() => {
		if (running.current || Date.now() - loadedAt.current < maxAgeMs) return;
		read();
	}, [maxAgeMs, read, revision]);
	useEffect(() => () => running.current?.abort(), []);
	const retry = () => {
		setState(({ value }) => ({ value, failed: false }));
		read();
	};
	return { ...state, read, retry };
}

const readPlacement = (signal: AbortSignal) => loadSpacePlacement({ signal });

function panelState({ value, failed }: ReadState<SpacesPanelData>): SpacesPanelState {
	if (value) return { status: "ready", data: value };
	return { status: failed ? "unavailable" : "loading" };
}

/** `refreshRevision` changes with each refresh of the page. */
export function SharingSpaces({
	onInvite,
	refreshRevision,
}: {
	onInvite?: () => void;
	refreshRevision?: number;
}) {
	const placement = usePageRead(readPlacement, {
		revision: refreshRevision,
		maxAgeMs: PLACEMENT_MAX_AGE_MS,
	});
	// This list comes from the coordinator, so refreshes read it only until it has loaded.
	const managed = usePageRead(loadManagedSpaces, {
		revision: refreshRevision,
		maxAgeMs: Number.POSITIVE_INFINITY,
	});
	/** The Space whose access changes, or `several` while Spaces are shared with a Team. */
	const [editing, setEditing] = useState<ManagedSpace | "several" | null>(null);
	// The dialog has no trigger of its own to hand focus back to.
	const opener = useRef<HTMLElement | null>(null);
	const open = (space: ManagedSpace | "several") => {
		opener.current = document.activeElement as HTMLElement | null;
		setEditing(space);
	};
	const close = () => {
		setEditing(null);
		setTimeout(() => opener.current?.focus(), 0);
	};
	const spaces = managed.value ?? [];
	const reload = () => {
		placement.read();
		managed.read();
	};
	const invite =
		onInvite &&
		(() => {
			close();
			onInvite();
		});
	return (
		<>
			<SpacesPanel
				access={{
					spaces,
					onChange: open,
					onShareSeveral: spaces.length > 1 ? () => open("several") : undefined,
				}}
				onRetry={() => {
					placement.retry();
					managed.retry();
				}}
				state={panelState(placement)}
			/>
			{editing === "several" ? (
				<ShareSpacesDialog onClose={close} onSaved={reload} spaces={spaces} />
			) : null}
			{editing && editing !== "several" ? (
				<SpaceAccessDialog
					emailInvitations={spaceInvitationCalls}
					onClose={close}
					onInvite={invite}
					onSaved={reload}
					target={editing}
				/>
			) : null}
		</>
	);
}
