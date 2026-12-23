import { useEffect, useRef, useState } from "preact/hooks";
import { Chip } from "../../components/primitives/chip";
import { RelativeTime } from "../../components/RelativeTime";
import type {
	ProjectInventoryCallbacks,
	ProjectInventoryProjectViewModel,
	ProjectInventoryRecipientViewModel,
	ProjectsInventoryViewModel,
} from "../projects-inventory-model";
import { ProjectRowDetails } from "./ProjectRowDetails";
import { ProjectRowMenu } from "./ProjectRowMenu";
import { ProjectSpaceCell } from "./ProjectSpaceCell";
import {
	isAssignable,
	projectBadges,
	projectDisplayName,
	projectDomId,
	projectHeading,
} from "./project-view";

function recipientCoverageLabel(recipient: ProjectInventoryRecipientViewModel): string {
	if (recipient.coveredProjectCount == null || recipient.knownProjectCount == null)
		return "Coverage unavailable";
	return `${recipient.coveredProjectCount} of ${recipient.knownProjectCount} entries`;
}

/**
 * Who a Project is shared with. For a group, each recipient states how many of the
 * group's entries it covers, so uneven sharing shows without a separate status line.
 */
export function RecipientSummary({
	available,
	cluster = false,
	recipients,
}: {
	available: boolean;
	cluster?: boolean;
	recipients: ProjectInventoryRecipientViewModel[];
}) {
	if (!available) return <span className="project-recipient-status tertiary">Unavailable</span>;
	if (recipients.length === 0)
		return <span className="project-recipient-status tertiary">None</span>;
	const visible = cluster ? recipients : recipients.slice(0, 2);
	const remaining = recipients.length - visible.length;
	return (
		<ul aria-label="Active recipients" className="project-recipient-chips">
			{visible.map((recipient) => (
				<li className="project-recipient" key={recipient.key}>
					<span
						className={`project-recipient-chip project-recipient-chip-${recipient.kind.toLowerCase()}`}
					>
						{recipient.kind}: {recipient.displayName}
					</span>
					{cluster ? (
						<span className="project-recipient-coverage">{recipientCoverageLabel(recipient)}</span>
					) : null}
				</li>
			))}
			{remaining > 0 ? (
				<li className="project-recipient">
					<span className="project-recipient-chip">+{remaining}</span>
				</li>
			) : null}
		</ul>
	);
}

interface ProjectRowProps {
	callbacks: ProjectInventoryCallbacks;
	child?: boolean;
	clusterKey?: string;
	/** The record name a group's row shows the Space for, when this row is one of its entries. */
	clusterProjectName?: string;
	model: ProjectInventoryProjectViewModel;
	view: ProjectsInventoryViewModel;
}

type ProjectRowHeaderProps = ProjectRowProps & {
	detailsId: string;
	detailsOpen: boolean;
	onOpenDetails: () => void;
	onToggleDetails: () => void;
	titleId: string;
};

/** A row's one control for its disclosure, in the tab order with the rest of the row. */
export function ProjectDetailsToggle({
	controls,
	focusKey,
	label,
	onToggle,
	open,
}: {
	/** The id of the panel the button shows and hides. */
	controls: string;
	focusKey?: string;
	/** What the panel holds and for which row, such as "details for api". */
	label: string;
	onToggle: () => void;
	open: boolean;
}) {
	const name = `${open ? "Hide" : "Show"} ${label}`;
	return (
		<button
			aria-controls={controls}
			aria-expanded={open}
			aria-label={name}
			className="project-details-toggle"
			data-open={String(open)}
			data-project-focus-key={focusKey}
			onClick={onToggle}
			title={name}
			type="button"
		/>
	);
}

function ProjectRowStats({
	child,
	clusterProjectName,
	model,
	view,
}: Pick<ProjectRowProps, "child" | "clusterProjectName" | "model" | "view">) {
	const { project } = model;
	return (
		<>
			<td className="project-inventory-cell project-inventory-number" data-label="Memories">
				{(project.memory_count ?? 0).toLocaleString()}
			</td>
			<td className="project-inventory-cell project-inventory-number" data-label="Sessions">
				{project.session_count.toLocaleString()}
			</td>
			<td className="project-inventory-cell project-inventory-latest" data-label="Last activity">
				{project.latest_session_at ? <RelativeTime value={project.latest_session_at} /> : "—"}
			</td>
			<td className="project-inventory-cell project-inventory-shared" data-label="Shared with">
				<RecipientSummary available={view.recipientPolicyReady} recipients={model.recipients} />
			</td>
			{/* An entry with the group's exact record name shares the Space the group's row shows. */}
			<ProjectSpaceCell
				projectName={child && project.project === clusterProjectName ? null : project.project}
				scopeLabels={view.scopeLabels}
			/>
		</>
	);
}

