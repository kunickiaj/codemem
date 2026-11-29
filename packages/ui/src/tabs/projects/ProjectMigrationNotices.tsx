import type { ProjectMoveIssue, ProjectMoveUnmatchedReceived } from "@codemem/core";
import { displayProjectRemote } from "@codemem/core/recipient-policy-contract";

function notice(issue: ProjectMoveIssue): string | string[] {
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
		case "remote_required":
			return "Add a Git remote in a supported form to move this Project.";
		case "remote_looks_secret":
			return "Stays in its older sharing setup because its Git address looks like it contains a secret. Codemem didn't send it.";
		case "repository_alias_conflict":
			return `Stays in its older sharing setup because ${new Intl.ListFormat("en").format(issue.devices.map(({ name }) => name)) || "these devices"} identify the same repository in different ways.`;
		case "identity_unavailable":
			return names
				? `Open this Project on ${names} so Codemem can identify it.`
				: "Open this Project on a device that wrote its memories so Codemem can identify it.";
		case "new_receivers":
			return issue.devices.map(({ name }) => `${name} will start receiving this Project.`);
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
				{issues.map((issue) => {
					const message = notice(issue);
					return (
						<li key={`${issue.projectIdentity}:${issue.reason}`}>
							<strong>{displayProjectRemote(issue.projectName)}:</strong>{" "}
							{Array.isArray(message) ? (
								<ul>
									{message.map((line) => (
										<li key={line}>{line}</li>
									))}
								</ul>
							) : (
								message
							)}
						</li>
					);
				})}
				{unmatchedReceived.map(({ sourceScopeId, label, memoryCount, devices }) => (
					<li key={sourceScopeId}>
						<strong>{label}:</strong> {memoryCount} {memoryCount === 1 ? "memory" : "memories"} from
						other devices can’t be matched to a Project yet.
						{devices?.length
							? ` Open the Project on ${devices.map(({ name }) => name).join(", ")} so Codemem can identify it.`
							: ""}
					</li>
				))}
			</ul>
		</section>
	);
}
