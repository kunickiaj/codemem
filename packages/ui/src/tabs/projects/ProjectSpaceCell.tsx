import type { KeptLocalProject } from "../../lib/api/project-records";
import { showGlobalNotice } from "../../lib/notice";
import {
	KEPT_LOCAL_TITLE,
	keptLocalStep,
	MEMBER_SPACE_NOTE,
	NO_SPACE_CHOSEN,
	STALE_SPACE_NOTE,
	UNREACHABLE_MESSAGE,
} from "./project-record-copy";
import {
	keptLocalProjects,
	projectRecordsState,
	projectSharingPaused,
	recordDialog,
	recordFor,
	refreshProjectRecords,
	rememberDialogTrigger,
	spaceLabel,
	spacesEditable,
} from "./project-record-state";

interface ProjectSpaceCellProps {
	/** The Project name records use, or null for a row without one. */
	projectName: string | null;
	scopeLabels: Record<string, string>;
}

/**
 * Opens Choose Space with the record as the coordinator has it now. A Split Projects item lists its
 * memories with no recorded remote, and opens on its suggested Space only when the Project has no
 * record: the review's suggestion was read earlier, and the record just read is current.
 */
export async function openChooseSpace(
	projectName: string,
	options: {
		review?: { suggestedScopeId: string | null; unknownRemoteMemories: number };
		/** The control that opened it, which takes focus back when the dialog closes. */
		trigger?: HTMLElement;
	} = {},
): Promise<void> {
	const { review, trigger } = options;
	rememberDialogTrigger(projectName, trigger ?? null);
	const state = await refreshProjectRecords();
	if (state.status !== "ready" || !state.admin || state.stale) {
		if (state.status !== "none") showGlobalNotice(UNREACHABLE_MESSAGE, "warning");
		return;
	}
	const record = recordFor(projectName);
	recordDialog.value = {
		kind: "choose",
		draft: {
			projectName,
			scopeId: record?.scope_id ?? review?.suggestedScopeId ?? null,
			approvedRemotes: record?.approved_remotes ?? [],
		},
		unknownRemoteMemories: review?.unknownRemoteMemories ?? 0,
	};
}

/**
 * The one note the Space column needs, or null: why its names can't be changed here. Without a
 * coordinator the tab has no Space column and no note.
 */
export function spaceColumnNote(): string | null {
	const state = projectRecordsState.value;
	if (state.status !== "ready") return null;
	if (!state.admin) return MEMBER_SPACE_NOTE;
	return state.stale ? STALE_SPACE_NOTE : null;
}

function SpaceName({
	projectName,
	scopeLabels,
}: {
	projectName: string;
	scopeLabels: Record<string, string>;
}) {
	const record = recordFor(projectName);
	const paused = !record && projectSharingPaused(projectName);
	const space = paused ? NO_SPACE_CHOSEN : spaceLabel(record?.scope_id, scopeLabels);
	if (!spacesEditable()) return <span className="project-inventory-space-name">{space}</span>;
	return (
		<button
			aria-haspopup="dialog"
			aria-label={`${space}, choose Space for ${projectName}`}
			className="project-space-name-action"
			data-project-space-trigger={projectName}
			onClick={(event) => void openChooseSpace(projectName, { trigger: event.currentTarget })}
			type="button"
		>
			{space}
		</button>
	);
}

/**
 * Whether the listed record already does what the step asks. This device files by it after its
 * next sync, and until then the report still names the Project.
 */
function recordCovers({ project_name, reason, remote }: KeptLocalProject): boolean {
	const record = recordFor(project_name);
	if (reason === "no_record") return record !== null;
	if (reason !== "remote_not_approved" || !remote) return false;
	return record?.approved_remotes.includes(remote) ?? false;
}

/** Says that the Project's new memories aren't shared, and what changes that. */
function KeptLocalNote({ projectName }: { projectName: string }) {
	const item = keptLocalProjects.value.find((kept) => kept.project_name === projectName);
	if (!item || recordCovers(item)) return null;
	return (
		<span className="project-space-kept-local">
			<strong>{KEPT_LOCAL_TITLE}</strong>
			{keptLocalStep(item, spacesEditable())}
		</span>
	);
}

/**
 * The Space column: the Space the coordinator's record files this Project in. An admin with
 * current records changes it from the name. Without a coordinator the tab has no Space column, so
 * this renders nothing.
 */
export function ProjectSpaceCell({ projectName, scopeLabels }: ProjectSpaceCellProps) {
	if (projectRecordsState.value.status !== "ready") return null;
	return (
		<td className="project-inventory-cell project-inventory-space" data-label="Space">
			{projectName ? (
				<>
					<SpaceName projectName={projectName} scopeLabels={scopeLabels} />
					<KeptLocalNote projectName={projectName} />
				</>
			) : null}
		</td>
	);
}
