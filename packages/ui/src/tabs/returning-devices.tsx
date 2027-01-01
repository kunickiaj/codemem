import type { ComponentChildren } from "preact";
import type { ReturningDevice } from "../lib/api/space-access";
import { formatTimestamp } from "../lib/format";
import { Name, NameWithId, nameWithId } from "./name-with-id";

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

/** The start and the end of a key. Anything that isn't a stored key stays whole. */
const shortKey = (key: string) =>
	/^[0-9a-f]{64}$/.test(key) ? `${key.slice(0, 8)}...${key.slice(-8)}` : key;

/** The key that gets access. A new one is never shown in a way that looks like the earlier one. */
function Keys({ device }: { device: ReturningDevice }) {
	const { keyFingerprint: key, earlierKeyFingerprint: earlier } = device;
	const isNew = earlier !== null && earlier !== key;
	const looksAlike = isNew && shortKey(earlier) === shortKey(key);
	const shown = (whole: string) => <code>{looksAlike ? whole : shortKey(whole)}</code>;
	const title = isNew ? "Full keys" : "Full key";
	const label = isNew ? "New key" : "Key";
	const hasMore = !looksAlike && [key, earlier ?? key].some((whole) => shortKey(whole) !== whole);
	return (
		<>
			<p className="small space-access-key">
				{label} {shown(key)}
				{isNew ? <>. Earlier key {shown(earlier)}.</> : null}
				{earlier === null ? ". The key it had before isn't on record." : null}
			</p>
			{hasMore ? (
				<details className="small space-access-key">
					<summary aria-label={`${title}: ${nameWithId(device)}`}>{title}</summary>
					<div>
						{label} <code>{key}</code>
					</div>
					{isNew ? (
						<div>
							Earlier key <code>{earlier}</code>
						</div>
					) : null}
				</details>
			) : null}
		</>
	);
}

export function LostDevice({
	device,
	children,
}: {
	device: ReturningDevice;
	/** A choice about the device, below what is on record. */
	children?: ComponentChildren;
}) {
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
			<Keys device={device} />
			{children}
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
					<LostDevice device={device} key={device.shortId} />
				))}
			</ul>
		</div>
	);
}
