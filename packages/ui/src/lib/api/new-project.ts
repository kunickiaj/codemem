/* Viewer calls for sharing a Project that has no record, in an adopted group. */

import type { ProjectRecordPreview } from "./project-records";
import {
	commitAccessAt,
	type ManagedSpace,
	post,
	previewAccessAt,
	request,
	type SpaceAccess,
	type SpaceAccessCommit,
	type SpaceAccessEdit,
	SpaceAccessError,
} from "./space-access";

const PATH = "/api/sync/new-project";

export type ShareStart =
	/** The Project has a record: its Space, and the other Projects in it. */
	| { existing: { space: ManagedSpace; otherProjects: string[] } }
	/** A Space with no members, waiting for who gets access. */
	| { setup: { id: string; name: string; reused: boolean }; access: SpaceAccess };

export type NewSpaceStart = Extract<ShareStart, { setup: object }>;

export async function startProjectShare(projectName: string): Promise<ShareStart> {
	const failure = "Couldn't start sharing this Project. Reload the page and try again.";
	const body = await request<Partial<Record<"existing" | "setup" | "access", object>>>(
		PATH,
		failure,
		post({ project_name: projectName }),
	);
	if (!body.existing && !(body.setup && body.access)) throw new SpaceAccessError(failure);
	return body as ShareStart;
}

const setupPath = (setupId: string) => `${PATH}/${encodeURIComponent(setupId)}`;

export const previewNewAccess = (setupId: string, edit: SpaceAccessEdit) =>
	previewAccessAt(`${setupPath(setupId)}/preview`, edit);

export const saveNewAccess = (setupId: string, change: SpaceAccessCommit) =>
	commitAccessAt(`${setupPath(setupId)}/access`, change);

export type RecordReview = { preview: ProjectRecordPreview } | { result: "recorded" };

export async function previewNewRecord(
	setupId: string,
	approvedRemotes: string[],
): Promise<RecordReview> {
	const failure = "Couldn't review the Project. Try again.";
	const body = await request<{ preview?: ProjectRecordPreview; result?: unknown }>(
		`${setupPath(setupId)}/record/preview`,
		failure,
		post({ approved_remotes: approvedRemotes }),
	);
	if (body.result === "recorded") return { result: "recorded" };
	if (!body.preview?.review_digest || !Array.isArray(body.preview.devices))
		throw new SpaceAccessError(failure);
	return { preview: body.preview };
}

export async function addNewRecord(setupId: string, preview: ProjectRecordPreview) {
	const failure =
		"Couldn't confirm whether the Project was added. Reload the page to check the Space column.";
	const body = await request<{ result?: unknown }>(
		`${setupPath(setupId)}/record`,
		failure,
		post({
			approved_remotes: preview.proposed.approved_remotes,
			review_digest: preview.review_digest,
		}),
	);
	if (body.result !== "recorded") throw new SpaceAccessError(failure);
}
