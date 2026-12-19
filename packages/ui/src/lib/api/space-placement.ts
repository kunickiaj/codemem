import type { SpacesPanelData } from "../../components/spaces-panel";
import type { ReadRequestOptions } from "../read-request";
import { fetchJson } from "./internal";

const PATH = "/api/sync/space-placement";
type ProjectLabel = SpacesPanelData["reviewProjects"][number];
type Space = SpacesPanelData["spaces"][number];
type SpaceProject = Space["projects"][number];
type SpaceDevice = Space["devices"][number];

function hasString(value: object, key: string): boolean {
	return key in value && typeof (value as Record<string, unknown>)[key] === "string";
}

function isProjectLabel(value: unknown): value is ProjectLabel {
	return (
		typeof value === "object" &&
		value !== null &&
		hasString(value, "id") &&
		hasString(value, "label")
	);
}

function isSpaceProject(value: unknown): value is SpaceProject {
	if (!isProjectLabel(value) || !("memoryCount" in value)) return false;
	const count = value.memoryCount;
	return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
}

function isSpaceDevice(value: unknown): value is SpaceDevice {
	return (
		typeof value === "object" &&
		value !== null &&
		hasString(value, "id") &&
		hasString(value, "name") &&
		"thisDevice" in value &&
		typeof value.thisDevice === "boolean"
	);
}

function isSpace(value: unknown): value is Space {
	return (
		isProjectLabel(value) &&
		"devices" in value &&
		Array.isArray(value.devices) &&
		value.devices.every(isSpaceDevice) &&
		"projects" in value &&
		Array.isArray(value.projects) &&
		value.projects.every(isSpaceProject)
	);
}

export async function loadSpacePlacement(options: ReadRequestOptions): Promise<SpacesPanelData> {
	const data = await fetchJson<Partial<SpacesPanelData> | null>(PATH, options);
	if (
		!Array.isArray(data?.spaces) ||
		!data.spaces.every(isSpace) ||
		typeof data.localLabel !== "string" ||
		!Array.isArray(data.localProjects) ||
		!data.localProjects.every(isSpaceProject) ||
		!Array.isArray(data.reviewProjects) ||
		!data.reviewProjects.every(isProjectLabel)
	) {
		throw new Error("Invalid Space placement response");
	}
	return {
		spaces: data.spaces,
		localLabel: data.localLabel,
		localProjects: data.localProjects,
		reviewProjects: data.reviewProjects,
	};
}
