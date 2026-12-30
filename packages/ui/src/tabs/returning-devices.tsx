import type { DeviceLabel, ReturningDevice } from "../lib/api/space-access";
import { formatTimestamp } from "../lib/format";

/* What a review shows about devices that lost a Space and that the change adds back. */

const withId = ({ name, shortId }: DeviceLabel) => `${name} (${shortId})`;

const KEY: Record<ReturningDevice["key"], string | null> = {
	new: "It has a new key since then.",
	same: null,
	unknown: "Its earlier key isn't on record.",
};

const whyLost = ({ reasons }: ReturningDevice) =>
	[...new Set(reasons.map(({ text, team }) => (team ? `${text} (${withId(team)})` : text)))].join(
		", ",
	);

function Device({ device }: { device: ReturningDevice }) {
	const { person, removal, teamRemovals } = device;
	return (
		<li>
			<div className="space-access-device">
				<span>{device.name}</span>
				<code className="small">{device.shortId}</code>
				{person ? <span className="small">{withId(person)}</span> : null}
			</div>
			<p className="small">
				Lost access {formatTimestamp(device.endedAt)}: {whyLost(device)}.
			</p>
			{removal ? (
				<p className="small">
					Removed from the group {formatTimestamp(removal.removedAt)}
					{removal.liftedAt ? `, back since ${formatTimestamp(removal.liftedAt)}` : ""}.
				</p>
			) : null}
			{teamRemovals.map((row) => (
				<p className="small" key={`${row.team.shortId} ${row.person.shortId}`}>
					{withId(row.person)} was removed from Team {withId(row.team)}{" "}
					{formatTimestamp(row.removedAt)}, and stays out of it.
				</p>
			))}
			{KEY[device.key] ? <p className="small">{KEY[device.key]}</p> : null}
		</li>
	);
}

export function ReturningDevices({ devices }: { devices: readonly ReturningDevice[] }) {
	if (devices.length === 0) return null;
	return (
		<div>
			<strong>Gets access again</strong>
			<p className="small">They get the whole Space, including earlier memories.</p>
			<ul>
				{devices.map((device) => (
					<Device device={device} key={device.shortId} />
				))}
			</ul>
		</div>
	);
}
