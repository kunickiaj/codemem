import { EXACT_PROJECT_SHARES_PAUSED } from "@codemem/core/recipient-policy-contract";
import type { RefObject } from "preact";
import { withoutUnavailableAdvice } from "../../lib/unavailable-advice";
import { PROJECT_SHARES_PAUSED_ACTION } from "../project-share-refusals";
import type {
	ProjectInventoryCallbacks,
	ProjectInventoryProjectViewModel,
	ProjectsInventoryViewModel,
} from "../projects-inventory-model";
import { inventoryColumnCount, spaceSetInColumn } from "./project-record-state";
import {
	detailFields,
	isAssignable,
	isPeerReceived,
	projectDisplayName,
	projectHeading,
	relationshipLabel,
} from "./project-view";
import { openShareProject, useAdoptedSharing } from "./share-project-dialog";

interface ProjectRowDetailsProps {
	callbacks: ProjectInventoryCallbacks;
	confirmationActionRef: RefObject<HTMLButtonElement>;
	/** The id the row's Show details button controls. */
	detailsId: string;
	model: ProjectInventoryProjectViewModel;
	open: boolean;
	view: ProjectsInventoryViewModel;
}

type DetailsContentProps = Omit<ProjectRowDetailsProps, "detailsId" | "open">;

function ProjectSharingSummary({ model }: Pick<ProjectRowDetailsProps, "model">) {
	const { project } = model;
	if (!project.sharing?.length) return null;
	return (
		<div className="settings-note project-sharing-summary">
			<strong>Project sharing</strong>
			<ul aria-label={`People sharing ${projectDisplayName(project)}`}>
				{project.sharing.map((summary) => (
					<li key={summary.person.actor_id}>
						<strong>{relationshipLabel(summary)}</strong> — {summary.lifecycle.label}.{" "}
						{summary.lifecycle.explanation}
					</li>
				))}
			</ul>
		</div>
	);
}

function ProjectWorktrees({ model }: Pick<ProjectRowDetailsProps, "model">) {
	const worktrees = model.project.worktrees ?? [];
	if (worktrees.length < 2) return null;
	return (
		<div className="settings-note">
			<strong>Worktrees</strong>
			<ul aria-label={`Worktrees for ${projectDisplayName(model.project)}`}>
				{worktrees.map((worktree) => (
					<li key={worktree.cwd}>{worktree.cwd}</li>
				))}
			</ul>
		</div>
	);
}

function ProjectWarnings({ model }: Pick<ProjectRowDetailsProps, "model">) {
	const messages = [
		...new Set(
			(model.project.guardrail_warnings ?? [])
				.filter((warning) => warning.severity === "warning")
				.map((warning) => withoutUnavailableAdvice(warning.message)),
		),
	];
	if (messages.length === 0) return null;
	return (
		<ul className="settings-note project-attention-note project-warning-list">
			{messages.map((message) => (
				<li key={message}>{message}</li>
			))}
		</ul>
	);
}

/** The details the row's cells don't already show, each once. Fields without a value are left out. */
function ProjectDetailsOverview({ model, view }: Pick<ProjectRowDetailsProps, "model" | "view">) {
	const { project } = model;
	const fields = detailFields(project, view).filter(([, value]) => value != null && value !== "");
	return (
		<>
			<ProjectSharingSummary model={model} />
			<ProjectWorktrees model={model} />
			{isPeerReceived(project) ? (
				<div className="settings-note">
					This Project came from another device, so you can't edit it here.
				</div>
			) : null}
			{project.identity_source === "unmapped" ? (
				<div className="settings-note">Sharing needs a path, Git remote, or workspace ID.</div>
			) : null}
			<ProjectWarnings model={model} />
			<dl className="project-detail-grid">
				{fields.map(([label, value]) => (
					<div className="project-detail-pair" key={label}>
						<dt>{label}</dt>
						<dd>{String(value)}</dd>
					</div>
				))}
			</dl>
		</>
	);
}

