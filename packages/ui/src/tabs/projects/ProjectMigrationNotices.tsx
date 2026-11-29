import type { ProjectMoveIssue } from "@codemem/core";

function notice(issue: ProjectMoveIssue): string {
	const names = issue.devices.map(({ name }) => name).join(", ");
	switch (issue.reason) {
		case "devices_not_updated":
			return `Waiting for Codemem updates on ${names}.`;
		case "device_keys_missing":
			return `Waiting for device setup on ${names}.`;
		case "unlinked_devices":
			return `Waiting for ${names}. Link each device to a person in Devices, or remove it.`;
		case "multiple_sources":
			return "Needs attention. This Project belongs to more than one older sharing setup. Sharing stays unchanged.";
		case "team_in_another_group":
			return "Needs attention. This Project and its Team use different sharing setups, so the Project can’t move automatically. Sharing stays unchanged.";
		case "access_needs_attention":
			return "Needs attention. Current access could not be verified.";
	}
}

export function ProjectMigrationNotices({ issues }: { issues?: readonly ProjectMoveIssue[] }) {
	if (!issues?.length) return null;
	return (
		<section className="settings-note" aria-label="Project sharing migration" role="status">
			<ul>
				{issues.map((issue) => (
					<li key={`${issue.projectIdentity}:${issue.reason}`}>
						<strong>{issue.projectName}:</strong> {notice(issue)}
					</li>
				))}
			</ul>
		</section>
	);
}
