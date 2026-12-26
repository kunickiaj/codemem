import {
	type HiddenMemoryReport,
	hiddenMemoryReport,
	type MemoryStore,
	type WithheldSessions,
	withheldSessionReport,
} from "@codemem/core";

const REASONS: Record<string, string> = {
	device_disabled: "the coordinator disabled this device",
	device_removed: "the coordinator removed this device",
	device_revoked: "the coordinator blocked this device",
	not_member: "this device is no longer a member",
};

function why(reason: string): string {
	return REASONS[reason] ?? "this device has no confirmed access to the Space";
}

/** One line per Space: how many sessions extraction doesn't send, and why. It names no session. */
export function withheldSessionLines(withheld: readonly WithheldSessions[]): string[] {
	return withheld.map(({ space_id, sessions, reason }) => {
		const waiting = sessions === 1 ? "1 session waits" : `${sessions} sessions wait`;
		if (space_id === null)
			return `${waiting}, because a memory used there isn't stored any more or wasn't recorded, so its Space can't be checked`;
		return `${waiting} for access to Space ${space_id}, because ${why(reason)}`;
	});
}

interface WithheldText extends HiddenMemoryReport {
	sessions: WithheldSessions[];
}

/** What this device doesn't show, and what extraction doesn't send. */
export function readWithheldText(store: MemoryStore): WithheldText {
	return { ...hiddenMemoryReport(store), sessions: withheldSessionReport(store) };
}

export function withheldTextJson({
	hidden,
	unclear,
	sessions,
}: WithheldText): Record<string, unknown> {
	return { hidden_memories: hidden, unclear_memories: unclear, withheld_sessions: sessions };
}

export function printWithheldText(report: WithheldText): void {
	printHiddenMemories(report);
	for (const line of withheldSessionLines(report.sessions)) console.log(`- Not extracted: ${line}`);
}

/** Lists how many stored memories this device doesn't show, by Space ID. It names no memory. */
export function printHiddenMemories({ hidden, unclear }: HiddenMemoryReport): void {
	for (const { space_id, memories, reason } of hidden) {
		console.log(`- Hidden memories: ${memories} in Space ${space_id}, because ${why(reason)}`);
	}
	for (const { space_id, memories } of unclear)
		console.log(
			`- Still shown: ${memories} in Space ${space_id}. A coordinator refused this device, but it's unclear whether it manages this Space.`,
		);
}
