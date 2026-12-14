import type { SpacesPanelData } from "../../components/spaces-panel";
import type { ReadRequestOptions } from "../read-request";
import { fetchJson } from "./internal";

const PATH = "/api/sync/space-placement";
type Placement = Pick<SpacesPanelData, "spaces" | "reviewProjects">;
type ProjectLabel = Placement["reviewProjects"][number];
type Space = Placement["spaces"][number];

export function hasSpacePlacementPreview(): boolean {
	return !!document.head.querySelector(
		'meta[name="codemem-internal-space-placement"][content="enabled"]',
	);
}

function isProjectLabel(value: unknown): value is ProjectLabel {
	return (
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"label" in value &&
		typeof value.label === "string"
	);
}

function isSpaceProject(value: unknown): value is Space["projects"][number] {
	if (!isProjectLabel(value) || !("memoryCount" in value)) return false;
	const count = value.memoryCount;
	return count === null || (typeof count === "number" && Number.isSafeInteger(count) && count >= 0);
}

function isSpace(value: unknown): value is Space {
	return (
		isProjectLabel(value) &&
		"placementEvidence" in value &&
		(value.placementEvidence === "complete" || value.placementEvidence === "incomplete") &&
		"projects" in value &&
		Array.isArray(value.projects) &&
		value.projects.every(isSpaceProject)
	);
}

export async function loadSpacePlacement(options: ReadRequestOptions): Promise<SpacesPanelData> {
	const data = await fetchJson<Partial<Placement> | null>(PATH, options);
	if (
		!Array.isArray(data?.spaces) ||
		data.spaces.length === 0 ||
		!data.spaces.every(isSpace) ||
		!Array.isArray(data.reviewProjects) ||
		!data.reviewProjects.every(isProjectLabel)
	) {
		throw new Error("Invalid Space placement response");
	}
	// The preview read only proves placements inside managed Spaces.
	return { spaces: data.spaces, reviewProjects: data.reviewProjects, localProjects: [] };
}
