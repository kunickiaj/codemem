/* What the removal of a person asks and reports about their devices' own access to Spaces. */
import type {
	OwnEntries,
	OwnEntriesInSpace,
	OwnEntriesResult,
	OwnEntryDecision,
	OwnEntryDevice,
	SpaceDevice,
} from "../lib/api/team-member-removal-own-entries";

export type Choices = ReadonlyMap<string, OwnEntryDecision["decision"]>;

const choiceKey = ({ scopeId, deviceId }: SpaceDevice) => JSON.stringify([scopeId, deviceId]);

const entriesOf = ({ spaces }: OwnEntries) =>
	spaces.flatMap((space) =>
		space.devices.map((device) => ({ space, device, scopeId: space.scopeId, ...device })),
	);

/**
 * Removing access is the preset only where the Space holds the Team's Projects and no record
 * names another owner. Every other entry waits for the person's choice.
 */
export function presetChoices(entries: OwnEntries | undefined): Choices {
	if (!entries) return new Map();
	return new Map(
		entriesOf(entries)
			.filter(({ space, device }) => space.holdsTeamProjects && device.otherOwners.length === 0)
			.map((entry) => [choiceKey(entry), "take_out" as const]),
	);
}

/** One decision for each entry, or null while a choice is missing. */
export function decisionsFor(
	entries: OwnEntries | undefined,
	choices: Choices,
): OwnEntryDecision[] | null {
	const all = entries ? entriesOf(entries) : [];
	const decided = all.flatMap((entry) => {
		const decision = choices.get(choiceKey(entry));
		return decision ? [{ scopeId: entry.scopeId, deviceId: entry.deviceId, decision }] : [];
	});
	return decided.length === all.length ? decided : null;
}

/** The first characters of an ID, as many as tell it apart from the others shown. */
function shortId(deviceId: string, shown: readonly string[]): string {
	let length = 8;
	const shared = () =>
		shown.some((other) => other !== deviceId && other.startsWith(deviceId.slice(0, length)));
	while (length < deviceId.length && shared()) length += 1;
	return deviceId.slice(0, length);
}

/** A device's name and short ID, for every device that the review mentions. */
function deviceLabels({ spaces, withoutOwner }: OwnEntries): (deviceId: string) => string {
	const names = new Map<string, string>();
	for (const device of [...withoutOwner, ...spaces.flatMap((space) => space.devices)])
		names.set(device.deviceId, device.displayName);
	const others = spaces.flatMap(({ gains, loses, refusedHere }) => [
		...gains,
		...loses,
		...refusedHere,
	]);
	const shown = [...new Set([...names.keys(), ...others])];
	return (deviceId) => `${names.get(deviceId) || "Unnamed device"} (${shortId(deviceId, shown)})`;
}

interface ReviewProps {
	busy: boolean;
	choices: Choices;
	entries: OwnEntries;
	personName: string;
	onChoose: (entry: SpaceDevice, decision: OwnEntryDecision["decision"]) => void;
}

export function OwnEntriesReview(props: ReviewProps) {
	const { entries, personName } = props;
	const label = deviceLabels(entries);
	const teamSpaces = entries.spaces.filter((space) => space.holdsTeamProjects);
	const otherSpaces = entries.spaces.filter((space) => !space.holdsTeamProjects);
	const group = (title: string, spaces: OwnEntriesInSpace[]) =>
		spaces.length === 0 ? null : (
			<>
				<h3>{title}</h3>
				{spaces.map((space) => (
					<SpaceChoices {...props} key={space.scopeId} label={label} space={space} />
				))}
			</>
		);
	return (
		<>
			{group("Spaces with this Team's Projects", teamSpaces)}
			{group("Other Spaces", otherSpaces)}
			{entries.withoutOwner.length > 0 ? (
				<>
					<h3>Devices with no known owner</h3>
					<p className="small">
						This removal doesn't change them. If one belongs to {personName}, change access to its
						Spaces.
					</p>
					<ul>
						{entries.withoutOwner.map((device) => (
							<li key={device.deviceId}>{label(device.deviceId)}</li>
						))}
					</ul>
				</>
			) : null}
			{entries.archivedSpaces.length > 0 ? (
				<p className="small">
					Archived Spaces can't be checked. Review access before reusing them:{" "}
					{entries.archivedSpaces.map((space) => space.label || space.scopeId).join(", ")}
				</p>
			) : null}
		</>
	);
}

