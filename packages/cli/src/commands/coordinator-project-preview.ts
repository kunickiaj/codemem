import type { ProjectRecordPreview } from "@codemem/core";

const memories = (count: number | null) => {
	if (count === null) return "memories not counted";
	return count === 1 ? "1 memory" : `${count} memories`;
};

const spaceName = (scopeId: string | null | undefined) => scopeId ?? "This device only";

function accessLines(preview: ProjectRecordPreview, access: "gains" | "loses"): string[] {
	const devices = preview.devices.filter((device) => device.access === access);
	if (devices.length === 0) return [];
	const heading =
		access === "gains"
			? "After this change, these devices start receiving the Project's memories:"
			: "After this change, these devices stop receiving the Project's memories:";
	return [
		heading,
		...devices.map(
			(device) => `- ${device.name ?? device.device_id}: ${memories(device.memories)}`,
		),
	];
}

function whoLines(preview: ProjectRecordPreview): string[] {
	const lines: string[] = [];
	for (const person of preview.people)
		lines.push(`- ${person.identity_id} ${person.access === "gains" ? "gains" : "loses"} access`);
	for (const team of preview.teams) {
		const parts = [
			team.gains.length ? `gains ${team.gains.join(", ")}` : null,
			team.loses.length ? `loses ${team.loses.join(", ")}` : null,
		].filter(Boolean);
		lines.push(`- Team ${team.name}: ${parts.join(", ")}`);
	}
	return lines.length ? ["People and Teams:", ...lines] : [];
}

function authorLine(author: ProjectRecordPreview["authors"][number]): string {
	const name = author.name ?? author.device_id;
	if (author.status === "offline")
		return `- ${name}: ${memories(author.memories)} (offline, moves when it comes back)`;
	if (author.status === "retired")
		return `- ${name}: ${memories(author.memories)} (retired, never moves)`;
	return `- ${name}: ${memories(author.memories)}`;
}

function holdLines(preview: ProjectRecordPreview): string[] {
	const lines: string[] = [];
	if (preview.uncounted_devices.length)
		lines.push(
			`Not counted: memories these devices keep only on themselves: ${preview.uncounted_devices
				.map((device) => device.name ?? device.device_id)
				.join(", ")}`,
		);
	if (preview.older_clients.length)
		lines.push(
			"These devices run an older codemem. The change waits until they update or leave the Space:",
			...preview.older_clients.map(
				(device) => `- ${device.name ?? device.device_id} in ${device.scope_id}`,
			),
		);
	if (preview.unknown.length) {
		const heading = preview.recipients_verified
			? "Incomplete evidence, review before confirming"
			: "Can't confirm which devices would receive this Project";
		lines.push(`${heading}: ${preview.unknown.join(", ")}`);
	}
	return lines;
}

/** The preview as terminal lines, in the order an admin reads them. */
export function projectRecordPreviewLines(preview: ProjectRecordPreview): string[] {
	const from = spaceName(preview.current?.scope_id);
	const to = spaceName(preview.proposed.scope_id);
	if (preview.unchanged) return [`${preview.project_name} is already in ${to}. Nothing changes.`];
	const remotes = preview.proposed.approved_remotes;
	return [
		`${preview.project_name}: ${from} → ${to}`,
		...(remotes.length ? [`Approved remotes: ${remotes.join(", ")}`] : []),
		...accessLines(preview, "gains"),
		...accessLines(preview, "loses"),
		...whoLines(preview),
		...(preview.authors.length
			? ["Memories that move with the Project:", ...preview.authors.map(authorLine)]
			: []),
		...holdLines(preview),
	];
}
