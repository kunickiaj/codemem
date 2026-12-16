import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { createReadDeadline, waitForAbort } from "../lib/read-request";

export function useLearningRequest(onFailure: (error: unknown) => string) {
	const [message, notify] = useState("");
	const [busy, setBusy] = useState(false);
	const pending = useRef<ReturnType<typeof createReadDeadline> | null>(null);
	useLayoutEffect(
		() => () => {
			pending.current?.abort();
			pending.current = null;
		},
		[],
	);
	async function run(work: (signal: AbortSignal) => Promise<() => void>) {
		if (pending.current) return;
		const request = createReadDeadline();
		pending.current = request;
		notify("");
		setBusy(true);
		try {
			const apply = await waitForAbort(work(request.signal), request.signal);
			request.signal.throwIfAborted();
			if (pending.current === request) apply();
		} catch (error) {
			if (pending.current === request) {
				notify(onFailure(error));
			}
		} finally {
			request.dispose();
			if (pending.current === request) {
				pending.current = null;
				setBusy(false);
			}
		}
	}
	return { busy, run, message, notify };
}
