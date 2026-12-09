import type { ProjectScopeInventoryProject, RecipientPolicyIntentGraphV1 } from "../lib/api/sync";
import { projectHeading } from "./projects/project-view";
import type { RecipientPolicyManagementProject } from "./recipient-policy-management";

const WORKSPACE_PLACEHOLDERS = new Set(["shared", "shared:default", "shared:legacy"]);

/**
 * Whether the identity names no Project: a workspace placeholder, a person's
 * personal workspace, or a filesystem root. Sharing refuses these, the same
 * way Team setup leaves them out.
 */
function isPlaceholderProjectIdentity(identity: string): boolean {
	const value = identity.trim().replaceAll("\\", "/");
	return (
		WORKSPACE_PLACEHOLDERS.has(value) ||
		value.startsWith("personal:") ||
		value === "/" ||
		/^[A-Za-z]:\/?$/u.test(value)
	);
}

export function isRecipientPolicyManageableProject(project: ProjectScopeInventoryProject): boolean {
	return (
		project.identity_source !== "unmapped" &&
		project.read_only !== true &&
		!isPlaceholderProjectIdentity(project.workspace_identity)
	);
}

export async function loadDirectShareProjects<T>(
	intent: Promise<Pick<RecipientPolicyIntentGraphV1, "projectRecipients">>,
	loadProjects: () => Promise<T[]>,
): Promise<T[]> {
	const { projectRecipients } = await intent;
	if (
		!projectRecipients.some((item) => item.status === "active" && item.recipientKind === "identity")
	)
		return [];
	return loadProjects();
}

export interface ReceivedProjectShare {
	canonicalProjectIdentity: string;
	displayName: string;
	/** On-screen name and distinguishing line. `displayName` stays the recorded name. */
	heading?: { title: string; signal: string };
	existingMemoryCount: number;
	latestSessionAt: string | null;
	originDevices: Array<{ deviceId: string; displayName: string | null }>;
	/** Null when the Project can't be stopped here because it isn't on its own boundary. */
	onThisDevice: { stoppedAt: string | null } | null;
}

/**
 * Projects this node receives from other people. Sourced from the local
 * inventory's peer_received markers so the recipient sees inbound access
 * without depending on the owner's policy graph.
 */
export function toReceivedProjectShares(
	projects: ProjectScopeInventoryProject[],
): ReceivedProjectShare[] {
	const byId = new Map<string, ReceivedProjectShare>();
	for (const project of projects) {
		if (project.read_only_reason !== "peer_received") continue;
		byId.set(project.workspace_identity, {
			canonicalProjectIdentity: project.workspace_identity,
			displayName: project.display_project,
			heading: projectHeading(project),
			existingMemoryCount: project.memory_count ?? 0,
			latestSessionAt: project.latest_session_at ?? null,
			originDevices: (project.origin_devices ?? []).map((device) => ({
				deviceId: device.device_id,
				displayName: device.display_name,
			})),
			onThisDevice: project.own_boundary ? { stoppedAt: project.own_boundary.stopped_at } : null,
		});
	}
	return [...byId.values()].sort(
		(left, right) =>
			left.displayName.localeCompare(right.displayName) ||
			left.canonicalProjectIdentity.localeCompare(right.canonicalProjectIdentity),
	);
}

export function toRecipientPolicyManagementProjects(
	projects: ProjectScopeInventoryProject[],
): RecipientPolicyManagementProject[] {
	const byId = new Map<string, RecipientPolicyManagementProject>();
	for (const project of projects) {
		if (!isRecipientPolicyManageableProject(project)) continue;
		byId.set(project.workspace_identity, {
			canonicalProjectIdentity: project.workspace_identity,
			displayName: project.display_project,
			existingMemoryCount: project.memory_count ?? 0,
			heading: projectHeading(project),
		});
	}
	return [...byId.values()].sort(
		(left, right) =>
			left.displayName.localeCompare(right.displayName) ||
			left.canonicalProjectIdentity.localeCompare(right.canonicalProjectIdentity),
	);
}
