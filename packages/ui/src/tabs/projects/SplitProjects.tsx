/**
 * The Split Projects list above the Projects table (ADR 0009 Decision 8): each Project whose
 * memories on this device sit in more than one Space, or in a Space no record names. Choose Space
 * resolves an item, and the item leaves the list once the Project is in one Space. Only an admin
 * sees Choose Space: the Space column's note says why a member can't.
 */
import type { SplitReviewItem } from "../../lib/api/project-records";
import { ProjectReviewList } from "./ProjectReviewList";
import { openChooseSpace } from "./ProjectSpaceCell";
import {
	notCountedNote,
	pausedSharingNote,
	remoteDetailsSummary,
	SPLIT_PROJECTS_HEADING,
	splitItemLines,
} from "./project-record-copy";
import {
	refreshProjectRecords,
	sharingPaused,
	spaceLabel,
	spacesEditable,
	splitReviewState,
} from "./project-record-state";

type Labels = { scopeLabels: Record<string, string> };

function unknownRemoteMemories(item: SplitReviewItem): number {
	return item.remotes.find((entry) => entry.remote === null)?.memories ?? 0;
}

function SplitItemAction({ item }: { item: SplitReviewItem }) {
	if (!spacesEditable()) return null;
	return (
		<button
			aria-haspopup="dialog"
			aria-label={`Choose Space for ${item.project_name}`}
			className="settings-button project-space-action"
			onClick={(event) =>
				void openChooseSpace(item.project_name, {
					review: {
						suggestedScopeId: item.suggested_scope_id,
						unknownRemoteMemories: unknownRemoteMemories(item),
					},
					trigger: event.currentTarget,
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
	return (
		<li className="project-split-item">
			<div className="project-split-body">
				<strong className="project-split-name">{item.project_name}</strong>
				<ul className="project-split-lines">
					{lines.spaces.map((line) => (
						<li key={line}>{line}</li>
					))}
				</ul>
				{lines.suggestion ? <p className="project-split-suggestion">{lines.suggestion}</p> : null}
				<details className="project-split-remotes">
					<summary>{remoteDetailsSummary(unknownRemoteMemories(item))}</summary>
					<ul className="project-split-lines">
						{lines.remotes.map((line) => (
							<li className="mono" key={line}>
								{line}
							</li>
						))}
					</ul>
				</details>
			</div>
			<SplitItemAction item={item} />
		</li>
	);
}

function SplitRows({ items, scopeLabels }: Labels & { items: SplitReviewItem[] }) {
	return (
		<ul className="project-split-items">
			{items.map((item) => (
				<SplitItem item={item} key={item.project_name} scopeLabels={scopeLabels} />
			))}
		</ul>
	);
}

export function SplitProjects({ scopeLabels }: Labels) {
	const review = splitReviewState.value;
	if (review.status === "unavailable") {
		return (
			<section aria-labelledby="splitProjectsHeading" className="project-split-review">
				<h3 id="splitProjectsHeading" aria-live="polite">
					Split Projects are unavailable
				</h3>
				<button
					type="button"
					className="settings-button"
					onClick={() => void refreshProjectRecords()}
				>
					Retry
				</button>
			</section>
		);
	}
	if (review.status === "hidden") return null;
	const { items, unreadable } = review;
	const notCounted = notCountedNote(unreadable);
	if (items.length === 0 && !notCounted) return null;
	const note = pausedSharingNote(items.filter(sharingPaused).length, spacesEditable());
	return (
		<section aria-labelledby="splitProjectsHeading" className="project-split-review">
			{note ? <p className="project-split-paused">{note}</p> : null}
			{notCounted ? <p className="small">{notCounted}</p> : null}
			<ProjectReviewList
				headingId="splitProjectsHeading"
				count={items.length}
				heading={
					<>
						{SPLIT_PROJECTS_HEADING} <span className="badge">{items.length}</span>
					</>
				}
			>
				<SplitRows items={items} scopeLabels={scopeLabels} />
			</ProjectReviewList>
		</section>
	);
}
