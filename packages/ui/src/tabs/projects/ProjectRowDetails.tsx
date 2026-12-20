import { displayProjectRemote } from "@codemem/core/recipient-policy-contract";
import type { RefObject } from "preact";
import { useEffect, useState } from "preact/hooks";
import { NativeSelect } from "../../components/primitives/native-select";
import type {
	ProjectInventoryCallbacks,
	ProjectInventoryProjectViewModel,
	ProjectsInventoryViewModel,
} from "../projects-inventory-model";
import { inventoryColumnCount, recordFor } from "./project-record-state";
import {
	detailFields,
	firstScopeSelection,
	isAssignable,
	isPeerReceived,
	projectDomId,
	relationshipLabel,
	scopeSummary,
} from "./project-view";
import { SpaceOptions } from "./SpaceOptions";

interface ProjectRowDetailsProps {
	callbacks: ProjectInventoryCallbacks;
	confirmationActionRef: RefObject<HTMLButtonElement>;
	/** The id the row's Show details button controls. */
	detailsId: string;
	model: ProjectInventoryProjectViewModel;
	open: boolean;
	selectRef: RefObject<HTMLSelectElement>;
	view: ProjectsInventoryViewModel;
}

type DetailsContentProps = Omit<ProjectRowDetailsProps, "detailsId" | "open"> & {
	currentAssignable: boolean;
	scopeId: string;
	setScopeId: (scopeId: string) => void;
};

function GuardrailHeading({ code }: { code: string }) {
	const labels: Record<string, string> = {
		basename_collision_review: "Name collision",
		broad_org_domain_pattern: "Broad mapping",
		home_directory_org_domain_pattern: "Broad mapping",
		scope_reassignment_old_copies: "Space change",
		unknown_project_local_only: "Current behavior",
	};
	return <strong>{labels[code] ?? "Review item"}: </strong>;
}

