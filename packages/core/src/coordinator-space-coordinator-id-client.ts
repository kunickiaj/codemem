import { stripTrailingSlashes } from "./coordinator-actions.js";
import { requestJson } from "./sync-http-client.js";

export interface SpaceCoordinatorIdPreview {
	before: { scope: Record<string, unknown>; members: Record<string, unknown>[] };
	after: { scope: Record<string, unknown>; members: Record<string, unknown>[] };
	current_devices: string[];
	digest: string;
}

/**
 * The coordinator refused the change, or can't make it. It wrote nothing, unless `code` is
 * `coordinator_id_change_unavailable`, where only a new preview tells.
 */
export class SpaceCoordinatorIdError extends Error {
	constructor(
		readonly code: string,
		readonly ids: readonly string[],
	) {
		super(code);
		this.name = "SpaceCoordinatorIdError";
	}
}

const isRows = (value: unknown): value is SpaceCoordinatorIdPreview["before"] => {
	const { scope, members } = (value ?? {}) as Partial<SpaceCoordinatorIdPreview["before"]>;
	return typeof scope === "object" && scope !== null && Array.isArray(members);
};

const texts = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];

/** Previews the change, or writes the preview whose digest is given. */
export async function coordinatorSpaceCoordinatorIdAction(opts: {
	remoteUrl: string;
	adminSecret: string;
	groupId: string;
	scopeId: string;
	undo: boolean;
	digest?: string;
}): Promise<SpaceCoordinatorIdPreview> {
	const { remoteUrl, adminSecret, groupId, scopeId, undo, digest } = opts;
	const space = `${encodeURIComponent(groupId)}/scopes/${encodeURIComponent(scopeId)}`;
	const url = `${stripTrailingSlashes(remoteUrl)}/v1/admin/groups/${space}/coordinator-id`;
	const [status, payload] = await requestJson(
		"POST",
		digest === undefined ? `${url}/preview` : url,
		{
			headers: { "X-Codemem-Coordinator-Admin": adminSecret },
			body: digest === undefined ? { undo } : { undo, digest },
			timeoutS: 15,
			maxResponseBytes: 2_000_000,
		},
	);
	if (status !== 200) {
		const code = typeof payload?.error === "string" ? payload.error : "";
		// An older coordinator has no such route. Its 404 is plain text.
		const old = status === 404 && !/^[a-z_]+$/u.test(code);
		throw new SpaceCoordinatorIdError(old ? "coordinator_outdated" : code, texts(payload?.ids));
	}
	const { before, after, current_devices, digest: answered } = payload ?? {};
	if (!isRows(before) || !isRows(after) || typeof answered !== "string")
		throw new SpaceCoordinatorIdError("coordinator_id_change_unavailable", []);
	return { before, after, current_devices: texts(current_devices), digest: answered };
}
