/** The `sync doctor` lines for Projects whose new memories stay on this device. */
import { KEPT_LOCAL_WINDOW_DAYS, type ProjectKeptLocal } from "@codemem/core";
import { printable } from "./sync-duplicates.js";

function reasonText(item: ProjectKeptLocal): string {
	switch (item.reason) {
		case "no_record":
			return "This device has no Project record for it.";
		case "groups_disagree":
			return "Your groups record it in different Spaces.";
		case "no_access":
			return "Its record names a Space this device isn't in.";
		case "folder_name":
			return "Its name comes from a folder, so its record doesn't apply.";
		case "remote_not_approved":
			return `Its record doesn't approve the remote ${item.remote ?? "of this checkout"}.`;
	}
}

/** What to do about a name from a folder. A record can't file it, whoever writes it. */
const confirmName = (project: string) =>
	`set CODEMEM_PROJECT to "${project}" where you work on it.`;

function stepLines(item: ProjectKeptLocal): string[] {
	if (item.reason === "groups_disagree") return ["An admin files it in one Space in every group."];
	if (item.reason === "no_access") return ["An admin gives this device access to that Space."];
	if (item.reason === "folder_name") return [`To share it, ${confirmName(item.project_name)}`];
	if (item.reason === "remote_not_approved")
		return ["An admin approves that remote in Projects, under Choose Space."];
	const steps = ["An admin chooses its Space in Projects."];
	if (item.command)
		steps.push(
			`If \`codemem coordinator project list\` shows no record for it, the admin can run: ${item.command}`,
		);
	if (item.name_source === "folder")
		steps.push(`Its name comes from a folder, so also ${confirmName(item.project_name)}`);
	return steps;
}

function projectLines(item: ProjectKeptLocal): string[] {
	const count = item.memories === 1 ? "1 memory" : `${item.memories} memories`;
	return [
		`  ${item.project_name}: ${count} in the last ${KEPT_LOCAL_WINDOW_DAYS} days, newest ${item.newest_at}. ${reasonText(item)}`,
		...stepLines(item).map((step) => `    ${step}`),
	];
}

export function keptLocalLines(items: readonly ProjectKeptLocal[]): string[] {
	if (items.length === 0) return [];
	const projects = items.length === 1 ? "1 Project" : `${items.length} Projects`;
	return [
		`- New memories of ${projects} stay on this device only, so other devices don't get them.`,
		// A Project's name is free text, so nothing in it may move the cursor or add a line.
		...items.flatMap(projectLines).map(printable),
	];
}

export function printKeptLocal(
	items: readonly ProjectKeptLocal[],
	{ db, dbPath, config }: { db?: string; dbPath?: string; config?: string },
): void {
	for (const line of keptLocalLines(items)) console.log(line);
	const given = [...(db || dbPath ? ["--db-path"] : []), ...(config ? ["--config"] : [])];
	if (given.length > 0 && items.some(({ command }) => command !== null))
		console.log(
			`  On this device, run these commands with the same ${given.join(" and ")} as this one.`,
		);
}
