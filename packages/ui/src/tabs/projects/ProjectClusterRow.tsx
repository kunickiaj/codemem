import { displayProjectRemote } from "@codemem/core/recipient-policy-contract";
import { useEffect, useRef } from "preact/hooks";
import { Chip } from "../../components/primitives/chip";
import { RelativeTime } from "../../components/RelativeTime";
import type {
	ProjectInventoryCallbacks,
	ProjectInventoryClusterViewModel,
	ProjectsInventoryViewModel,
} from "../projects-inventory-model";
import { ProjectRow, RecipientSummary } from "./ProjectRow";
import { ProjectClusterMenu } from "./ProjectRowMenu";
import { ProjectSpaceCell } from "./ProjectSpaceCell";
import {
	inventoryColumnCount,
	inventoryTableClass,
	recordFor,
	spaceColumnShown,
} from "./project-record-state";
import { isAssignable, projectDomId } from "./project-view";

interface ProjectClusterRowProps {
	callbacks: ProjectInventoryCallbacks;
	model: ProjectInventoryClusterViewModel;
	view: ProjectsInventoryViewModel;
}

/** The most recent session among a group's entries, or null when none has a valid time. */
/** The record name the group's row shows the Space for: its first entry's. */
function clusterProjectName(model: ProjectInventoryClusterViewModel): string {
	return model.projects[0]?.project.project ?? model.label;
}

function latestSessionAcross(model: ProjectInventoryClusterViewModel): string | null {
	let latest: string | null = null;
	let latestMs = Number.NEGATIVE_INFINITY;
	for (const { project } of model.projects) {
		const ms = project.latest_session_at ? Date.parse(project.latest_session_at) : Number.NaN;
		if (Number.isNaN(ms) || ms <= latestMs) continue;
		latest = project.latest_session_at;
		latestMs = ms;
	}
	return latest;
}

function buildClusterSummary(model: ProjectInventoryClusterViewModel) {
	const assignable = model.projects.filter((project) => isAssignable(project.project));
	const needsReview = assignable.flatMap((project) =>
		(project.project.guardrail_warnings ?? [])
			.filter((warning) => warning.requires_confirmation)
			.map((warning) => ({ project, warning })),
	);
	return {
		assignable,
		needsReview,
		memoryCount: model.projects.reduce(
			(total, item) => total + (item.project.memory_count ?? 0),
			0,
		),
		sessionCount: model.projects.reduce((total, item) => total + item.project.session_count, 0),
		latestSessionAt: latestSessionAcross(model),
		warningTotal: model.projects.reduce(
			(total, item) =>
				total +
				(item.project.guardrail_warnings ?? []).filter((warning) => warning.severity === "warning")
					.length,
			0,
		),
	};
}

type ClusterSummary = ReturnType<typeof buildClusterSummary>;
type ClusterContentProps = ProjectClusterRowProps & { summary: ClusterSummary };

function useClusterCheckbox(model: ProjectInventoryClusterViewModel) {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (!ref.current) return;
		ref.current.indeterminate =
			model.selectedProjectIds.length > 0 &&
			model.selectedProjectIds.length < model.projectIds.length;
	}, [model.projectIds.length, model.selectedProjectIds.length]);
	return ref;
}

function ClusterStats({ model, summary, view }: ClusterContentProps) {
	return (
		<>
			<td className="project-inventory-cell project-inventory-number" data-label="Memories">
				{summary.memoryCount.toLocaleString()}
			</td>
			<td className="project-inventory-cell project-inventory-number" data-label="Sessions">
				{summary.sessionCount.toLocaleString()}
			</td>
			<td className="project-inventory-cell project-inventory-latest" data-label="Last activity">
				{summary.latestSessionAt ? <RelativeTime value={summary.latestSessionAt} /> : "—"}
			</td>
			<td className="project-inventory-cell project-inventory-shared" data-label="Shared with">
				<RecipientSummary
					available={view.recipientPolicyReady}
					cluster
					recipients={model.recipients}
				/>
			</td>
		</>
	);
}

type ClusterHeaderProps = ClusterContentProps & {
	onToggleWorktrees: () => void;
	titleId: string;
	entriesId: string;
	worktreesOpen: boolean;
};

function ClusterActions({ callbacks, model, summary, view }: ClusterContentProps) {
	// Choose Space changes the Space of a Project with a coordinator record.
	const spaceFromFolders = recordFor(clusterProjectName(model)) === null;
	return (
		<td className="project-inventory-cell project-inventory-row-actions">
			{model.projectIds.length > 0 ? (
				<button
					aria-label={`Manage sharing for ${model.label}`}
					className="settings-button project-recipient-action project-selection-target"
					disabled={!view.selection.ready}
					onClick={() => callbacks.manageRecipients(model.projectIds)}
					type="button"
				>
					Manage sharing
				</button>
			) : null}
			{spaceFromFolders && summary.assignable.length > 0 ? (
				<ProjectClusterMenu
					label={model.label}
					onExplainSpaceChange={(trigger) => callbacks.explainSpaceChange(model.label, trigger)}
				/>
			) : null}
		</td>
	);
}

