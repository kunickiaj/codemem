/** The `sync doctor` lines for groups whose member list couldn't be refreshed. */
import type { StaleGroup } from "@codemem/core";
import { printable } from "./sync-duplicates.js";

const MAX_ERROR_LENGTH = 200;

type Cause = "same_epoch" | "superseded" | "coordinator_status" | "unreachable" | "unknown";

/** Matches the whole stored reason, so that no part of it can reach the text output. */
function causeOf(error: string): { cause: Cause; advice: string } {
	if (error === "Current scope snapshot cannot revive cached revoked membership at the same epoch.")
		return {
			cause: "same_epoch",
			advice:
				"Ask the group's admin to turn the affected device off and on again. That repairs it on a coordinator of 0.53 or newer.",
		};
	if (
		error === "Current scope snapshot superseded by cached membership." ||
		error === "Current scope snapshot conflicts with cached authority or epoch."
	)
		return {
			cause: "superseded",
			advice: "This usually clears on a later refresh. If it stays, report it.",
		};
	const status = /^Coordinator membership snapshot failed \((\d{3})\)$/.exec(error)?.[1];
	if (status)
		return {
			cause: "coordinator_status",
			advice: `The coordinator answered HTTP ${status}. Check the coordinator.`,
		};
	if (
		/^(fetch failed|This operation was aborted|The operation was aborted due to timeout)$/.test(
			error,
		)
	)
		return {
			cause: "unreachable",
			advice: "Check your network and that the coordinator is running.",
		};
	return {
		cause: "unknown",
		advice:
			"The refresh failed with an error codemem doesn't recognise. `codemem sync doctor --json` shows it.",
	};
}

export function staleGroupLines(groups: readonly StaleGroup[]): string[] {
	return groups.map(({ group_id, last_success_at, error }) => {
		const since = last_success_at
			? `It last worked at ${printable(last_success_at)}.`
			: "It has never worked.";
		return `Group ${printable(group_id)}: its member list can't be refreshed, so this device doesn't learn of new members. ${since} ${causeOf(error).advice}`;
	});
}

export function staleGroupsJson(groups: readonly StaleGroup[]) {
	return groups.map(({ group_id, last_success_at, error }) => ({
		group_id,
		last_success_at,
		cause: causeOf(error).cause,
		error: printable(error).slice(0, MAX_ERROR_LENGTH),
	}));
}
