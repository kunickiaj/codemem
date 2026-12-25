import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SyncLegacySharedReviewGroup, SyncSharingReview } from "./sync-sharing-review";

let mount: HTMLDivElement | null = null;

function renderReview(element: Parameters<typeof render>[0]) {
	mount = document.createElement("div");
	document.body.appendChild(mount);
	act(() => {
		render(element, mount as HTMLDivElement);
	});
	return mount;
}

afterEach(() => {
	if (mount) {
		act(() => {
			render(null, mount as HTMLDivElement);
		});
		mount.remove();
		mount = null;
	}
	document.body.innerHTML = "";
	vi.clearAllMocks();
});

const group: SyncLegacySharedReviewGroup = {
	displayProject: "oss-dev",
	identitySource: "git_remote",
	lastUpdatedAt: null,
	memoryCount: 3,
	workspaceIdentity: "https://git.example.invalid/oss/dev.git",
};

const sample = {
	bodyPreview: "Evidence from a legacy shared memory.",
	createdAt: "2026-05-10T00:00:00Z",
	cwd: "/workspace/oss/dev",
	gitRemote: group.workspaceIdentity,
	id: 101,
	kind: "discovery",
	project: "oss-dev",
	title: "Legacy memory sample",
	updatedAt: "2026-05-12T00:00:00Z",
};

describe("SyncSharingReview", () => {
	it.each([
		["local", "Marked as yours"],
		["peer", "From another device"],
	] as const)(
		"shows samples and project navigation for %s copies without offering moves",
		(ownership, label) => {
			const onLegacyReview = vi.fn();
			const root = renderReview(
				<SyncSharingReview
					items={[]}
					legacyReview={{
						groups: [{ ...group, memorySamples: [{ ...sample, ownership }] }],
						memoryCount: 3,
						scopeId: "legacy-shared-review",
					}}
					onLegacyReview={onLegacyReview}
					onReview={() => {}}
				/>,
			);

			expect(root.textContent).toContain("Read-only");
			expect(root.textContent).toContain("3 memories in 1 project");
			expect(root.textContent).toContain("can’t move these memories to a Space");
			expect(root.textContent).toContain("oss-dev");
			expect(root.textContent).toContain("Matched by git remote");
			expect(root.querySelector("select, input[type=checkbox]")).toBeNull();
			expect(root.textContent).not.toMatch(/reassign|suggested|preview|select visible/i);
			const summary = root.querySelector("summary");
			expect(summary?.textContent).toContain("Inspect 1 sample");
			summary?.click();
			expect(root.querySelector("details")?.open).toBe(true);
			expect(root.textContent).toContain(sample.title);
			expect(root.textContent).toContain("May 12, 2026");
			expect(root.textContent).toContain(sample.bodyPreview);
			expect(root.textContent).toContain(sample.gitRemote);
			expect(root.textContent).toContain(label);
			const buttons = [...root.querySelectorAll("button")];
			expect(buttons.map((button) => button.textContent)).toEqual(["Manage all projects"]);
			buttons[0]?.click();
			expect(onLegacyReview).toHaveBeenCalledOnce();
		},
	);

	it("shows the limit on listed projects and supports clearing an empty search", () => {
		const root = renderReview(
			<SyncSharingReview
				items={[]}
				legacyReview={{
					groups: [group],
					totalGroupCount: 5,
					memoryCount: 12,
					scopeId: "legacy-shared-review",
				}}
				onReview={() => {}}
			/>,
		);
		expect(root.textContent).toContain("Showing 1 of 5 projects");
		const search = root.querySelector<HTMLInputElement>(
			'input[aria-label="Search listed projects"]',
		);
		if (!search) throw new Error("Missing project search");
		const filter = (value: string) => {
			act(() => {
				search.value = value;
				search.dispatchEvent(new Event("input", { bubbles: true }));
			});
		};
		filter("missing");
		expect(root.querySelector('[role="status"]')?.textContent).toContain("No listed projects");
		expect(root.textContent).not.toContain(group.displayProject);
		filter(" DEV.GIT ");
		expect(root.querySelector('[role="status"]')).toBeNull();
		expect(root.textContent).toContain(group.displayProject);
		filter("");
		expect(root.textContent).toContain("No samples available.");
	});
});

it("doesn't tell a person to change a folder's Space or a Project's name", () => {
	const received = {
		displayProject: "unknown project",
		identitySource: "unmapped",
		lastUpdatedAt: null,
		memoryCount: 2,
		reassignableMemoryCount: 0,
		suggestedScopeId: null,
		// As an earlier server sends it.
		suggestionReason:
			"OSS is suggested because the git remote contains oss. Confirm before mapping; this does not grant peer access.",
		workspaceIdentity: "unmapped:fixture",
	};
	const review = { groups: [received], memoryCount: 2, scopeId: "legacy-shared-review" };
	const root = renderReview(
		<SyncSharingReview items={[]} legacyReview={review} onReview={() => {}} />,
	);
	expect(root.textContent).toContain("Unclear project identity");
	expect(root.textContent).not.toMatch(/suggested|mapping|assigning|peer-owned only/i);
	expect(root.querySelector("button,select,input[type=checkbox]")).toBeNull();
});
