import type { ReturningDevice } from "../lib/api/space-access";
import { formatTimestamp } from "../lib/format";
import { Name, NameWithId } from "./name-with-id";

/* What a review shows about devices that lost a Space and that the change adds back. */

/** Why it lost access. The same reason twice is shown once. */
function WhyLost({ reasons }: Pick<ReturningDevice, "reasons">) {
	const byText = new Map(
		reasons.map((reason) => [JSON.stringify([reason.text, reason.team?.shortId]), reason]),
	);
	return [...byText].map(([key, { text, team }], index) => (
		<span key={key}>
			{index > 0 ? ", " : ""}
			{text}
			{team ? (
				<>
					{" "}
					(<NameWithId {...team} />)
				</>
			) : null}
		</span>
	));
}

function Keys({ keyFingerprint, earlierKeyFingerprint: earlier }: ReturningDevice) {
	const key = <code>{keyFingerprint}</code>;
	if (earlier === keyFingerprint) return <p className="small">Key {key}</p>;
	if (earlier === null)
		return <p className="small">Key {key}. The key it had before isn't on record.</p>;
	return (
		<p className="small">
			New key {key}. Earlier key <code>{earlier}</code>.
		</p>
	);
}

function Device({ device }: { device: ReturningDevice }) {
	const { person, removal, teamRemovals } = device;
	return (
		<li>
			<div className="space-access-device">
				<span>
					<Name name={device.name} />
				</span>
				<code className="small">{device.shortId}</code>
				{person ? (
					<span className="small">
						<NameWithId {...person} />
					</span>
				) : null}
			</div>
			<p className="small">
				Lost access {formatTimestamp(device.endedAt)}: <WhyLost reasons={device.reasons} />.
			</p>
			{removal ? (
				<p className="small">
					Removed from the group {formatTimestamp(removal.removedAt)}
					{removal.liftedAt ? `, back since ${formatTimestamp(removal.liftedAt)}` : ""}.
				</p>
			) : null}
			{teamRemovals.map((row) => (
				<p className="small" key={`${row.team.shortId} ${row.person.shortId}`}>
					<NameWithId {...row.person} /> was removed from Team <NameWithId {...row.team} />{" "}
					{formatTimestamp(row.removedAt)}, and stays out of it.
				</p>
			))}
			<Keys {...device} />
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
