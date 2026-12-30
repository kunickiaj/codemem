/* Viewer calls for sharing a Project that has no record, in an adopted group. */

import type { Follow } from "./admin-work";
import type { ProjectRecordPreview } from "./project-records";
import {
	commitAccessAt,
	type ManagedSpace,
	post,
	previewAccessAt,
	REVIEW_DEADLINE_MS,
	request,
	SAVE_DEADLINE_MS,
	type SpaceAccess,
	type SpaceAccessCommit,
	type SpaceAccessEdit,
	SpaceAccessError,
} from "./space-access";

const PATH = "/api/sync/new-project";

export type ShareStart =
	/** The Project has a record: its Space, and the Projects filed in it. */
	| { existing: { space: ManagedSpace; projects: string[] } }
	/** A Space with no members, waiting for who gets access. */
	| {
			setup: { id: string; name: string; reused: boolean; space: ManagedSpace };
			access: SpaceAccess;
	  };

export type NewSpaceStart = Extract<ShareStart, { setup: object }>;

export async function startProjectShare(projectName: string, follow?: Follow): Promise<ShareStart> {
	const failure = "Couldn't start sharing this Project. Reload the page and try again.";
	const body = await request<Partial<Record<"existing" | "setup" | "access", object>>>(
		PATH,
		failure,
		post({ project_name: projectName }),
		{ deadlineMs: SAVE_DEADLINE_MS, follow },
	);
	if (!body.existing && !(body.setup && body.access)) throw new SpaceAccessError(failure);
	return body as ShareStart;
}

const setupPath = (setupId: string) => `${PATH}/${encodeURIComponent(setupId)}`;

export const previewNewAccess = (setupId: string, edit: SpaceAccessEdit, follow?: Follow) =>
	previewAccessAt(`${setupPath(setupId)}/preview`, edit, follow);

export const saveNewAccess = (setupId: string, change: SpaceAccessCommit, follow?: Follow) =>
	commitAccessAt(`${setupPath(setupId)}/access`, change, follow);

export type RecordAdded =
	| { result: "recorded" }
	/** An earlier save without an answer added it, with other remotes than the ones sent now. */
	| { result: "recorded_earlier"; approvedRemotes: string[] };

export type RecordReview = { preview: ProjectRecordPreview } | RecordAdded;

interface RecordAnswer {
	preview?: ProjectRecordPreview;
	result?: unknown;
	approved_remotes?: unknown;
}

/** The added record that the answer names, or null when it names none. */
function addedFrom({ result, approved_remotes: remotes }: RecordAnswer): RecordAdded | null {
	if (result === "recorded") return { result };
	if (result !== "recorded_earlier" || !Array.isArray(remotes)) return null;
	return { result, approvedRemotes: remotes.map(String) };
}

export async function previewNewRecord(
	setupId: string,
	approvedRemotes: string[],
	follow?: Follow,
): Promise<RecordReview> {
	const failure = "Couldn't review the Project. Try again.";
	const body = await request<RecordAnswer>(
		`${setupPath(setupId)}/record/preview`,
		failure,
		post({ approved_remotes: approvedRemotes }),
		{ deadlineMs: REVIEW_DEADLINE_MS, follow },
	);
	const added = addedFrom(body);
	if (added) return added;
	if (!body.preview?.review_digest || !Array.isArray(body.preview.devices))
		throw new SpaceAccessError(failure);
	return { preview: body.preview };
}

export async function addNewRecord(
	setupId: string,
	preview: ProjectRecordPreview,
	follow?: Follow,
): Promise<RecordAdded> {
	const failure =
		"Couldn't confirm whether the Project was added. Reload the page to check the Space column.";
	const body = await request<RecordAnswer>(
		`${setupPath(setupId)}/record`,
		failure,
		post({
			approved_remotes: preview.proposed.approved_remotes,
			review_digest: preview.review_digest,
		}),
		{ deadlineMs: SAVE_DEADLINE_MS, follow },
	);
	const added = addedFrom(body);
	if (!added) throw new SpaceAccessError(failure);
	return added;
}
