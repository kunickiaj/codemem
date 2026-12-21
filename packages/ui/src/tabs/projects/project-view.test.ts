// @vitest-environment node

import { afterEach, describe, expect, it } from "vitest";
import type { ProjectScopeInventoryProject } from "../../lib/api/sync";
import type { ProjectsInventoryViewModel } from "../projects-inventory-model";
import { projectRecordsState, spaceLabel } from "./project-record-state";
import {
	firstScopeSelection,
	projectDomId,
	projectHeading,
	scopeIsAvailable,
	scopeSummary,
} from "./project-view";

const view = {
	scopeGroups: [
		{
			label: "Active Team",
			scopes: [{ label: "Active Space", scope_id: "active-space" }],
		},
	],
} as unknown as ProjectsInventoryViewModel;

describe("project Space selection", () => {
	it("rejects draft and suggested Spaces that disappeared from inventory", () => {
		const project = {
			resolved_scope_id: "resolved-unavailable",
			suggested_scope_id: "suggested-unavailable",
		} as ProjectScopeInventoryProject;

		expect(scopeIsAvailable("draft-unavailable", view)).toBe(false);
		expect(firstScopeSelection(project, "draft-unavailable", view)).toBe("resolved-unavailable");
	});

	it("prefers an available draft Space", () => {
		const project = {
			resolved_scope_id: "resolved-unavailable",
			suggested_scope_id: "suggested-unavailable",
		} as ProjectScopeInventoryProject;

		expect(scopeIsAvailable("active-space", view)).toBe(true);
		expect(firstScopeSelection(project, "active-space", view)).toBe("active-space");
	});
});

describe("project Space summary", () => {
	const grouped = {
		scopeLabels: {},
		scopeGroups: [
			{ label: null, scopes: [{ label: "Paired devices", scope_id: "local-default" }] },
			...view.scopeGroups,
		],
	} as unknown as ProjectsInventoryViewModel;

	it("names a Space from a group without a label by its own name", () => {
		expect(scopeSummary("local-default", grouped)).toBe("Paired devices");
	});

	it("adds the group label for a Space in a labelled group", () => {
		expect(scopeSummary("active-space", grouped)).toBe("Active Space · Active Team");
	});
});

describe("project DOM IDs", () => {
	it("keeps punctuation-only identity differences unique", () => {
		const left = projectDomId("project-title", "cwd:/work/foo.bar");
		const right = projectDomId("project-title", "cwd:/work/foo/bar");

		expect(left).not.toBe(right);
	});
});

function namedProject(overrides: Partial<ProjectScopeInventoryProject>) {
	return {
		cwd: null,
		display_project: "api",
		git_remote: null,
		identity_source: "git_remote",
		project: "api",
		repository_identity: null,
		workspace_identity: "git:api",
		...overrides,
	} as ProjectScopeInventoryProject;
}

