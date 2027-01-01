import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { shownName } from "../lib/project-names";
import { Name, nameWithId } from "./name-with-id";

interface Person {
	identityId: string;
	name: string;
	shortId?: string;
	unavailable?: string;
}

interface PickerProps {
	people: readonly Person[];
	busy: boolean;
	onPick: (identityId: string) => void;
	onBack: () => void;
	onInvite?: () => void;
	inviteNote?: string;
	emptyNote: string;
	label?: string;
	/** Given where an email address can be invited: what to offer for one. */
	forAddress?: (query: string) => ComponentChildren;
}

const personKey = (name: string) => shownName(name).trim().toLowerCase();

function PersonRow({
	person,
	showId,
	busy,
	onPick,
}: Pick<PickerProps, "busy" | "onPick"> & { person: Person; showId: boolean }) {
	const { identityId, name, shortId = identityId, unavailable } = person;
	const label = showId ? nameWithId({ name, shortId }) : shownName(name);
	return (
		<li className="recipient-policy-team-device">
			<div className="recipient-policy-team-device-summary">
				<div className="recipient-policy-team-device-name">
					<strong>
						<Name name={name} />
					</strong>
					{showId ? <code className="small">{shortId}</code> : null}
					{unavailable ? <span className="small">{unavailable}</span> : null}
				</div>
				{unavailable ? null : (
					<button
						aria-label={`Add ${label}`}
						className="settings-button recipient-policy-sharing-target recipient-policy-sharing-target-24"
						disabled={busy}
						onClick={() => onPick(identityId)}
						type="button"
					>
						Add
					</button>
				)}
			</div>
		</li>
	);
}

export function AddPeoplePicker({
	people,
	busy,
	onPick,
	onBack,
	onInvite,
	inviteNote,
	emptyNote,
	label = "Search by name",
	forAddress,
}: PickerProps) {
	const [query, setQuery] = useState("");
	const search = useRef<HTMLInputElement>(null);
	useEffect(() => search.current?.focus(), []);
	const searchKey = personKey(query);
	const address = forAddress && query.includes("@") ? forAddress(query) : null;
	const matches = people.filter((person) => personKey(person.name).includes(searchKey));
	const counts = new Map<string, number>();
	for (const { name } of people) {
		const key = personKey(name);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return (
		<div className="team-access-review">
			<h3>Add people</h3>
			<label className="field">
				<span>{label}</span>
				<input
					onInput={(event) => setQuery(event.currentTarget.value)}
					ref={search}
					type="search"
					value={query}
				/>
			</label>
			<div aria-live="polite">
				{matches.length === 0 && !address ? (
					<p>
						No matching people. <span className="small">{emptyNote}</span>
					</p>
				) : null}
			</div>
			{matches.length > 0 ? (
				<ul className="recipient-policy-team-devices">
					{matches.map((person) => (
						<PersonRow
							busy={busy}
							key={person.identityId}
							onPick={onPick}
							person={person}
							showId={(counts.get(personKey(person.name)) ?? 0) > 1}
						/>
					))}
				</ul>
			) : null}
			{address}
			{onInvite && inviteNote ? <p className="small">{inviteNote}</p> : null}
			<div className="peer-actions">
				<button className="settings-button" disabled={busy} onClick={onBack} type="button">
					Back
				</button>
				{onInvite ? (
					<button className="settings-button" disabled={busy} onClick={onInvite} type="button">
						Invite a teammate
					</button>
				) : null}
			</div>
		</div>
	);
}
