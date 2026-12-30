import { useEffect, useRef, useState } from "preact/hooks";
import type { Follow, WorkProgress } from "../lib/api/admin-work";

/** What a dialog shows of a change that can wait, and how closing the dialog stops it. */
export function useAdminWork() {
	const [progress, setProgress] = useState<WorkProgress | null>(null);
	const current = useRef<AbortController | null>(null);
	const end = () => {
		current.current = null;
		setProgress(null);
	};
	const stop = () => {
		current.current?.abort();
		end();
	};
	useEffect(() => () => current.current?.abort(), []);
	return {
		progress,
		/** The dialog can close now, although the change isn't done. */
		isWaiting: progress?.isWaiting ?? false,
		stop,
		/** Runs one request, and hands it what it needs to be followed and stopped. */
		run: async <T,>(send: (follow: Follow) => Promise<T>): Promise<T> => {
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
					The coordinator limits how many requests a device can send in a minute. This continues in
					about a minute. To stop, close this dialog.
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
