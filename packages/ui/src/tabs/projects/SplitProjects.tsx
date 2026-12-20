/**
 * The Split Projects list above the Projects table (ADR 0009 Decision 8): each Project whose
 * memories on this device sit in more than one Space, or in a Space no record names. Choose Space
 * resolves an item, and the item leaves the list once the Project is in one Space.
 */
import type { SplitReviewItem } from "../../lib/api/project-records";
import { openChooseSpace } from "./ProjectSpaceCell";
import { SPLIT_PROJECTS_HEADING, splitItemLines } from "./project-record-copy";
import { projectRecordsState, spaceLabel, splitReviewItems } from "./project-record-state";

type Labels = { scopeLabels: Record<string, string> };

function unknownRemoteMemories(item: SplitReviewItem): number {
	return item.remotes.find((entry) => entry.remote === null)?.memories ?? 0;
}

function SplitItemAction({ item, titleId }: { item: SplitReviewItem; titleId: string }) {
	const state = projectRecordsState.value;
	if (state.status !== "ready" || !state.admin)
		return <span className="tertiary small">Coordinator admin only</span>;
	return (
		<button
			aria-describedby={titleId}
			className="settings-button project-space-action"
			onClick={() =>
				void openChooseSpace(item.project_name, {
					suggestedScopeId: item.suggested_scope_id,
					unknownRemoteMemories: unknownRemoteMemories(item),
				})
			}
			type="button"
		>
			Choose Space
		</button>
	);
}

function SplitItem({ item, scopeLabels }: Labels & { item: SplitReviewItem }) {
	const lines = splitItemLines(item, (scopeId) => spaceLabel(scopeId, scopeLabels));
	const titleId = `splitProject-${encodeURIComponent(item.project_name)}`;
	return (
		<li className="project-split-item">
			<strong id={titleId}>{item.project_name}</strong>
			<ul className="project-split-lines">
				{lines.spaces.map((line) => (
					<li key={line}>{line}</li>
				))}
			</ul>
			<ul className="project-split-lines">
				{lines.remotes.map((line) => (
					<li className="mono" key={line}>
						{line}
					</li>
				))}
			</ul>
			{lines.suggestion ? <p className="project-split-suggestion">{lines.suggestion}</p> : null}
			<SplitItemAction item={item} titleId={titleId} />
		</li>
	);
}

export function SplitProjects({ scopeLabels }: Labels) {
	const items = splitReviewItems.value;
	if (items.length === 0) return null;
	return (
		<section aria-labelledby="splitProjectsHeading" className="project-split-review">
			<h3 id="splitProjectsHeading">
				{SPLIT_PROJECTS_HEADING} <span className="badge">{items.length}</span>
			</h3>
			<ul className="project-split-items">
				{items.map((item) => (
					<SplitItem item={item} key={item.project_name} scopeLabels={scopeLabels} />
				))}
			</ul>
		</section>
	);
}
