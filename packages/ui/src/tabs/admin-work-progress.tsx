import { useEffect, useRef, useState } from "preact/hooks";
import type { Follow, WorkProgress } from "../lib/api/admin-work";

/** What a dialog shows of a change that can wait, and how closing the dialog stops it. */
export function useAdminWork() {
	const [progress, setProgress] = useState<WorkProgress | null>(null);
	const current = useRef<AbortController | null>(null);
	const isGone = useRef(false);
	const end = () => {
		current.current = null;
		setProgress(null);
	};
	const stop = () => {
		current.current?.abort();
		end();
	};
	useEffect(
		() => () => {
			isGone.current = true;
			current.current?.abort();
		},
		[],
	);
	return {
		progress,
		/** The dialog can close now, although the change isn't done. */
		isWaiting: progress?.isWaiting ?? false,
		stop,
		/** Runs one request, and hands it what it needs to be followed and stopped. */
		run: async <T,>(send: (follow: Follow) => Promise<T>): Promise<T> => {
			// A step can end just as the dialog closes. The step after it sends nothing then.
			if (isGone.current) throw new DOMException("The dialog closed", "AbortError");
			const work = new AbortController();
			current.current = work;
			const onProgress = (next: WorkProgress) => {
				if (current.current === work) setProgress(next);
			};
			try {
				return await send({ signal: work.signal, onProgress });
			} finally {
				if (current.current === work) end();
			}
		},
	};
}

export type AdminWorkState = ReturnType<typeof useAdminWork>;

const STEP = { checking: "Spaces checked", removing: "Spaces done" } as const;

export function AdminWorkProgress({ progress }: { progress: WorkProgress | null }) {
	if (!progress) return null;
	const { step, done, total, isWaiting } = progress;
	return (
		<div role="status">
			{isWaiting ? (
				<p>
					The coordinator limits admin requests each minute, counted across all admin devices. This
					continues in about a minute. To stop, close this dialog.
				</p>
			) : null}
			{step && total > 0 ? (
				<p>
					{STEP[step]}: {done} of {total}
				</p>
			) : null}
		</div>
	);
}