function ProjectSecondaryActions({
	callbacks,
	model,
}: Pick<DetailsContentProps, "callbacks" | "model">) {
	const { project } = model;
	return (
		<>
			{spaceSetInColumn(project.project) ? null : (
				<button
					className="settings-button"
					onClick={(event) =>
						callbacks.explainSpaceChange(projectHeading(project).title, event.currentTarget)
					}
					type="button"
				>
					Space change unavailable…
				</button>
			)}
			<button
				className="settings-button"
				disabled={project.session_count === 0}
				title={
					project.session_count === 0
						? "No sessions are available to reassign for this saved mapping."
						: undefined
				}
				onClick={(event) =>
					callbacks.explainProjectChange(project.workspace_identity, event.currentTarget)
				}
				type="button"
			>
				Project change unavailable…
			</button>
			<button
				className="settings-button danger"
				disabled={(project.memory_count ?? 0) === 0}
				onClick={() => void callbacks.forgetProject(project.workspace_identity)}
				type="button"
			>
				Forget local memories…
			</button>
		</>
	);
}

function ForgetConfirmation({
	callbacks,
	confirmationActionRef,
	model,
}: Pick<DetailsContentProps, "callbacks" | "confirmationActionRef" | "model">) {
	const confirmation = model.pendingForgetConfirmation;
	if (!confirmation) return null;
	const local = confirmation.localOwnedMemoryCount;
	const peer = confirmation.peerOwnedMemoryCount;
	const localText = `${local.toLocaleString()} local ${local === 1 ? "memory" : "memories"}`;
	const peerText =
		peer === 1
			? "1 memory from another device is excluded"
			: `${peer.toLocaleString()} memories from other devices are excluded`;
	return (
		<div className="settings-note project-guardrail-confirmation" role="alert">
			<strong>Forget local memories?</strong>
			<p>{`This marks ${localText} inactive on this device. ${peerText}.`}</p>
			<p>
				Earlier copies may still be readable on other devices. Their text stays in the database.
			</p>
			<button
				className="settings-button danger"
				onClick={() =>
					void callbacks.forgetProject(model.project.workspace_identity, { confirmed: true })
				}
				ref={confirmationActionRef}
				type="button"
			>
				Forget local memories
			</button>
			<button
				className="settings-button"
				onClick={() => callbacks.cancelProjectForgetConfirmation(model.project.workspace_identity)}
				type="button"
			>
				Cancel
			</button>
		</div>
	);
}

/** In an adopted group this device's admin shares through the coordinator. */
function ShareAction({ callbacks, model, view }: DetailsContentProps) {
	const { project } = model;
	const adopted = useAdoptedSharing();
	const name = project.project;
	if (adopted && name)
		return (
			<button
				className="settings-button"
				onClick={(event) => openShareProject(name, event.currentTarget)}
				type="button"
			>
				Share
			</button>
		);
	return (
		<button
			className="settings-button"
			disabled={!view.shareInventoryReady}
			onClick={() => callbacks.shareProject(project.workspace_identity)}
			title={view.shareInventoryReady ? undefined : "The complete project list is unavailable."}
			type="button"
		>
			{EXACT_PROJECT_SHARES_PAUSED ? PROJECT_SHARES_PAUSED_ACTION : "Share"}
		</button>
	);
}

function ProjectDetailsActions(props: DetailsContentProps) {
	const { callbacks, model } = props;
	const { project } = model;
	const assignable = isAssignable(project);
	const canShare =
		assignable &&
		project.memory_count != null &&
		!project.ambiguous_name &&
		!project.guardrail_warnings.some((warning) => warning.requires_confirmation);
	return (
		<div className="project-inventory-actions">
			{canShare ? <ShareAction {...props} /> : null}
			{assignable ? (
				<>
					<ProjectSecondaryActions callbacks={callbacks} model={model} />
					<ForgetConfirmation
						callbacks={callbacks}
						confirmationActionRef={props.confirmationActionRef}
						model={model}
					/>
				</>
			) : null}
		</div>
	);
}

export function ProjectRowDetails(props: ProjectRowDetailsProps) {
	const { detailsId, model, open, view } = props;
	return (
		<tr className="project-inventory-details-row" hidden={!open}>
			<td className="project-inventory-details-cell" colSpan={inventoryColumnCount()}>
				<div className="project-inventory-details" id={detailsId}>
					{open ? (
						<div className="project-inventory-details-body">
							<ProjectDetailsOverview model={model} view={view} />
							<ProjectDetailsActions {...props} />
						</div>
					) : null}
				</div>
			</td>
		</tr>
	);
}
