import { useEffect, useRef, useState } from "preact/hooks";
import type { SpaceAccessPreview } from "../lib/api/space-access";
import { managedTeamCalls, messageFor, ReviewPanel, useManagedTeam } from "./managed-team-devices";
import { NameWithId } from "./name-with-id";

/*
 * Including a device in its Team while a change to a Space is under review. It is the Team's own
 * review and save, in the same dialog. The Space's change is reviewed again after it.
 */

export type UnreviewedDevice = SpaceAccessPreview["needsReview"][number];

interface Props {
	device: UnreviewedDevice;
	/** Whether the Team is being saved, so that the dialog stays open for the result. */
	onSaving: (saving: boolean) => void;
	/** `mayHaveSaved`: a save was tried, and it isn't known whether it was saved. */
	onBack: (mayHaveSaved: boolean) => void;
	onIncluded: () => void;
}

export function IncludeInTeam({ device, onSaving, onBack, onIncluded }: Props) {
	const { deviceId, team } = device;
	const state = useManagedTeam(team.teamId, managedTeamCalls);
	const [loadError, setLoadError] = useState("");
	const [triedSave, setTriedSave] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const { setTeam, propose } = state;
	useEffect(() => {
		let isCurrent = true;
		heading.current?.focus();
		void managedTeamCalls.load(team.teamId).then(
			(loaded) => {
				if (!isCurrent) return;
				setTeam(loaded);
				if (loaded) void propose([{ deviceId, decision: "included" }]);
				else setLoadError("The coordinator doesn't manage this Team.");
			},
			(cause) => {
				if (isCurrent) setLoadError(messageFor(cause));
			},
		);
		return () => {
			isCurrent = false;
		};
		// Opening it starts one review. The device and its Team don't change while it is open.
	}, []);
	useEffect(() => onSaving(state.saving), [state.saving]);
	const isSaved = state.status !== "" && !state.busy;
	useEffect(() => {
		if (isSaved) onIncluded();
	}, [isSaved]);

	const error = loadError || state.error;
	const back = () => onBack(triedSave);
	const save = () => {
		setTriedSave(true);
		return state.save();
	};
	/** The panel goes back by closing its review, which here leads to the Space's review. */
	const setReview: typeof state.setReview = (next) =>
		next === null ? back() : state.setReview(next);
	const { review, team: loaded } = state;
	return (
		<>
			<h3 ref={heading} tabIndex={-1}>
				Team <NameWithId {...team} />
			</h3>
			<p className="small">
				This changes the Team. The change to the Space isn't saved until you review it again.
			</p>
			{review && loaded ? (
				<ReviewPanel
					review={review}
					saveText="Include in Team"
					state={{ ...state, save, setReview }}
					team={loaded}
				/>
			) : null}
			{error ? <p role="alert">{error}</p> : null}
			{review || error ? null : <p role="status">{triedSave ? "Saving…" : "Reviewing…"}</p>}
			{error && !review ? (
				<button className="settings-button" onClick={back} type="button">
					Back
				</button>
			) : null}
		</>
	);
}
