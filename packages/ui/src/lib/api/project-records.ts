import type { ReadRequestOptions } from "../read-request";
import { payloadError, readJsonPayload } from "./internal";

const PATH = "/api/sync/project-records/v1";

export interface ProjectRecord {
	project_name: string;
	scope_id: string;
	approved_remotes: string[];
	revision: number;
}

export interface ProjectRecordList {
	records: ProjectRecord[];
	scopes: Array<{ scope_id: string; label: string }>;
}

/**
 * The Projects tab's records. Without a coordinator there are none. A member without the admin
 * secret gets the records this device cached, and so does an admin while the coordinator can't
 * be reached (`stale`).
 */
export type ProjectRecordListing =
	| { coordinator: false }
	| ({ coordinator: true; admin: boolean; stale?: boolean } & ProjectRecordList);

export interface DetectedRemote {
	remote: string;
	memories: number;
}

type Access = "gains" | "loses";

/** The server's preview of a record change (ADR 0009 Decision 2). */
export interface ProjectRecordPreview {
	project_name: string;
	current: { scope_id: string; approved_remotes: string[]; revision: number } | null;
	proposed: { scope_id: string | null; approved_remotes: string[] };
	/** Other Spaces the change notifies, which the confirmation repeats. */
	source_scope_ids: string[];
	unchanged: boolean;
	devices: Array<{
		device_id: string;
		name: string | null;
		access: Access;
		memories: number | null;
	}>;
	people: Array<{ identity_id: string; access: Access; devices: string[] }>;
	teams: Array<{ team_id: string; name: string; gains: string[]; loses: string[] }>;
	authors: Array<{
		device_id: string;
		name: string | null;
		memories: number | null;
		status: "online" | "offline" | "retired";
	}>;
	uncounted_devices: Array<{ device_id: string; name: string | null }>;
	older_clients: Array<{ device_id: string; name: string | null; scope_id: string }>;
	unknown: string[];
	/** Whether the coordinator says who would receive the Project. When false it can't be applied. */
	recipients_verified: boolean;
	/** The coordinator is older: it won't check the Spaces' access revisions when it saves. */
	access_unchecked?: boolean;
	/** Names this change and its recipients. The server refuses it once either has changed. */
	review_digest: string;
}

export interface ProjectRecordProposal {
	projectName: string;
	scopeId: string | null;
	approvedRemotes: string[];
}

/** A failed request, named by the server's error code. */
export class ProjectRecordError extends Error {}

async function request<T>(path: string, body?: unknown): Promise<T> {
	const response = await fetch(`${PATH}${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers: body === undefined ? undefined : { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const { payload } = await readJsonPayload<T & { error?: string }>(response);
	if (!response.ok || !payload)
		throw new ProjectRecordError(payloadError(payload) || "coordinator_unavailable");
	return payload;
}

const changeBody = (proposal: ProjectRecordProposal) => ({
	project_name: proposal.projectName,
	scope_id: proposal.scopeId,
	approved_remotes: proposal.approvedRemotes,
});

/** With `recent`, an answer that the Viewer read in the last 30 seconds will do. */
export function loadProjectRecords({ recent = false } = {}): Promise<ProjectRecordListing> {
	return request<ProjectRecordListing>(recent ? "?recent=1" : "");
}

/** A Project whose new memories stay on this device although they look shared. */
export interface KeptLocalProject {
	project_name: string;
	/** Shared memories of the last 30 days that stayed on this device. */
	memories: number;
	newest_at: string;
	reason: "no_record" | "groups_disagree" | "no_access" | "folder_name" | "remote_not_approved";
	name_source: "chosen" | "remote" | "folder";
	/** The repository remote the name was derived from, which the record must approve. */
	remote: string | null;
}

export async function loadKeptLocalProjects(
	options: ReadRequestOptions = {},
): Promise<KeptLocalProject[]> {
	const response = await fetch(`${PATH}/kept-local`, { signal: options.signal });
	const { payload } = await readJsonPayload<{ items?: KeptLocalProject[] }>(response);
	if (!response.ok || !payload?.items) throw new ProjectRecordError("kept_local_unavailable");
	return payload.items;
}

/** A Project whose memories on this device are split across Spaces (ADR 0009 Decision 8). */
export interface SplitReviewItem {
	project_name: string;
	record_scope_id: string | null;
	spaces: Array<{ scope_id: string; label: string | null; memories: number }>;
	/** A null remote counts memories whose session recorded no Git remote. */
	remotes: Array<{ remote: string | null; memories: number }>;
	suggested_scope_id: string | null;
	suggestion_source: "record" | "committed_move" | "mapping" | null;
	/** The record's approved remotes, then each known remote above. */
	resolve_remotes: string[];
	/** The Spaces besides the suggested one where this device's own memories sit. */
	resolve_source_spaces: string[];
	/** Whether the record already names the Space and approves every known remote. */
	record_matches: boolean;
	can_write_records: boolean;
}

export interface SplitReview {
	items: SplitReviewItem[];
	/** How many memories the items don't count, because this device can't read them. */
	unreadable: number;
}

export async function loadSplitReview(): Promise<SplitReview> {
	const { items, unreadable } = await request<{ items?: unknown; unreadable?: unknown }>("/review");
	return {
		items: Array.isArray(items) ? (items as SplitReviewItem[]) : [],
		unreadable: Number(unreadable) || 0,
	};
}

export async function loadDetectedRemotes(projectName: string): Promise<DetectedRemote[]> {
	const query = new URLSearchParams({ project: projectName });
	return (await request<{ remotes: DetectedRemote[] }>(`/remotes?${query}`)).remotes;
}

export async function previewProjectRecord(
	proposal: ProjectRecordProposal,
): Promise<ProjectRecordPreview> {
	return (await request<{ preview: ProjectRecordPreview }>("/preview", changeBody(proposal)))
		.preview;
}

/** Writes the previewed change for the revision and recipients the preview showed. */
export async function applyProjectRecord(
	preview: ProjectRecordPreview,
): Promise<"recorded" | "unchanged"> {
	const body = {
		project_name: preview.project_name,
		scope_id: preview.proposed.scope_id,
		approved_remotes: preview.proposed.approved_remotes,
		expected_revision: preview.current?.revision ?? null,
		source_scope_ids: preview.source_scope_ids,
		review_digest: preview.review_digest,
	};
	return (await request<{ result: "recorded" | "unchanged" }>("/apply", body)).result;
}
