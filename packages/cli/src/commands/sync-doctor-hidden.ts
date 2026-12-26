import {
	type HiddenMemoryReport,
	hiddenMemoryReport,
	type MemoryStore,
	type RefusedGroup,
	readCoordinatorSyncConfig,
	refusedGroups,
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

const REFUSALS: Record<string, string> = {
	device_disabled: "disabled this device in",
	device_removed: "removed this device from",
	device_revoked: "blocked this device in",
};

/** One line per group that refuses this device: what happened, and what it means here. */
export function refusedGroupLines(groups: readonly RefusedGroup[]): string[] {
	return groups.map(({ group_id, reason, in_settings }) => {
		const refusal = `The coordinator ${REFUSALS[reason] ?? "refuses this device in"} group ${group_id}.`;
		const hidden = "Memories received from other devices in its Spaces are hidden here";
		if (!in_settings) return `${refusal} ${hidden}.`;
		return `${refusal} ${hidden}. New memories that would go to one of the group's Spaces are saved in Local only.`;
	});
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
	groups: RefusedGroup[];
}

/** What this device doesn't show, and what extraction doesn't send. */
export function readWithheldText(
	store: MemoryStore,
	config: Record<string, unknown>,
): WithheldText {
	return {
		...hiddenMemoryReport(store),
		sessions: withheldSessionReport(store),
		groups: refusedGroups(store.db, store.localReader(), readCoordinatorSyncConfig(config)),
	};
}

export function withheldTextJson({
	hidden,
	unclear,
	sessions,
	groups,
}: WithheldText): Record<string, unknown> {
	return {
		refused_groups: groups,
		hidden_memories: hidden,
		unclear_memories: unclear,
		withheld_sessions: sessions,
	};
}

export function printWithheldText(report: WithheldText): void {
	for (const line of refusedGroupLines(report.groups)) console.log(`- ${line}`);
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
