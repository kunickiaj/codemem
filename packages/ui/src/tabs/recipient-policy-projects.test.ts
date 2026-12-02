// @vitest-environment node

import { expect, it, vi } from "vitest";
import type { ProjectScopeInventoryProject } from "../lib/api/sync";
import { loadDirectShareProjects, toReceivedProjectShares } from "./recipient-policy-projects";

const directShare = {
	version: 1,
	canonicalProjectIdentity: "project-a",
	intentSource: "user",
	policyRevision: "v1",
	recipientKind: "identity",
	identityId: "person-a",
	status: "active",
} as const;

it("does not load a Projects inventory for revoked direct shares or Team shares", async () => {
	const loadProjects = vi.fn().mockResolvedValue([]);
	const intent = Promise.resolve({
		projectRecipients: [
			{ ...directShare, status: "revoked" as const },
			{ ...directShare, recipientKind: "team" as const, teamId: "team-a" },
		],
	});
	await expect(loadDirectShareProjects(intent, loadProjects)).resolves.toEqual([]);
	expect(loadProjects).not.toHaveBeenCalled();
});

it("still loads project labels when Devices has an active direct share", async () => {
	const projects = [{ canonicalProjectIdentity: "project-a", displayName: "Project A" }];
	const loadProjects = vi.fn().mockResolvedValue(projects);
	const intent = Promise.resolve({ projectRecipients: [directShare] });
	await expect(loadDirectShareProjects(intent, loadProjects)).resolves.toEqual(projects);
	expect(loadProjects).toHaveBeenCalledOnce();
});

function receivedProject(
	overrides: Partial<ProjectScopeInventoryProject> = {},
): ProjectScopeInventoryProject {
	return {
		cwd: null,
		display_project: "viewer",
		git_branch: null,
		git_remote: null,
		identity_source: "workspace_id",
		latest_session_at: null,
		mapping_id: null,
		matched_pattern: null,
		memory_count: 2,
		project: "viewer",
		read_only: true,
		read_only_reason: "peer_received",
		resolution_reason: "local_default",
		resolved_scope_id: "local-default",
		session_count: 0,
		statuses: ["received"],
		workspace_identity: "peer-received:scope:managed-project:test",
		...overrides,
	};
}

it("defaults missing received-project origin devices for older inventory payloads", () => {
	expect(toReceivedProjectShares([receivedProject()])[0]?.originDevices).toEqual([]);
});

it("names a path-only received Project by its last folder and keeps the recorded name", () => {
	const path = "/Users/sam/work/points-tracker";

	const [share] = toReceivedProjectShares([
		receivedProject({ display_project: path, project: path }),
	]);

	expect(share?.displayName).toBe(path);
	expect(share?.heading).toEqual({ title: "points-tracker", signal: "~/work/points-tracker" });
});
