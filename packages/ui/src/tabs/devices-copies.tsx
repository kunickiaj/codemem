/* Copies of memories in Devices: which memories need a choice, and which copies aren't used here. */

import { createContext } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
	type DeviceCopies,
	loadDeviceCopies,
	type SetAsideCopy,
	showCopy,
} from "../lib/api/copy-choice";
import { formatDate } from "../lib/format";
import { openCopyChoiceDialog } from "./copy-choice/copy-choice-dialog";
import { shownText, spaceOf, titleOf } from "./copy-choice/copy-choice-text";
import { restartFeedOnNextLoad } from "./feed";

export interface DeviceCopiesApi {
	load: typeof loadDeviceCopies;
	show: typeof showCopy;
	choose: typeof openCopyChoiceDialog;
}

const defaultApi: DeviceCopiesApi = {
	load: loadDeviceCopies,
	show: showCopy,
	choose: openCopyChoiceDialog,
};

interface LoadedCopies {
	api: DeviceCopiesApi;
	copies: DeviceCopies | null;
	/** Reads the copies again, and the rest of Devices with them. */
	refresh: () => Promise<void>;
}

const Copies = createContext<LoadedCopies | null>(null);
export const DeviceCopiesProvider = Copies.Provider;

/** Reads the copies whenever Devices reloads. Without a revision, nothing is read. */
export function useDeviceCopies({
	api = defaultApi,
	onChanged,
	revision,
}: {
	api?: DeviceCopiesApi;
	onChanged?: () => unknown;
	revision: number | undefined;
}): LoadedCopies {
	const [copies, setCopies] = useState<DeviceCopies | null>(null);
	const latest = useRef(0);
	async function load(signal?: AbortSignal) {
		const read = ++latest.current;
		// A read that fails keeps what was shown. The rest of Devices says when the Viewer is gone.
		const next = await api.load(signal).catch(() => null);
		if (next && read === latest.current && !signal?.aborted) setCopies(next);
	}
	useEffect(() => {
		if (revision === undefined) return;
		const controller = new AbortController();
		void load(controller.signal);
		return () => controller.abort();
	}, [api, revision]);
	const refresh = async () => {
		restartFeedOnNextLoad();
		await load();
		await onChanged?.();
	};
	return { api, copies, refresh };
}

const choicesFor = (copies: DeviceCopies | null | undefined, peerId: string) =>
	copies?.devices.find(({ peer_device_id }) => peer_device_id === peerId);

/** The titles that already stand beside a button for this device, so nothing else repeats them. */
export function useTitlesWithButton(peerId: string): ReadonlySet<string> {
	const copies = useContext(Copies)?.copies;
	const choices = copies?.can_choose ? choicesFor(copies, peerId)?.choices : undefined;
	return new Set(choices?.map(({ title }) => title));
}

const focusHeading = () => document.getElementById("devices-heading")?.focus();

/** The memories that one device's changes wait for, or were left out for, each with its button. */
export function DeviceCopyChoices({ peerId }: { peerId: string }) {
	const loaded = useContext(Copies);
	const list = useRef<HTMLDivElement>(null);
	const chosenWith = useRef<HTMLElement | null>(null);
	const restoreFocus = (button: HTMLElement) => {
		const target = [button, list.current].find((element) => element?.isConnected);
		if (target) target.focus();
		else focusHeading();
	};
	// A memory that needs no choice any more is drawn without its button, and the list may go too.
	useLayoutEffect(() => {
		const button = chosenWith.current;
		if (!button || button.isConnected) return;
		chosenWith.current = null;
		if (document.activeElement === document.body) restoreFocus(button);
	});
	const ofPeer = choicesFor(loaded?.copies, peerId);
	if (!loaded || !ofPeer) return null;
	if (!loaded.copies?.can_choose) return <ChooseByCommand />;
	const choose = async (memoryId: number, button: HTMLElement) => {
		if (!(await loaded.api.choose(memoryId, () => restoreFocus(button)))) return;
		chosenWith.current = button;
		await loaded.refresh();
	};
	return (
		<div className="small devices-copy-choices" ref={list} tabIndex={-1}>
			<ul aria-label="Memories with more than one copy">
				{ofPeer.choices.map(({ memory_id, title }) => (
					<li key={memory_id}>
						<bdi>{shownText(title)}</bdi>
						<button
							aria-label={`Choose a copy of ${shownText(title)}`}
							className="settings-button"
							onClick={(event) => void choose(memory_id, event.currentTarget)}
							type="button"
						>
							Choose a copy…
						</button>
					</li>
				))}
			</ul>
			{ofPeer.more ? (
				<p>More memories need a choice. They appear here after you choose a copy for these.</p>
			) : null}
		</div>
	);
}