function ProjectSharingSummary({ model }: Pick<ProjectRowDetailsProps, "model">) {
	const { project } = model;
	if (!project.sharing?.length) return null;
	return (
		<div className="settings-note project-sharing-summary">
			<strong>Project sharing</strong>
			<ul aria-label={`People sharing ${displayProjectRemote(project.display_project)}`}>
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
			<ul aria-label={`Worktrees for ${displayProjectRemote(model.project.display_project)}`}>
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
				.map((warning) => warning.message),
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
				<div className="settings-note">Edit on the source device.</div>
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

function ProjectSpaceSelect(props: DetailsContentProps) {
	const { callbacks, currentAssignable, model, scopeId, selectRef, setScopeId, view } = props;
	const { project } = model;
	const selectId = projectDomId("project-domain", model.key);
	const saveDisabled = !scopeId || (scopeId === project.resolved_scope_id && !currentAssignable);
	const saveLabel =
		project.suggested_scope_id && scopeId === project.suggested_scope_id
			? "Confirm suggestion"
			: "Save Space";
	return (
		<>
			<label className="sr-only" htmlFor={selectId}>
				Space for {displayProjectRemote(project.display_project)}
			</label>
			<NativeSelect
				className="project-domain-select"
				id={selectId}
				onBlur={callbacks.onSpaceSelectBlur}
				onChange={(event) => {
					setScopeId(event.currentTarget.value);
					callbacks.setProjectScopeDraft(project.workspace_identity, event.currentTarget.value);
				}}
				ref={selectRef}
				value={scopeId}
			>
				{!currentAssignable && project.resolved_scope_id ? (
					<option disabled value={project.resolved_scope_id}>
						{scopeSummary(project.resolved_scope_id, view)} — not assignable
					</option>
				) : null}
				<SpaceOptions groups={view.scopeGroups} />
			</NativeSelect>
			<button
				className="settings-button"
				disabled={saveDisabled}
				onClick={() => void callbacks.saveProjectScope(project.workspace_identity, scopeId)}
				type="button"
			>
				{saveLabel}
			</button>
		</>
	);
}

function ProjectSecondaryActions({
	callbacks,
	model,
	view,
}: Pick<DetailsContentProps, "callbacks" | "model" | "view">) {
	const { project } = model;
	return (
		<>
			<button
				className="settings-button"
				onClick={() => void callbacks.keepProjectLocal(project.workspace_identity)}
				type="button"
			>
				Keep local-only
			</button>
			<button
				className="settings-button"
				disabled={
					!view.accessChangesAllowed ||
					project.mapping_id == null ||
					project.resolution_reason !== "exact_mapping"
				}
				onClick={() => void callbacks.removeProjectScope(project.workspace_identity)}
				type="button"
			>
				Remove mapping
			</button>
			<button
				className="settings-button"
				disabled={project.session_count === 0}
				title={
					project.session_count === 0
						? "No sessions are available to reassign for this saved mapping."
						: undefined
				}
				onClick={() => void callbacks.reassignProject(project.workspace_identity)}
				type="button"
			>
				Change project…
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

function SpaceConfirmation({
	callbacks,
	confirmationActionRef,
	model,
}: Pick<DetailsContentProps, "callbacks" | "confirmationActionRef" | "model">) {
	const confirmation = model.pendingConfirmation;
	if (!confirmation) return null;
	return (
		<div
			className="settings-note project-guardrail-confirmation project-space-guardrail-confirmation"
			role="alert"
		>
			<strong>Confirmation required before saving this Space.</strong>
			<p>
				Codemem can save this change after you acknowledge the checks below. Verify the workspace
				details, then confirm to complete the save.
			</p>
			<ul>
				{confirmation.warnings.map((warning) => (
					<li key={`${warning.code}:${warning.message}`}>
						<GuardrailHeading code={warning.code} />
						<span>{warning.message}</span>
					</li>
				))}
			</ul>
			<button
				className="settings-button"
				onClick={() => void callbacks.confirmProjectScope(model.project.workspace_identity)}
				ref={confirmationActionRef}
				type="button"
			>
				I understand, save Space
			</button>
			<button
				className="settings-button"
				onClick={() => callbacks.cancelProjectScopeConfirmation(model.project.workspace_identity)}
				type="button"
			>
				Cancel
			</button>
		</div>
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
			<p>{`This deletes ${localText} from this device. ${peerText}.`}</p>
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

function ProjectDetailsActions(props: DetailsContentProps) {
	const { callbacks, model, view } = props;
	const { project } = model;
	const assignable = isAssignable(project);
	const canShare =
		assignable &&
		project.memory_count != null &&
		!project.ambiguous_name &&
		!project.guardrail_warnings.some((warning) => warning.requires_confirmation);
	return (
		<div className="project-inventory-actions">
			{canShare ? (
				<button
					className="settings-button"
					disabled={!view.shareInventoryReady}
					onClick={() => callbacks.shareProject(project.workspace_identity)}
					title={view.shareInventoryReady ? undefined : "The complete project list is unavailable."}
					type="button"
				>
					Share
				</button>
			) : null}
			{assignable ? (
				<>
					{/* A Project with a coordinator record files into the record's Space: Choose Space changes it. */}
					{recordFor(project.project) ? null : <ProjectSpaceSelect {...props} />}
					<ProjectSecondaryActions callbacks={callbacks} model={model} view={view} />
					<SpaceConfirmation
						callbacks={callbacks}
						confirmationActionRef={props.confirmationActionRef}
						model={model}
					/>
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
	const { project } = model;
	const [scopeId, setScopeId] = useState(() =>
		firstScopeSelection(project, model.draftScopeId, view),
	);
	useEffect(() => {
		setScopeId(firstScopeSelection(project, model.draftScopeId, view));
	}, [model.draftScopeId, project, view]);
	const currentAssignable = view.scopeGroups.some((group) =>
		group.scopes.some((scope) => scope.scope_id === project.resolved_scope_id),
	);
	return (
		<tr className="project-inventory-details-row" hidden={!open}>
			<td className="project-inventory-details-cell" colSpan={inventoryColumnCount()}>
				<div className="project-inventory-details" id={detailsId}>
					<div className="project-inventory-details-body">
						<ProjectDetailsOverview model={model} view={view} />
						<ProjectDetailsActions
							{...props}
							currentAssignable={currentAssignable}
							scopeId={scopeId}
							setScopeId={setScopeId}
						/>
					</div>
				</div>
			</td>
		</tr>
	);
}