function ClusterHeader(props: ClusterHeaderProps) {
	const { callbacks, model, onToggleWorktrees, summary, titleId, worktreesOpen } = props;
	const checkboxRef = useClusterCheckbox(model);
	const sameNameClusters = props.view.rows.filter(
		(row) => row.kind === "cluster" && row.label === model.label,
	);
	const groupLabel =
		sameNameClusters.length > 1
			? ` (group ${sameNameClusters.findIndex((row) => row.key === model.key) + 1} of ${sameNameClusters.length})`
			: "";
	const allSelected =
		model.projectIds.length > 0 && model.selectedProjectIds.length === model.projectIds.length;
	return (
		<tr className="project-inventory-row-header project-inventory-table-row">
			<td className="project-inventory-cell project-inventory-select-cell">
				{model.projectIds.length > 0 ? (
					<label className="project-selection-control project-selection-target">
						<input
							aria-label={`Select all Project entries for ${model.label}`}
							checked={allSelected}
							className="project-selection-checkbox"
							onChange={() => callbacks.toggleSelection(model.projectIds)}
							ref={checkboxRef}
							type="checkbox"
						/>
						<span className="sr-only">Select all Project entries for {model.label}</span>
					</label>
				) : null}
			</td>
			<th className="project-inventory-cell project-inventory-project-cell" scope="row">
				<strong className="project-inventory-title" id={titleId}>
					{model.label}
				</strong>
				<div className="project-inventory-badges">
					<button
						aria-controls={props.entriesId}
						aria-expanded={worktreesOpen}
						aria-label={`${worktreesOpen ? "Hide" : "Show"} entries for ${model.label}${groupLabel}`}
						className="project-worktrees-toggle"
						onClick={(event) => {
							if (worktreesOpen) event.currentTarget.focus();
							onToggleWorktrees();
						}}
						type="button"
					>
						{model.projects.length.toLocaleString()} entries
					</button>
					{summary.warningTotal > 0 ? (
						<Chip tone="badge-offline" variant="badge">
							Warnings · {summary.warningTotal}
						</Chip>
					) : null}
				</div>
			</th>
			<ClusterStats {...props} />
			<ProjectSpaceCell
				projectName={clusterProjectName(model)}
				scopeLabels={props.view.scopeLabels}
			/>
			<ClusterActions {...props} />
		</tr>
	);
}

function ClusterEntries({
	callbacks,
	model,
	view,
	entriesId,
	summary,
}: ClusterContentProps & { entriesId: string }) {
	return (
		<tr className="project-cluster-entries-row" hidden={!model.worktreesOpen}>
			<td colSpan={inventoryColumnCount()}>
				<section
					aria-label={`Project entries for ${model.label}`}
					className="project-cluster-entries"
					id={entriesId}
				>
					<table className={inventoryTableClass("project-inventory-table project-entries-table")}>
						<caption className="sr-only">Project entries for {model.label}</caption>
						<thead className="sr-only">
							<tr>
								{[
									"Select",
									"Project entry",
									"Memories",
									"Sessions",
									"Last activity",
									"Shared with",
									...(spaceColumnShown() ? ["Space"] : []),
									"Actions",
								].map((label) => (
									<th key={label} scope="col">
										{label}
									</th>
								))}
							</tr>
						</thead>
						{model.worktreesOpen
							? model.projects.map((project) => (
									<ProjectRow
										callbacks={callbacks}
										child
										clusterProjectName={clusterProjectName(model)}
										key={`${project.project.read_only ? "received" : "local"}:${project.key}`}
										model={project}
										view={view}
									/>
								))
							: null}
					</table>
					{summary.needsReview.length > 0 ? (
						<details className="project-entry-review-details">
							<summary>Project matches needing review · {summary.needsReview.length}</summary>
							<ul>
								{summary.needsReview.map(({ project, warning }) => (
									<li key={`${project.key}:${warning.code}`}>
										<strong>
											Project entry: {displayProjectRemote(project.project.workspace_identity)}
										</strong>{" "}
										— {warning.message}
									</li>
								))}
							</ul>
						</details>
					) : null}
				</section>
			</td>
		</tr>
	);
}

export function ProjectClusterRow(props: ProjectClusterRowProps) {
	const { callbacks, model } = props;
	const summary = buildClusterSummary(model);
	const titleId = projectDomId("project-cluster-title", model.key);
	const entriesId = projectDomId("project-cluster-entries", model.key);
	return (
		<tbody aria-labelledby={titleId} className="project-inventory-row project-inventory-cluster">
			<ClusterHeader
				{...props}
				entriesId={entriesId}
				onToggleWorktrees={() => callbacks.setClusterWorktreesOpen(model.key, !model.worktreesOpen)}
				summary={summary}
				titleId={titleId}
				worktreesOpen={model.worktreesOpen}
			/>
			<ClusterEntries {...props} entriesId={entriesId} summary={summary} />
		</tbody>
	);
}
