import { useEffect, useState } from "preact/hooks";
import { SpacesPanel, type SpacesPanelState } from "../components/spaces-panel";
import { loadManagedSpaces, type ManagedSpace } from "../lib/api/space-access";
import { loadSpacePlacement } from "../lib/api/space-placement";
import { SpaceAccessDialog } from "./space-access-dialog";

export function SharingSpaces() {
	const [state, setState] = useState<SpacesPanelState>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	const [managed, setManaged] = useState<ManagedSpace[]>([]);
	const [editing, setEditing] = useState<ManagedSpace | null>(null);
	useEffect(() => {
		const read = new AbortController();
		void loadManagedSpaces(read.signal).then((spaces) => {
			if (!read.signal.aborted) setManaged(spaces);
		});
		return () => read.abort();
	}, [attempt]);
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

	const reload = () => setAttempt((previous) => previous + 1);
	return (
		<>
			<SpacesPanel
				access={{ spaces: managed, onChange: setEditing }}
				onRetry={() => {
					setState({ status: "loading" });
					reload();
				}}
				state={state}
			/>
			{editing ? (
				<SpaceAccessDialog onClose={() => setEditing(null)} onSaved={reload} target={editing} />
			) : null}
		</>
	);
}