function ChooseByCommand() {
	return (
		<p className="small">
			To see the copies, run <code>codemem sync duplicates --all-spaces</code> on the computer that
			runs this Viewer. To use only one of them, run{" "}
			<code>codemem sync duplicates use &lt;id&gt;</code>.
		</p>
	);
}

function NotUsedRow({
	busy,
	copy,
	onShow,
}: {
	busy: boolean;
	copy: SetAsideCopy;
	onShow: (copy: SetAsideCopy) => void;
}) {
	return (
		<li className="devices-join-request">
			<div className="devices-join-request-identity">
				<strong>
					<bdi>{titleOf(copy)}</bdi>
				</strong>
				<span className="small">
					<bdi>{spaceOf(copy)}</bdi>. Not used since {formatDate(copy.set_aside_at)}.
				</span>
				{copy.only_one_left ? (
					<span className="small">
						No other copy is in use, so this device doesn't show the memory at all.
					</span>
				) : null}
				{copy.newer_than_used ? (
					<span className="small">It has a newer text than the copy in use.</span>
				) : null}
			</div>
			<div className="devices-join-request-actions">
				<button
					aria-label={`Show again: ${titleOf(copy)}`}
					className="settings-button"
					disabled={busy}
					onClick={() => onShow(copy)}
					type="button"
				>
					Show again
				</button>
			</div>
		</li>
	);
}

function useShowAgain(loaded: LoadedCopies | null) {
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const status = useRef<HTMLParagraphElement>(null);
	async function show(copy: SetAsideCopy) {
		if (busy || !loaded) return;
		setBusy(true);
		try {
			const { newer_copy } = await loaded.api.show(copy.id);
			const newer = newer_copy === null ? "" : " Another copy has a newer text.";
			setMessage(`"${titleOf(copy)}" is shown on this device again.${newer}`);
		} catch (error) {
			setMessage(error instanceof Error ? error.message : "The copy isn't shown yet. Try again.");
		} finally {
			setBusy(false);
			// The row is gone after the next read, so its button can't keep the focus.
			status.current?.focus();
		}
		await loaded.refresh();
	}
	return { busy, message, show, status };
}

/** Nothing once the last copy is shown again, when only the message about it is left. */
function NotUsedList({
	busy,
	copies,
	onShow,
}: {
	busy: boolean;
	copies: readonly SetAsideCopy[];
	onShow: (copy: SetAsideCopy) => void;
}) {
	if (copies.length === 0) return null;
	return (
		<ul className="devices-join-requests-list">
			{copies.map((copy) => (
				<NotUsedRow busy={busy} copy={copy} key={copy.id} onShow={onShow} />
			))}
		</ul>
	);
}

function MoreNotUsed({ count }: { count: number }) {
	if (count <= 0) return null;
	return (
		<p>
			{count === 1 ? "1 more copy isn't" : `${count} more copies aren't`} listed here. To see all of
			them, run <code>codemem sync duplicates --set-aside</code>.
		</p>
	);
}

/**
 * The latest copies that the person doesn't use on this device. Shows nothing without any. A Viewer
 * that other computers can reach gets none, because its Feed doesn't show them either.
 */
export function CopiesNotUsed() {
	const loaded = useContext(Copies);
	const { busy, message, show, status } = useShowAgain(loaded);
	const { copies = [], total = 0 } = loaded?.copies?.not_used ?? {};
	if (copies.length === 0 && !message) return null;
	return (
		<section aria-labelledby="devices-copies-heading" className="devices-join-requests">
			<h3 id="devices-copies-heading">Copies not used on this device</h3>
			{copies.length > 0 ? (
				<p>
					You chose another copy of each of these memories. The copies below are kept and still
					sync.
				</p>
			) : null}
			<p
				aria-live="polite"
				className="devices-join-requests-status"
				ref={status}
				role="status"
				tabIndex={-1}
			>
				{message}
			</p>
			<NotUsedList busy={busy} copies={copies} onShow={(copy) => void show(copy)} />
			<MoreNotUsed count={total - copies.length} />
		</section>
	);
}
