import {
	cannotNoticeRefusals,
	groupsNotSyncedSinceRestored,
	type HiddenMemoryReport,
	hiddenMemoryReport,
	inOneSnapshot,
	type MemoryStore,
	type RefusedGroup,
	readCoordinatorSyncConfig,
	refusedGroups,
	type WithheldSessions,
	withheldSessionReport,
} from "@codemem/core";
import { printable } from "./sync-duplicates.js";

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
	return groups.map(({ group_id, reason, in_settings, answers_again, still_shown_spaces }) => {
		const refused = `The coordinator ${REFUSALS[reason] ?? "refuses this device in"} group ${printable(group_id)}.`;
		const refusal = answers_again
			? `${refused} The group answers this device again, but the coordinator hasn't confirmed all of its access yet.`
			: refused;
		const shown = still_shown_spaces.map(printable).join(", ");
		const memories = shown
			? `Memories in these Spaces are still shown, because this device recorded them under another coordinator address: ${shown}. Memories received from other devices in the group's other Spaces are hidden here.`
			: "Memories received from other devices in its Spaces are hidden here.";
		if (!in_settings) return `${refusal} ${memories}`;
		const spaces = shown ? "one of those other Spaces" : "one of the group's Spaces";
		return `${refusal} ${memories} New memories that would go to ${spaces} are saved in Local only.`;
	});
}

/** One line per group that accepts this device again, while this device hasn't synced since. */
export function restoredGroupLines(groups: readonly string[]): string[] {
	return groups.map(
		(group) =>
			`Group ${printable(group)} accepts this device again, but this device hasn't synced since. Changes and deletions that others made meanwhile can be missing until it syncs.`,
	);
}

/** One line per Space: how many sessions extraction doesn't send, and why. It names no session. */
export function withheldSessionLines(withheld: readonly WithheldSessions[]): string[] {
	return withheld.map(({ space_id, sessions, reason }) => {
		const waiting = sessions === 1 ? "1 session waits" : `${sessions} sessions wait`;
		if (space_id === null)
			return `${waiting}, because a memory used there isn't stored any more or wasn't recorded, so its Space can't be checked`;
		return `${waiting} for access to Space ${printable(space_id)}, because ${why(reason)}`;
	});
}

interface WithheldText extends HiddenMemoryReport {
	sessions: WithheldSessions[];
	groups: RefusedGroup[];
	restoredGroups: string[];
	cannotNoticeRefusals: boolean;
}

/**
 * What this device doesn't show, and what extraction doesn't send. One snapshot, so that no line
 * contradicts another when a refusal is stored or lifted meanwhile.
 */
export function readWithheldText(
	store: MemoryStore,
	config: Record<string, unknown>,
): WithheldText {
	const coordinator = readCoordinatorSyncConfig(config);
	return inOneSnapshot(store.db, () => ({
		...hiddenMemoryReport(store),
		sessions: withheldSessionReport(store),
		groups: refusedGroups(store.db, store.localReader(), coordinator),
		restoredGroups: groupsNotSyncedSinceRestored(store.db),
		cannotNoticeRefusals: cannotNoticeRefusals(coordinator),
	}));
}

export function withheldTextJson({
	hidden,
	unclear,
	sessions,
	groups,
	restoredGroups,
	cannotNoticeRefusals,
}: WithheldText): Record<string, unknown> {
	return {
		refused_groups: groups,
		restored_groups: restoredGroups,
		cannot_notice_refusals: cannotNoticeRefusals,
		hidden_memories: hidden,
		unclear_memories: unclear,
		withheld_sessions: sessions,
	};
}

export function printWithheldText(report: WithheldText): void {
	for (const line of refusedGroupLines(report.groups)) console.log(`- ${line}`);
	for (const line of restoredGroupLines(report.restoredGroups)) console.log(`- ${line}`);
	if (report.cannotNoticeRefusals)
		console.log(
			"- The coordinator's address doesn't start with https://, so this device can't confirm when a group refuses it. Memories received from such a group stay visible.",
		);
	printHiddenMemories(report);
	for (const line of withheldSessionLines(report.sessions)) console.log(`- Not extracted: ${line}`);
}

/** Lists how many stored memories this device doesn't show, by Space ID. It names no memory. */
export function printHiddenMemories({ hidden, unclear }: HiddenMemoryReport): void {
	for (const { space_id, memories, reason } of hidden) {
		console.log(
			`- Hidden memories: ${memories} in Space ${printable(space_id)}, because ${why(reason)}`,
		);
	}
	for (const { space_id, memories } of unclear)
		console.log(
			`- Still shown: ${memories} in Space ${printable(space_id)}. A coordinator refused this device, but it's unclear whether it manages this Space.`,
		);
}
