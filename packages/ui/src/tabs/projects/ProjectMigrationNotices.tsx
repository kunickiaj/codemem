import type { ProjectMoveIssue, ProjectMoveUnmatchedReceived } from "@codemem/core";

function notice(issue: ProjectMoveIssue): string {
	const names = issue.devices.map(({ name }) => name).join(", ");
	switch (issue.reason) {
		case "devices_not_updated":
			return `Waiting for ${names}. Update Codemem there and turn on Project migration.`;
		case "device_keys_missing":
			return `Waiting for ${names} to finish setup. This clears when ${issue.devices.length === 1 ? "the device next syncs" : "the devices next sync"}.`;
		case "unlinked_devices":
			return `In Devices, link ${names} to a person or remove ${issue.devices.length === 1 ? "it" : "them"}.`;
		case "removed_from_assumed_team":
			return `Share this Project directly with ${issue.people?.join(", ")} or deactivate them.`;
		case "multiple_sources":
			return "Stays in its older sharing setup because it was found in more than one.";
		case "team_in_another_group":
			return "Stays in its older sharing setup because its Team belongs to another coordinator group.";
		case "git_remote_missing":
			return "Add a Git remote to identify this Project.";
		case "mapping_conflict":
			return "Stays in its older sharing setup because this device already shares it another way.";
		case "access_needs_attention":
			return "Stays in its older sharing setup because its current access couldn't be confirmed.";
	}
}

export function ProjectMigrationNotices({
	issues = [],
	unmatchedReceived = [],
}: {
	issues?: readonly ProjectMoveIssue[];
	unmatchedReceived?: readonly ProjectMoveUnmatchedReceived[];
}) {
	if (!issues.length && !unmatchedReceived.length) return null;
	return (
		<section className="settings-note" aria-label="Project sharing migration" role="status">
			<ul>
				{issues.map((issue) => (
					<li key={`${issue.projectIdentity}:${issue.reason}`}>
						<strong>{issue.projectName}:</strong> {notice(issue)}
					</li>
				))}
				{unmatchedReceived.map(({ sourceScopeId, label, memoryCount }) => (
					<li key={sourceScopeId}>
						<strong>{label}:</strong> {memoryCount} {memoryCount === 1 ? "memory" : "memories"} from
						other devices can’t be matched to a Project yet.
					</li>
				))}
			</ul>
		</section>
	);
}
