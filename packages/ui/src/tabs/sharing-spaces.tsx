import { useEffect, useState } from "preact/hooks";
import { SpacesPanel, type SpacesPanelState } from "../components/spaces-panel";
import { loadSpacePlacement } from "../lib/api/space-placement";

export function SharingSpaces() {
	const [state, setState] = useState<SpacesPanelState>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		void loadSpacePlacement({ signal: controller.signal }).then(
			(data) => {
				if (!controller.signal.aborted) setState({ status: "ready", data });
			},
			() => {
				if (!controller.signal.aborted) setState({ status: "unavailable" });
			},
		);
		return () => controller.abort();
	}, [attempt]);

	return (
		<SpacesPanel
			onRetry={() => {
				setState({ status: "loading" });
				setAttempt((previous) => previous + 1);
			}}
			state={state}
		/>
	);
}
