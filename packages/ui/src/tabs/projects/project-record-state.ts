/**
 * The Projects tab's coordinator records (ADR 0009) and the record dialog open over the tab.
 * Records load once per inventory render and again after a change applies.
 */
import { signal } from "@preact/signals";
import {
	loadProjectRecords,
	type ProjectRecordList,
	type ProjectRecordListing,
	type ProjectRecordPreview,
} from "../../lib/api/project-records";

export const LOCAL_SPACE_ID = "local-default";

/**
 * `ready` shows the Space column. Without a coordinator, or before the list loads, the tab has
 * none. `stale` is an admin's cached list while the coordinator can't be reached.
 */
export type ProjectRecordsState =
	| { status: "loading" }
	| { status: "none" }
	| { status: "ready"; admin: boolean; stale: boolean; list: ProjectRecordList }
	| { status: "failed" };

export const projectRecordsState = signal<ProjectRecordsState>({ status: "loading" });

/** What the admin is choosing before the preview. */
export interface RecordDraft {
	projectName: string;
	scopeId: string | null;
	approvedRemotes: string[];
}

export type RecordDialog =
	| { kind: "choose"; draft: RecordDraft }
	| { kind: "preview"; draft: RecordDraft; preview: ProjectRecordPreview };

export const recordDialog = signal<RecordDialog | null>(null);

let loading: Promise<ProjectRecordsState> | null = null;

function listingState(listing: ProjectRecordListing): ProjectRecordsState {
	if (!listing.coordinator) return { status: "none" };
	const { records, scopes } = listing;
	return {
		status: "ready",
		admin: listing.admin,
		stale: listing.stale === true,
		list: { records, scopes },
	};
}

/** Whether the Projects tab shows its Space column. */
export function spaceColumnShown(): boolean {
	return projectRecordsState.value.status === "ready";
}

/** The Projects table's column count, for cells that span a whole row. */
export function inventoryColumnCount(): number {
	return spaceColumnShown() ? 8 : 7;
}

/** The Projects table's class, which adds the Space column to its grid when shown. */
export function inventoryTableClass(base: string): string {
	return spaceColumnShown() ? `${base} project-inventory-table-with-space` : base;
}

export function refreshProjectRecords(): Promise<ProjectRecordsState> {
	loading ??= loadProjectRecords()
		.then(listingState, (): ProjectRecordsState => ({ status: "failed" }))
		.then((state) => {
			projectRecordsState.value = state;
			loading = null;
			return state;
		});
	return loading;
}

/** A Space's name from the coordinator's list, else from this device's labels. */
export function spaceLabel(
	scopeId: string | null | undefined,
	localLabels: Record<string, string>,
): string {
	if (!scopeId || scopeId === LOCAL_SPACE_ID) return "This device only";
	const state = projectRecordsState.value;
	const listed =
		state.status === "ready"
			? state.list.scopes.find((scope) => scope.scope_id === scopeId)?.label
			: undefined;
	return listed ?? localLabels[scopeId] ?? scopeId;
}
