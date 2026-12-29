import { Chip } from "../components/primitives/chip";
import type {
	JoiningDevice,
	PersonToAdd,
	TeamAccessPreview,
	TeamChoice,
} from "../lib/api/team-access";
import type { ManagedTeamState } from "./managed-team-devices";

/* Adding a person to a Team in an adopted group: choosing them, and what joining gives. */

/** Two people can have the same name, and only their IDs tell them apart. */
const sharedNames = (people: readonly PersonToAdd[]) =>
	new Set(
		people.map(({ name }) => name).filter((name, index, names) => names.indexOf(name) !== index),
	);

/** Why a listed person has no button. */
const CANT_ADD = {
	removed: {
		chip: "Removed",
		why: "Removed from this Team. You can't add them again.",
	},
	not_signed_in: {
		chip: "Sign-in required",
		why: "You can add them once they sign in on one of their devices.",
	},
} as const;

function PersonRow({
	person,
	showId,
	state,
}: {
	person: PersonToAdd;
	showId: boolean;
	state: ManagedTeamState;
}) {
	const { identityId, name } = person;
	const action = person.state === "not_recorded" ? "Update this device" : "Add";
	const cant =
		person.state === "removed" || person.state === "not_signed_in" ? CANT_ADD[person.state] : null;
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>{name}</strong>
					{showId ? <code className="small">{identityId}</code> : null}
					{cant ? <span className="small">{cant.why}</span> : null}
					{person.state === "not_recorded" ? (
						<span className="small">Out of date on this device</span>
					) : null}
				</div>
				{cant ? (
					<Chip tone="badge-offline" variant="badge">
						{cant.chip}
					</Chip>
				) : (
					<button
						aria-label={`${action} ${name}`}
						className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
						disabled={state.busy}
						onClick={() => void state.propose([], identityId)}
						type="button"
					>
						{action}
					</button>
				)}
			</div>
		</li>
	);
}

export function PeoplePicker({
	people,
	state,
}: {
	people: readonly PersonToAdd[];
	state: ManagedTeamState;
}) {
	const shared = sharedNames(people);
	return (
		<div className="team-access-review">
			<h3>Add person</h3>
			{people.length === 0 ? (
				<p>Everyone known to this device is already in the Team.</p>
			) : (
				<ul className="recipient-policy-team-devices">
					{people.map((person) => (
						<PersonRow
							key={person.identityId}
							person={person}
							showId={shared.has(person.name)}
							state={state}
						/>
					))}
				</ul>
			)}
			<div className="recipient-policy-team-device-confirm">
				<button
					className="settings-button"
					disabled={state.busy}
					onClick={() => state.setAdding(false)}
					type="button"
				>
					Back
				</button>
			</div>
		</div>
	);
}

const DEVICE_NOTE: Record<JoiningDevice["state"], string> = {
	included: "Included",
	chosen: "Included",
	waiting: "No access through this Team",
	left_out: "Excluded from this Team",
	no_owner: "No access until its owner signs in on it",
};

interface JoiningProps {
	addIdentityId: string;
	/** The person is in the Team already, so nothing here adds them. */
	isJoined?: boolean;
	choices: readonly TeamChoice[];
	person: NonNullable<TeamAccessPreview["person"]>;
	state: ManagedTeamState;
	takesReviewedOnly: boolean;
}

/** A device that waits can be included in the same save, which reviews the change again. */
function JoiningDeviceRow({
	device,
	addIdentityId,
	choices,
	state,
}: Pick<JoiningProps, "addIdentityId" | "choices" | "state"> & { device: JoiningDevice }) {
	const { deviceId, name, shortId, enabled } = device;
	const label = `${name} (${shortId})${enabled ? "" : " · turned off"}`;
	if (device.state !== "waiting" && device.state !== "chosen")
		return (
			<p>
				{label}: {DEVICE_NOTE[device.state]}
			</p>
		);
	const isChosen = device.state === "chosen";
	const others = choices.filter((choice) => choice.deviceId !== deviceId);
	const next = isChosen ? others : [...others, { deviceId, decision: "included" as const }];
	return (
		<label className="space-access-device">
			<input
				checked={isChosen}
				disabled={state.busy}
				onChange={() => void state.propose(next, addIdentityId)}
				type="checkbox"
			/>
			<span>Include {label}</span>
		</label>
	);
}

export function JoiningPerson({ person, takesReviewedOnly, isJoined, ...rest }: JoiningProps) {
	const waits = person.devices.some((device) => device.state === "waiting");
	return (
		<section>
			{isJoined ? null : (
				<p>Removing {person.name} from this Team is permanent. You can't add them again.</p>
			)}
			<h4>{person.name}'s devices</h4>
			{person.devices.length === 0 ? <p>No enrolled devices.</p> : null}
			{person.devices.map((device) => (
				<JoiningDeviceRow device={device} key={device.deviceId} {...rest} />
			))}
			{waits ? (
				<p className="small">Devices you don't include get no access through this Team.</p>
			) : null}
			<p className="small">
				{takesReviewedOnly
					? "Devices they add later get no access until you include them."
					: "Devices that they add later get this Team's access too."}
			</p>
		</section>
	);
}
