/* The access that ends through the Team when a person is removed from it. */
import type { EndedTeamAccess, TeamAccess } from "../lib/api/team-member-removal-team-access";

const PROBLEMS: Record<string, string> = {
	device_refused: "it is removed, blocked or denied",
	device_excluded: "a Team excludes it",
	device_not_reviewed: "a Team hasn't reviewed it",
	device_changed: "its key or owner has changed since it was added",
	device_key_unverified: "its stored key doesn't match",
	device_not_enrolled: "it is no longer enrolled",
	ownership_unverified: "it has no matching ownership record",
	team_choice_changed: "its key or owner has changed since a Team reviewed it",
	team_unavailable: "a Team in the Space can't be read",
};

const why = (problems: readonly string[]) =>
	problems.map((problem) => PROBLEMS[problem] ?? "its access is out of date").join(", ");

const nameOf = ({ displayName, deviceId }: { displayName: string; deviceId: string }) =>
	displayName || `Unnamed device (${deviceId.slice(0, 8)})`;
const spaceOf = ({ label, scopeId }: { label: string; scopeId: string }) => label || scopeId;

function Listed({ items, title }: { items: string[]; title: string }) {
	if (items.length === 0) return null;
	return (
		<>
			<p className="small">{title}</p>
			<ul>
				{items.map((item) => (
					<li key={item}>{item}</li>
				))}
			</ul>
		</>
	);
}

/** How many of the coordinator's count aren't named. A device that may keep access isn't one. */
function unnamed({ ended, lost, spaces }: TeamAccess): number {
	return Math.max(0, ended - lost.length - spaces.flatMap(({ ends }) => ends).length);
}

export function TeamAccessReview({
	access,
	personName,
}: {
	access: TeamAccess;
	personName: string;
}) {
	const { lost, sharedDirectly, spaces } = access;
	const inSpace = (kind: "ends" | "throughOthers") =>
		spaces
			.filter((space) => space[kind].length > 0)
			.map((space) => `${spaceOf(space)}: ${space[kind].map(nameOf).join(", ")}`);
	const more = unnamed(access);
	return (
		<>
			<Listed
				items={inSpace("ends")}
				title="These devices lose access permanently, because only the Team gives it:"
			/>
			<Listed
				items={lost.map((loss) => `${nameOf(loss)} in ${spaceOf(loss)}: ${why(loss.problems)}`)}
				title="These devices lose access permanently, even if you choose Keep direct access. To keep one, fix this before you remove the person:"
			/>
			<Listed
				items={inSpace("throughOthers")}
				title={
					access.otherTeamsKeep
						? "These devices keep access, because another Team gives it:"
						: "These devices may keep access, because the Space is shared with another Team:"
				}
			/>
			{more > 0 ? (
				<p className="small">
					Access also ends permanently in {more} more {more === 1 ? "case" : "cases"}. The
					coordinator doesn't say which. A device that may keep access can be one of them.
				</p>
			) : null}
			<Listed
				items={sharedDirectly.map(spaceOf)}
				title={`These Spaces are also shared with ${personName} directly. This removal doesn't change that:`}
			/>
		</>
	);
}

/** Says which of the devices that the person chose not to remove lost their access anyway. */
export function TeamAccessOutcome({
	ended,
	kept,
	reviewed,
}: {
	ended: EndedTeamAccess | null;
	kept: ReadonlyArray<{ scopeId: string; deviceId: string }>;
	reviewed: TeamAccess;
}) {
	const names = new Map(reviewed.lost.map((loss) => [`${loss.scopeId} ${loss.deviceId}`, loss]));
	if (!ended)
		return (
			<p className="small" role="alert">
				The coordinator didn't say which access the removal ended. Review each Space's access.
			</p>
		);
	const lost = ended.lost.filter((loss) =>
		kept.some((entry) => entry.scopeId === loss.scopeId && entry.deviceId === loss.deviceId),
	);
	return (
		<>
			<p className="small">Access that ended through the Team: {ended.ended}</p>
			{ended.isTruncated ? (
				<p className="small">There may be more. Check each Space's access.</p>
			) : null}
			<Listed
				items={lost.map((loss) => {
					const named = names.get(`${loss.scopeId} ${loss.deviceId}`);
					const device = named ? nameOf(named) : loss.deviceId;
					const space = named ? spaceOf(named) : loss.scopeId;
					return `${device} in ${space}: ${why(loss.problems)}`;
				})}
				title="These devices lost access although you chose Keep direct access:"
			/>
		</>
	);
}