describe("project heading", () => {
	const generated = "example-repo--topic--fix-12-34-name--12345";
	const repositoryName = "example-repo--topic--fix-1-2-name--1";
	function localProject(name: string, overrides: Partial<ProjectScopeInventoryProject> = {}) {
		return namedProject({
			identity_source: "cwd",
			project: name,
			display_project: name,
			cwd: `/work/${name}`,
			...overrides,
		});
	}

	it.each([
		[`/work/${repositoryName}`, `/work/${repositoryName}/.git`],
		[`C:\\work\\${repositoryName}`, `C:\\work\\${repositoryName}\\.git`],
	])("uses the folder visible in a local repository under %s", (cwd, repository_identity) => {
		const project = localProject(repositoryName, {
			cwd,
			identity_source: "git_repository",
			repository_identity,
		});
		expect(projectHeading(project)).toEqual({ title: repositoryName, signal: repository_identity });
	});

	it.each([
		{ repository_identity: `/work/${generated}-other/.git` },
		{ repository_identity: `/work/${generated}/nested/.git` },
		{ repository_identity: `/work/${generated}/other` },
		{ repository_identity: `/work/${generated}/.git/worktrees/branch` },
		{ repository_identity: `/elsewhere/${generated}/.git` },
		{ repository_identity: `/work/${generated}/../other/.git` },
		{ repository_identity: `https://git.example/work/${generated}/.git` },
		{ repository_identity: `work/${generated}/.git` },
		{ repository_identity: null },
		{ cwd: `/home/${generated}`, repository_identity: `/home/${generated}/.git` },
		{ git_remote: "git@example.invalid:org/api.git" },
		{ read_only: true, read_only_reason: "peer_received" },
	] as const)("requires a visible local repository under the exact folder: %o", (overrides) => {
		const project = localProject(generated, {
			identity_source: "git_repository",
			repository_identity: `/work/${generated}/.git`,
			...overrides,
		});
		expect(projectHeading(project).title).toBe("[redacted]");
	});

	it.each([generated, "example-repo--topic--version-1.2-more-words--12345"])(
		"uses the visible local folder name for %s",
		(name) => {
			expect(projectHeading(localProject(name))).toEqual({ title: name, signal: `/work/${name}` });
		},
	);

	it.each([
		{ cwd: null },
		{ cwd: "/work/another" },
		{ cwd: `work/${generated}` },
		{ project: null },
		{ identity_source: "git_remote" },
		{ read_only: true, read_only_reason: "peer_received" },
		{ git_remote: `https://git.example/org/${generated}` },
		{ repository_identity: "git.example:org/api" },
	] as const)("keeps an uncorroborated or nonlocal name masked: %o", (overrides) => {
		expect(projectHeading(localProject(generated, overrides)).title).toBe("[redacted]");
	});

	it("keeps a credential prefix masked across the group boundary", () => {
		expect(projectHeading(localProject("glpat--topic--fix-name--12345")).title).toBe("[redacted]");
	});

	it.each([
		"token",
		"secret",
		"access-token",
		"password",
		"glpat-example",
		"oauth2",
		"Q7zTy19xW4vKpR82nL6sBcE3",
		"abcdefabcdefabcdefabcdef",
		"%73ecret",
		"%2573ecret",
		"fix\u202Ename",
	])("keeps a suspicious group masked even in a matching folder: %s", (group) => {
		expect(projectHeading(localProject(`example-repo--topic--${group}--12345`)).title).toBe(
			"[redacted]",
		);
	});

	it("keeps a recorded project name and shortens the home directory in its path", () => {
		const heading = projectHeading(namedProject({ cwd: "/Users/sam/work/api" }));

		expect(heading).toEqual({ title: "api", signal: "~/work/api" });
	});

	it("prefers the git remote over the path as the secondary line", () => {
		const heading = projectHeading(
			namedProject({ cwd: "/Users/sam/work/api", git_remote: "git@example.invalid:team/api.git" }),
		);

		expect(heading.signal).toBe("git@example.invalid:team/api.git");
	});

	it("omits HTTPS credentials from the displayed Git remote", () => {
		const heading = projectHeading(
			namedProject({ git_remote: "https://user:token@host/org/repo.git" }),
		);

		expect(heading.signal).toBe("https://host/org/repo.git");
	});

	it.each([
		["/Users/sam/work/points-tracker", "points-tracker", "~/work/points-tracker"],
		["C:\\Users\\sam\\work\\points-tracker", "points-tracker", "~\\work\\points-tracker"],
		["/", "/", "/"],
	])("names a path-only Project %s by its last folder", (path, title, signal) => {
		const heading = projectHeading(
			namedProject({ display_project: path, project: path, identity_source: "workspace_id" }),
		);

		expect(heading).toEqual({ title, signal });
	});

	it.each(["peer-received:0f0f", "shared:default"])(
		"labels memories recorded without a project name (%s)",
		(workspaceIdentity) => {
			const heading = projectHeading(
				namedProject({
					display_project: workspaceIdentity,
					identity_source: "workspace_id",
					project: null,
					workspace_identity: workspaceIdentity,
				}),
			);

			expect(heading).toEqual({ title: "No project", signal: "" });
		},
	);

	it("keeps a generated-looking name that the user recorded as the project", () => {
		const heading = projectHeading(
			namedProject({
				display_project: "shared:default",
				identity_source: "workspace_id",
				project: "shared:default",
				workspace_identity: "shared:default",
			}),
		);

		expect(heading.title).toBe("shared:default");
	});
});

describe("the device-local Space's name", () => {
	// The server names it for its own coordinator check, so it can say Paired devices while the
	// record listing reports a coordinator and the Space column shows.
	const serverNamed = {
		scopeLabels: { "local-default": "Paired devices" },
		scopeGroups: [
			{ label: null, scopes: [{ label: "Paired devices", scope_id: "local-default" }] },
		],
	} as unknown as ProjectsInventoryViewModel;

	afterEach(() => {
		projectRecordsState.value = { status: "loading" };
	});

	it("matches the Space column in a row's details when the records report a coordinator", () => {
		projectRecordsState.value = {
			status: "ready",
			admin: true,
			stale: false,
			list: { records: [], scopes: [] },
		};

		const column = spaceLabel("local-default", serverNamed.scopeLabels);
		expect(column).toBe("This device only");
		expect(scopeSummary("local-default", serverNamed)).toBe(column);
		expect(scopeSummary("local-default", { ...serverNamed, scopeLabels: {} })).toBe(column);
	});

	it("keeps the server's name without a coordinator", () => {
		projectRecordsState.value = { status: "none" };

		expect(scopeSummary("local-default", serverNamed)).toBe("Paired devices");
		expect(spaceLabel("local-default", serverNamed.scopeLabels)).toBe("Paired devices");
	});
});
