import type { SyncPeerWaiting } from "../lib/state";

type WaitingSpace = SyncPeerWaiting["spaces"][number];

/** The changes from one device that this device can't apply yet, with what they hold up. */
export function DeviceWaitingChanges({ waiting }: { waiting: SyncPeerWaiting | null | undefined }) {
	if (!waiting) return null;
	return (
		<div className="small devices-waiting-changes">
			{waiting.spaces.map((space, index) => (
				<SpaceChanges key={`${space.label}:${index}`} space={space} />
			))}
		</div>
	);
}

function SpaceChanges({ space: { changes, note } }: { space: WaitingSpace }) {
	return (
		<>
			{changes.map((change) => (
				<ChangesForOneCause key={change.message} change={change} />
			))}
			{note ? <p>{note}</p> : null}
		</>
	);
}

function ChangesForOneCause({
	change: { message, titles, count },
}: {
	change: WaitingSpace["changes"][number];
}) {
	const more = count - titles.length;
	return (
		<>
			<p>{message}</p>
			{titles.length > 0 ? (
				<ul>
					{titles.map((title, index) => (
						<li key={`${title}:${index}`}>{title}</li>
					))}
					{more > 0 ? <li>and {more} more</li> : null}
				</ul>
			) : null}
		</>
	);
}