type SpaceProps = ReviewProps & { label: (deviceId: string) => string; space: OwnEntriesInSpace };

function SpaceChoices(props: SpaceProps) {
	const { label, space } = props;
	const theirs = new Set(space.devices.map((device) => device.deviceId));
	const alsoLoses = space.loses.filter((deviceId) => !theirs.has(deviceId));
	return (
		<fieldset>
			<legend>{space.label || space.scopeId}</legend>
			{space.devices.map((device) => (
				<DeviceChoice {...props} device={device} key={device.deviceId} />
			))}
			{alsoLoses.length > 0 ? (
				<p className="small">
					Removing all of the access above also removes it for: {alsoLoses.map(label).join(", ")}
				</p>
			) : null}
			{space.gains.length > 0 ? (
				<p className="small">
					Removing all of the access above gives access to: {space.gains.map(label).join(", ")}
				</p>
			) : null}
			{space.refusedHere.length > 0 ? (
				<p className="small">
					This device refuses to give access to {space.refusedHere.map(label).join(", ")}, so access
					to this Space can't be changed here.
				</p>
			) : null}
		</fieldset>
	);
}

function DeviceChoice(props: SpaceProps & { device: OwnEntryDevice }) {
	const { busy, choices, device, label, onChoose, space } = props;
	const entry = { scopeId: space.scopeId, deviceId: device.deviceId };
	const name = label(device.deviceId);
	const radio = (decision: OwnEntryDecision["decision"], text: string) => (
		<label className="form-field form-field--inline">
			<input
				checked={choices.get(choiceKey(entry)) === decision}
				disabled={busy}
				name={`team-removal-${choiceKey(entry)}`}
				onChange={() => onChoose(entry, decision)}
				type="radio"
			/>
			<span>{text}</span>
		</label>
	);
	return (
		<div aria-label={`Access for ${name}`} role="radiogroup">
			<p>{name}</p>
			{device.otherOwners.length > 0 ? (
				<p className="small">
					Also recorded as a device of{" "}
					{device.otherOwners.map((owner) => owner.displayName || owner.identityId).join(", ")}.
				</p>
			) : null}
			{radio("take_out", "Remove access")}
			{radio("keep", "Keep access")}
		</div>
	);
}

export function choose(
	choices: Choices,
	entry: SpaceDevice,
	decision: OwnEntryDecision["decision"],
): Choices {
	return new Map(choices).set(choiceKey(entry), decision);
}

const PROBLEMS: Record<string, string> = {
	audience_plan_changed: "the change would now affect more devices than you reviewed",
	audience_revision_conflict: "someone else changed the Space",
	coordinator_unavailable: "the coordinator didn't respond",
	outcome_unknown: "the coordinator didn't respond",
	device_owner_changed: "the device may have a new owner",
	device_refused_here: "this device refuses another device that would get access",
};

/** What the removal left in place, with names from the review. */
export function OwnEntriesOutcome({
	result,
	reviewed,
}: {
	result: OwnEntriesResult;
	reviewed: OwnEntries;
}) {
	const label = deviceLabels(reviewed);
	const spaces = new Map(reviewed.spaces.map((space) => [space.scopeId, space.label]));
	const where = ({ deviceId, scopeId }: SpaceDevice) =>
		`${label(deviceId)} in ${spaces.get(scopeId) || scopeId}`;
	return (
		<>
			{result.checked ? null : (
				<p className="small" role="alert">
					The Spaces couldn't be read again to check the remaining access.
				</p>
			)}
			{result.remaining.length > 0 ? (
				<div role="alert">
					<p className="small">May still have access:</p>
					<ul>
						{result.remaining.map((entry) => (
							<li key={choiceKey(entry)}>
								{where(entry)}
								{entry.problem ? `: ${PROBLEMS[entry.problem] ?? "the change failed"}` : null}
							</li>
						))}
					</ul>
				</div>
			) : null}
			{result.kept.length > 0 ? (
				<>
					<p className="small">Access you kept:</p>
					<ul>
						{result.kept.map((entry) => (
							<li key={choiceKey(entry)}>{where(entry)}</li>
						))}
					</ul>
				</>
			) : null}
		</>
	);
}
