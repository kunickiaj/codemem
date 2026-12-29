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
		why: "Removed from this Team. A removed person can't be added again.",
	},
	not_signed_in: {
		chip: "Not yet",
		why: "Can't be added until their owner signs in on one of their devices.",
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
	const action = person.state === "not_recorded" ? "Record on this device" : "Add";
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
						<span className="small">In the Team, but not recorded on this device.</span>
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
				<p>Everyone this device knows is already in the Team.</p>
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
	waiting: "Gets nothing through this Team",
	left_out: "Left out of this Team",
	no_owner: "Gets nothing until its owner signs in on it",
};

interface JoiningProps {
	addIdentityId: string;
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

export function JoiningPerson({ person, takesReviewedOnly, ...rest }: JoiningProps) {
	const waits = person.devices.some((device) => device.state === "waiting");
	return (
		<section>
			<p>
				{person.name} can leave this Team only through a recorded removal, and can't be added again
				after one.
			</p>
			<h4>{person.name}'s devices</h4>
			{person.devices.length === 0 ? <p>No enrolled devices.</p> : null}
			{person.devices.map((device) => (
				<JoiningDeviceRow device={device} key={device.deviceId} {...rest} />
			))}
			{waits ? (
				<p className="small">A device that you don't include gets nothing through this Team.</p>
			) : null}
			<p className="small">
				{takesReviewedOnly
					? "Devices that they add later wait until you include them."
					: "Devices that they add later get this Team's access too."}
			</p>
		</section>
	);
}
