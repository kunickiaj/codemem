import { showGlobalNotice } from "../../lib/notice";
import { UNREACHABLE_MESSAGE } from "./project-record-copy";
import {
	projectRecordsState,
	recordDialog,
	refreshProjectRecords,
	spaceLabel,
} from "./project-record-state";

interface ProjectSpaceCellProps {
	/** The Project name records use, or null for a row without one. */
	projectName: string | null;
	scopeLabels: Record<string, string>;
	/** The id of the row's title, so each Choose Space button names its Project. */
	titleId?: string;
}

function recordFor(projectName: string) {
	const state = projectRecordsState.value;
	if (state.status !== "ready") return null;
	return state.list.records.find((record) => record.project_name === projectName) ?? null;
}

/**
 * Opens Choose Space with the record as the coordinator has it now. A Split Projects item lists its
 * memories with no recorded remote, and opens on its suggested Space only when the Project has no
 * record: the review's suggestion was read earlier, and the record just read is current.
 */
export async function openChooseSpace(
	projectName: string,
	review?: { suggestedScopeId: string | null; unknownRemoteMemories: number },
): Promise<void> {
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
 * The Space column: the Space the coordinator's record files this Project in, and the admin's way
 * to change it. Without a coordinator the tab has no Space column, so this renders nothing.
 */
export function ProjectSpaceCell({ projectName, scopeLabels, titleId }: ProjectSpaceCellProps) {
	const state = projectRecordsState.value;
	if (state.status !== "ready") return null;
	return (
		<td className="project-inventory-cell project-inventory-space" data-label="Space">
			{projectName ? (
				<span className="project-inventory-space-name">
					{spaceLabel(recordFor(projectName)?.scope_id, scopeLabels)}
				</span>
			) : null}
			{projectName && !state.admin ? (
				<span className="project-inventory-space-note tertiary small">Coordinator admin only</span>
			) : null}
			{projectName && state.admin ? (
				<button
					aria-describedby={titleId}
					className="settings-button project-space-action"
					onClick={() => void openChooseSpace(projectName)}
					type="button"
				>
					Choose Space
				</button>
			) : null}
		</td>
	);
}
