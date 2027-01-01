import { useEffect, useRef, useState } from "preact/hooks";
import type { loadRemovableMembers, RemovableMember } from "../lib/api/team-member-removal";

/*
 * Who can be chosen for a removal. This device may have no record of somebody who joined by email,
 * so the dialog also asks for the people whom the coordinator has in the Team.
 */

/** `no_list`: the coordinator keeps no member list, so only this device's records can be shown. */
type Listed = "asking" | "listed" | "no_list" | "failed";

export interface RemovableMembers {
	readonly members: readonly RemovableMember[];
	readonly state: Listed;
	readonly onRetry: () => void;
}

/** The people this device knows come first and keep their names. The coordinator adds the others. */
export function useRemovableMembers(input: {
	readonly isOpen: boolean;
	readonly known: readonly RemovableMember[];
	readonly load: typeof loadRemovableMembers;
	/** Whether the person is the one who uses this device. */
	readonly isOwn: (identityId: string) => boolean;
	readonly teamId: string;
}): RemovableMembers {
	const { isOpen, known, isOwn, teamId } = input;
	const load = useRef(input.load);
	load.current = input.load;
	const [attempt, setAttempt] = useState(0);
	const [state, setState] = useState<Listed>("asking");
	const [people, setPeople] = useState<readonly RemovableMember[]>([]);
	useEffect(() => {
		if (!isOpen) return undefined;
		const asking = new AbortController();
		const { signal } = asking;
		setState("asking");
		setPeople([]);
		const show = (next: Listed, found: readonly RemovableMember[]) => {
			if (signal.aborted) return;
			setPeople(found);
			setState(next);
		};
		load.current({ teamId }, { signal }).then(
			(found) => (found ? show("listed", found) : show("no_list", [])),
			() => show("failed", []),
		);
		return () => asking.abort();
	}, [isOpen, teamId, attempt]);
	const here = new Set(known.map(({ identityId }) => identityId));
	const others = people.filter(({ identityId }) => !here.has(identityId) && !isOwn(identityId));
	return {
		members: [...known, ...others],
		state,
		onRetry: () => setAttempt((count) => count + 1),
	};
}

/** What the list doesn't say: it is still being read, it is empty, or somebody may be missing. */
export function MemberListStatus({ members, state, onRetry }: RemovableMembers) {
	if (state === "asking") return <p role="status">Reading the coordinator's member list…</p>;
	if (state === "failed")
		return (
			<div role="alert">
				<p>
					The coordinator's member list couldn't be read. Members that this device doesn't know are
					missing here.
				</p>
				<button className="settings-button" onClick={onRetry} type="button">
					Try again
				</button>
			</div>
		);
	if (members.length > 0) return null;
	return (
		<p role="status">
			{state === "no_list"
				? "This device has no record of other members in this Team."
				: "This Team has no other members."}
		</p>
	);
}