function ProjectRowActions({
	callbacks,
	detailsId,
	detailsOpen,
	model,
	onOpenDetails,
	onToggleDetails,
	view,
}: ProjectRowHeaderProps) {
	const { project } = model;
	const label = projectDisplayName(project);
	return (
		<td className="project-inventory-cell project-inventory-row-actions">
			{model.manageable ? (
				<button
					aria-label={`Update sharing for ${label}`}
					className="settings-button project-recipient-action project-selection-target"
					data-project-focus-key={`manage:${project.workspace_identity}`}
					disabled={!view.selection.ready}
					onClick={() => callbacks.manageRecipients([project.workspace_identity])}
					type="button"
				>
					Update sharing
				</button>
			) : null}
			{isAssignable(project) ? (
				<ProjectRowMenu
					canAssign
					canChangeProject={project.session_count > 0}
					canForget={(project.memory_count ?? 0) > 0}
					canRemoveMapping={
						project.mapping_id != null && project.resolution_reason === "exact_mapping"
					}
					label={label}
					onExplainProjectChange={(trigger) =>
						callbacks.explainProjectChange(project.workspace_identity, trigger)
					}
					onForget={() => void callbacks.forgetProject(project.workspace_identity)}
					onKeepLocal={() => void callbacks.keepProjectLocal(project.workspace_identity)}
					onOpenSpaceAssignment={onOpenDetails}
					onRemoveMapping={() => void callbacks.removeProjectScope(project.workspace_identity)}
				/>
			) : null}
			<ProjectDetailsToggle
				controls={detailsId}
				focusKey={`admin:${isAssignable(project)}:${project.workspace_identity}`}
				label={`details for ${label}`}
				onToggle={onToggleDetails}
				open={detailsOpen}
			/>
		</td>
	);
}

function ProjectRowHeader(props: ProjectRowHeaderProps) {
	const { callbacks, child, clusterProjectName, model, titleId, view } = props;
	const { project } = model;
	const heading = projectHeading(project);
	const label = projectDisplayName(project);
	return (
		<tr
			className={`project-inventory-row-header project-inventory-table-row${child ? " project-inventory-child-row" : ""}`}
		>
			<td className="project-inventory-cell project-inventory-select-cell">
				{model.manageable ? (
					<label className="project-selection-control project-selection-target">
						<input
							aria-label={`Select ${label} for recipient sharing`}
							checked={model.selected}
							className="project-selection-checkbox"
							data-project-focus-key={`select:${project.workspace_identity}`}
							onChange={() => callbacks.toggleSelection([project.workspace_identity])}
							type="checkbox"
						/>
						<span className="sr-only">Select {label} for recipient sharing</span>
					</label>
				) : null}
			</td>
			<th className="project-inventory-cell project-inventory-project-cell" scope="row">
				<strong className="project-inventory-title" id={titleId}>
					{heading.title}
				</strong>
				{heading.signal ? (
					<span className="project-inventory-signal mono small tertiary">{heading.signal}</span>
				) : null}
				<div className="project-inventory-badges">
					{projectBadges(project).map((badge) => (
						<Chip key={badge.label} tone={badge.tone} variant="badge">
							{badge.label}
						</Chip>
					))}
				</div>
			</th>
			<ProjectRowStats
				child={child}
				clusterProjectName={clusterProjectName}
				model={model}
				view={view}
			/>
			<ProjectRowActions {...props} />
		</tr>
	);
}

export function ProjectRow({
	callbacks,
	child = false,
	clusterKey,
	clusterProjectName,
	model,
	view,
}: ProjectRowProps) {
	const { project } = model;
	const [open, setOpen] = useState(model.detailsOpen);
	const selectRef = useRef<HTMLSelectElement>(null);
	const confirmationActionRef = useRef<HTMLButtonElement>(null);
	const setDetailsOpen = (nextOpen: boolean) => {
		setOpen(nextOpen);
		callbacks.setProjectDetailsOpen(model.detailKey, nextOpen);
	};
	useEffect(() => {
		if (model.detailsOpen) setOpen(true);
	}, [model.detailsOpen]);
	const hasPendingConfirmation = Boolean(
		model.pendingConfirmation || model.pendingForgetConfirmation,
	);
	useEffect(() => {
		if (!hasPendingConfirmation) return;
		setDetailsOpen(true);
		queueMicrotask(() => confirmationActionRef.current?.focus());
	}, [hasPendingConfirmation]);
	const openDetails = () => {
		setDetailsOpen(true);
		queueMicrotask(() => selectRef.current?.focus());
	};
	const titleId = projectDomId("project-title", model.detailKey);
	const detailsId = projectDomId("project-details", model.detailKey);
	return (
		<tbody
			aria-labelledby={titleId}
			className={`project-inventory-row${child ? " project-inventory-child" : ""}`}
			data-project-cluster-key={clusterKey}
			data-project-repairable={String(isAssignable(project))}
			data-project-workspace-identity={project.workspace_identity}
		>
			<ProjectRowHeader
				callbacks={callbacks}
				child={child}
				clusterProjectName={clusterProjectName}
				detailsId={detailsId}
				detailsOpen={open}
				model={model}
				onOpenDetails={openDetails}
				onToggleDetails={() => setDetailsOpen(!open)}
				titleId={titleId}
				view={view}
			/>
			<ProjectRowDetails
				callbacks={callbacks}
				confirmationActionRef={confirmationActionRef}
				detailsId={detailsId}
				model={model}
				open={open}
				selectRef={selectRef}
				view={view}
			/>
		</tbody>
	);
}
