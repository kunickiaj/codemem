/**
 * The Projects tab's coordinator records (ADR 0009) and the record dialog open over the tab.
 * Records load once per inventory render and again after a change applies.
 */
import { batch, signal } from "@preact/signals";
import {
	type KeptLocalProject,
	loadKeptLocalProjects,
	loadProjectRecords,
	loadSplitReview,
	type ProjectRecordList,
	type ProjectRecordListing,
	type ProjectRecordPreview,
	type SplitReview,
	type SplitReviewItem,
} from "../../lib/api/project-records";
import type { ReadRequestOptions } from "../../lib/read-request";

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
	/** `unknownRemoteMemories` counts the Project's memories with no recorded Git remote. */
	| { kind: "choose"; draft: RecordDraft; unknownRemoteMemories?: number }
	| { kind: "preview"; draft: RecordDraft; preview: ProjectRecordPreview };

export const recordDialog = signal<RecordDialog | null>(null);

type SplitReviewState =
	| { status: "hidden" }
	| { status: "unavailable" }
	| ({ status: "ready" } & SplitReview);

export const splitReviewState = signal<SplitReviewState>({ status: "hidden" });

/** The Projects whose new memories stay on this device. Health and the Project's row name them. */
export const keptLocalProjects = signal<KeptLocalProject[]>([]);

/** A failed read shows no Project rather than one a record may have filed since. */
const readKeptLocal = (options?: ReadRequestOptions) =>
	loadKeptLocalProjects(options).catch((): KeptLocalProject[] => []);

export async function refreshKeptLocalProjects(options: ReadRequestOptions = {}): Promise<void> {
	const items = await readKeptLocal(options);
	if (!options.signal?.aborted) keptLocalProjects.value = items;
}

let loading: Promise<ProjectRecordsState> | null = null;
let latestLoad = 0;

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

/** The Project's coordinator record, or null without one or before the records load. */
export function recordFor(projectName: string) {
	const state = projectRecordsState.value;
	if (state.status !== "ready") return null;
	return state.list.records.find((record) => record.project_name === projectName) ?? null;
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

async function loadReview(state: ProjectRecordsState): Promise<SplitReviewState> {
	if (state.status === "failed") return { status: "unavailable" };
	if (state.status !== "ready") return { status: "hidden" };
	try {
		return { status: "ready", ...(await loadSplitReview()) };
	} catch {
		return { status: "unavailable" };
	}
}

/**
 * Reads the records and the Split Projects list, which a record change can also change. With
 * `recent`, which is for the page's own refresh, a read under way or a recent answer will do.
 * Without it, as before a change and after one, the records are read again.
 */
export function refreshProjectRecords({ recent = false } = {}): Promise<ProjectRecordsState> {
	if (recent && loading) return loading;
	const load = ++latestLoad;
	loading = loadProjectRecords({ recent })
		.then(listingState, (): ProjectRecordsState => ({ status: "failed" }))
		.then(async (state) => {
			const [review, keptLocal] = await Promise.all([loadReview(state), readKeptLocal()]);
			// A read that started later has newer answers, which this one must not replace.
			if (load !== latestLoad) return loading ?? projectRecordsState.value;
			// Publish the results together so polling never pairs old rows with new permissions.
			batch(() => {
				projectRecordsState.value = state;
				splitReviewState.value = review;
				keptLocalProjects.value = keptLocal;
			});
			loading = null;
			return state;
		});
	return loading;
}

const THIS_DEVICE_ONLY = "This device only";

/**
 * The device-local Space's name. The server names it for the coordinator setting it reads, while
 * the Space column appears only when the record listing reports a coordinator, and the two reads
 * can disagree. Every Projects tab surface uses this one name: **This device only** whenever the
 * records report a coordinator, else the name the server gave.
 */
export function localSpaceLabel(serverLabel: string | undefined): string {
	if (projectRecordsState.value.status === "ready") return THIS_DEVICE_ONLY;
	return serverLabel || THIS_DEVICE_ONLY;
}

/** A Space's name from the coordinator's list, else from this device's labels. */
export function spaceLabel(
	scopeId: string | null | undefined,
	localLabels: Record<string, string>,
): string {
	if (!scopeId || scopeId === LOCAL_SPACE_ID) return localSpaceLabel(localLabels[LOCAL_SPACE_ID]);
	const state = projectRecordsState.value;
	const listed =
		state.status === "ready"
			? state.list.scopes.find((scope) => scope.scope_id === scopeId)?.label
			: undefined;
	return listed ?? localLabels[scopeId] ?? scopeId;
}

/**
 * Whether a Project in Split Projects has shared memories but no record. Devices send nothing for
 * it until an admin chooses its Space, though its memories still sit in a shared one.
 */
export function sharingPaused(item: SplitReviewItem): boolean {
	return (
		item.record_scope_id === null && item.spaces.some((space) => space.scope_id !== LOCAL_SPACE_ID)
	);
}

/** Whether Split Projects lists this Project with its sharing paused. */
export function projectSharingPaused(projectName: string): boolean {
	const review = splitReviewState.value;
	return (
		review.status === "ready" &&
		review.items.some((item) => item.project_name === projectName && sharingPaused(item))
	);
}

/** Whether this device can open Choose Space from the Space column: an admin with current records. */
export function spacesEditable(): boolean {
	const state = projectRecordsState.value;
	return state.status === "ready" && state.admin && !state.stale;
}

/**
 * Whether the Space column settles a Project's Space: the coordinator has a record of it, or this
 * device can choose one there. Otherwise the Project's folders decide its Space.
 */
export function spaceSetInColumn(projectName: string | null): boolean {
	if (!projectName) return false;
	return recordFor(projectName) !== null || spacesEditable();
}

/**
 * The control that opened the record dialog, so focus can return to it when the dialog closes.
 * A refresh can replace that control, so the Space column's trigger for the same Project stands in.
 */
let dialogTrigger: { element: HTMLElement | null; projectName: string } | null = null;

export function rememberDialogTrigger(projectName: string, element: HTMLElement | null): void {
	dialogTrigger = { element, projectName };
}

export function returnFocusToDialogTrigger(): void {
	const trigger = dialogTrigger;
	dialogTrigger = null;
	if (!trigger) return;
	if (trigger.element?.isConnected) {
		trigger.element.focus();
		return;
	}
	const standIn = [...document.querySelectorAll<HTMLElement>("[data-project-space-trigger]")].find(
		(element) => element.dataset.projectSpaceTrigger === trigger.projectName,
	);
	standIn?.focus();
}
