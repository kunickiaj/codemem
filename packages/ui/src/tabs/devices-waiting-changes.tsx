import type { SyncPeerWaiting } from "../lib/state";
import { useTitlesWithButton } from "./devices-copies";

type WaitingSpace = SyncPeerWaiting["spaces"][number];

/** The changes from one device that this device can't apply yet, with what they hold up. */
export function DeviceWaitingChanges({
	peerId,
	waiting,
}: {
	peerId: string;
	waiting: SyncPeerWaiting | null | undefined;
}) {
	const titlesBelow = useTitlesWithButton(peerId);
	if (!waiting) return null;
	return (
		<div className="small devices-waiting-changes">
			{waiting.spaces.map((space, index) => (
				<SpaceChanges key={`${space.label}:${index}`} space={space} titlesBelow={titlesBelow} />
			))}
		</div>
	);
}

function SpaceChanges({
	space: { changes, note },
	titlesBelow,
}: {
	space: WaitingSpace;
	titlesBelow: ReadonlySet<string>;
}) {
	return (
		<>
			{changes.map((change) => (
				<ChangesForOneCause key={change.message} change={change} titlesBelow={titlesBelow} />
			))}
			{note ? <p>{note}</p> : null}
		</>
	);
}

function ChangesForOneCause({
	change: { message, titles, count },
	titlesBelow,
}: {
	titlesBelow: ReadonlySet<string>;
	change: WaitingSpace["changes"][number];
}) {
	const listed = titles.filter((title) => !titlesBelow.has(title));
	return (
		<>
			<p>{message}</p>
			<Titles more={count - titles.length} titles={listed} />
		</>
	);
}

function Titles({ more, titles }: { more: number; titles: readonly string[] }) {
	if (titles.length === 0) return null;
	return (
		<ul>
			{titles.map((title, index) => (
				<li key={`${title}:${index}`}>{title}</li>
			))}
			{more > 0 ? <li>and {more} more</li> : null}
		</ul>
	);
}
