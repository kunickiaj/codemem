import { useState } from "preact/hooks";
import type {
	JoiningDevice,
	PersonToAdd,
	TeamAccessPreview,
	TeamChoice,
} from "../lib/api/team-access";
import type { TeamInvitation } from "../lib/api/team-invitations";
import { AddPeoplePicker } from "./add-people-picker";
import type { ManagedTeamState } from "./managed-team-devices";
import { teamInvitationCalls, useInvitations } from "./team-email-invitations";
import { TeamInvitationApproval } from "./team-invitation-approval";
import { InviteAddress } from "./team-invite-address";

/* Adding a person to a Team in an adopted group: choosing them, and what joining gives. */

const CANT_ADD = {
	removed:
		"Permanently removed from this Team. They can rejoin as a new person with a new invitation.",
	not_signed_in: "You can add them once they sign in on one of their devices.",
} as const;

export function PeoplePicker({
	people,
	state,
	onBack,
	onInvite,
}: {
	people: readonly PersonToAdd[];
	state: ManagedTeamState;
	onBack: () => void;
	/** The older way to invite, offered where email invitations aren't available. */
	onInvite?: () => void;
}) {
	const invitations = useInvitations(state.teamId, teamInvitationCalls);
	const [reviewing, setReviewing] = useState<TeamInvitation | null>(null);
	const { list, loadError } = invitations;
	const byEmail = list?.canInvite === true;
	// Unknown while the invitations are being read, so neither way is offered yet.
	const isKnown = list !== undefined || loadError !== "";
	if (reviewing) {
		const back = () => {
			setReviewing(null);
			void invitations.load();
		};
		const shown = { calls: teamInvitationCalls, item: reviewing, teamId: state.teamId };
		return <TeamInvitationApproval {...shown} onAdded={state.reload} onBack={back} />;
	}
	return (
		<AddPeoplePicker
			busy={state.busy}
			emptyNote="People already in this Team aren't listed."
			forAddress={
				byEmail
					? (query) => <InviteAddress onReview={setReviewing} query={query} state={invitations} />
					: undefined
			}
			label={byEmail ? "Name or email address" : "Name"}
			onBack={onBack}
			onInvite={isKnown && !byEmail ? onInvite : undefined}
			onPick={(identityId) => void state.propose([], identityId)}
			people={people.map((person) => ({
				...person,
				unavailable: person.state === "can_add" ? undefined : CANT_ADD[person.state],
			}))}
		/>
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
				Removing {person.name} from this Team is permanent. They can rejoin as a new person with a
				new invitation.
			</p>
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
					: "Devices they add later also get this Team's access."}
			</p>
		</section>
	);
}
