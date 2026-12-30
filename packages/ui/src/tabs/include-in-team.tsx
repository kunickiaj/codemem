import { useEffect, useRef, useState } from "preact/hooks";
import type { WorkProgress } from "../lib/api/admin-work";
import { SpaceAccessError, type SpaceAccessPreview } from "../lib/api/space-access";
import { useAdminWork } from "./admin-work-progress";
import {
	type ManagedTeamCalls,
	managedTeamCalls,
	messageFor,
	ReviewPanel,
	useManagedTeam,
} from "./managed-team-devices";
import { NameWithId, nameWithId } from "./name-with-id";

/*
 * Including a device in its Team while a change to a Space is under review. It is the Team's own
 * review and save, in the same dialog. The Space's change is reviewed again after it.
 */

export type UnreviewedDevice = SpaceAccessPreview["needsReview"][number];

/** A Team save from here. `isKnown` is false when its answer was lost, so it may have been saved. */
export interface TeamOutcome {
	device: UnreviewedDevice;
	isKnown: boolean;
}

export const outcomeText = ({ device: { team, ...device }, isKnown }: TeamOutcome) =>
	isKnown
		? `You included ${nameWithId(device)} in Team ${nameWithId(team)}.`
		: `Couldn't confirm that ${nameWithId(device)} was included in Team ${nameWithId(team)}. Check the Team on the Sharing tab.`;

interface Props {
	device: UnreviewedDevice;
	/** Called before the Team's save is sent, with what is known of it, and with null once it's passed on. */
	onSaving: (unconfirmed: TeamOutcome | null) => void;
	/** How far the Team's requests are, for the dialog to show. It can close while they wait. */
	onProgress: (progress: WorkProgress | null) => void;
	/** `triedSave`: the Space may need another review, whether or not the Team was saved. */
	onBack: (triedSave: boolean, outcome?: TeamOutcome) => void;
	onIncluded: (outcome: TeamOutcome) => void;
}

/** The Team's calls, with what is known of the last save. */
function useRecordedCalls(device: UnreviewedDevice) {
	const outcome = useRef<TeamOutcome | undefined>(undefined);
	const commit: ManagedTeamCalls["commit"] = async (...change) => {
		outcome.current = { device, isKnown: false };
		try {
			const saved = await managedTeamCalls.commit(...change);
			outcome.current = { device, isKnown: true };
			return saved;
		} catch (cause) {
			if (cause instanceof SpaceAccessError && cause.isRefusal) outcome.current = undefined;
			throw cause;
		}
	};
	// The Space's review comes next and needs nothing of the Team, so a save isn't followed by a read.
	const load: ManagedTeamCalls["load"] = async () => null;
	return { outcome, calls: { ...managedTeamCalls, commit, load } };
}

export function IncludeInTeam({ device, onSaving, onProgress, onBack, onIncluded }: Props) {
	const { deviceId, team } = device;
	const { outcome, calls } = useRecordedCalls(device);
	const state = useManagedTeam(team.teamId, calls);
	const opening = useAdminWork();
	const [loadError, setLoadError] = useState("");
	const [triedSave, setTriedSave] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const { setTeam, propose } = state;
	const progress = opening.progress ?? state.progress;
	useEffect(() => onProgress(progress), [progress]);
	useEffect(() => () => onProgress(null), []);
	useEffect(() => {
		let isCurrent = true;
		heading.current?.focus();
		void opening
			.run((follow) => managedTeamCalls.load(team.teamId, follow))
			.then(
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
	const error = loadError || state.error;
	const back = () => onBack(triedSave, outcome.current);
	/** The dialog stays open from before the request until the outcome is passed on. */
	const save = async () => {
		onSaving({ device, isKnown: false });
		setTriedSave(true);
		await state.save();
		if (outcome.current?.isKnown) onIncluded(outcome.current);
		onSaving(null);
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
				This changes the Team. You then review and save the change to the Space.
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
