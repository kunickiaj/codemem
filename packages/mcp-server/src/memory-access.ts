import { randomUUID } from "node:crypto";
import {
	type CreatedMemory,
	inOneSnapshot,
	type MemoryFilters,
	type MemoryItemResponse,
	type MemoryStore,
	PROJECT_NAME_SOURCE_METADATA_KEY,
	toJson,
	withAuthorChecks,
} from "@codemem/core";
import { resolveWriteProject } from "./project-scope.js";

/**
 * Memories as an answer may show them: a name from another device only where the check confirmed
 * it. Read and checked together, so that both are about the same text.
 */
export function readForAnswer<T extends Parameters<typeof withAuthorChecks>[2][number]>(
	store: MemoryStore,
	read: () => T[],
) {
	return inOneSnapshot(store.db, () => withAuthorChecks(store.db, store.deviceId, read()));
}

export function getMemoryForMcp(
	store: MemoryStore,
	memoryId: number,
	filters?: MemoryFilters,
): MemoryItemResponse | null {
	const rows = store.timeline(null, memoryId, 0, 0, filters ?? null);
	return rows.find((row) => row.id === memoryId) ?? null;
}

export function getManyForMcp(
	store: MemoryStore,
	ids: number[],
	filters?: MemoryFilters,
): MemoryItemResponse[] {
	if (ids.length === 0) return [];
	const results: MemoryItemResponse[] = [];
	for (const id of ids) {
		const item = getMemoryForMcp(store, id, filters);
		if (item) results.push(item);
	}
	return results;
}

export function forgetMemoryForMcp(
	store: MemoryStore,
	memoryId: number,
	filters?: MemoryFilters,
): boolean {
	return store.forgetForUser(memoryId, {
		onlyIf: () => store.matchesForForget(memoryId, filters),
	});
}

export interface RememberMemoryForMcpInput {
	kind: string;
	title: string;
	body: string;
	confidence: number;
	project?: string | null;
	visibility?: "private" | "shared";
}

export interface RememberMemoryForMcpContext {
	cwd?: string;
	user?: string;
	envProject?: string | null;
	now?: () => string;
}

export function rememberMemoryForMcp(
	store: MemoryStore,
	input: RememberMemoryForMcpInput,
	context: RememberMemoryForMcpContext = {},
): { memId: number; title: string; body: string } {
	const createdMemories: CreatedMemory[] = [];
	const result = store.db.transaction(() => {
		const now = context.now?.() ?? new Date().toISOString();
		const user = context.user ?? process.env.USER ?? "unknown";
		const cwd = context.cwd ?? process.cwd();
		const project = resolveWriteProject({
			project: input.project,
			envProject: context.envProject,
		});

		// A write's Project is always named on purpose: by the caller or CODEMEM_PROJECT.
		const metadata = toJson(
			project ? { mcp: true, [PROJECT_NAME_SOURCE_METADATA_KEY]: "chosen" } : { mcp: true },
		);
		const sessionInfo = store.db
			.prepare(
				`INSERT INTO sessions(started_at, ended_at, cwd, project, user, tool_version, metadata_json, import_key)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(now, now, cwd, project, user, "mcp-ts", metadata, randomUUID());
		const sessionId = Number(sessionInfo.lastInsertRowid);

		const memId = store.rememberForUser(
			sessionId,
			input.kind,
			input.title,
			input.body,
			input.confidence,
			undefined,
			input.visibility && { visibility: input.visibility },
			{ createdMemories },
		);
		if (!getMemoryForMcp(store, memId)) {
			throw new Error("unauthorized_scope");
		}

		store.db
			.prepare("UPDATE sessions SET ended_at = ?, metadata_json = ? WHERE id = ?")
			.run(context.now?.() ?? new Date().toISOString(), metadata, sessionId);

		return { memId, title: input.title, body: input.body };
	})();
	store.enqueueCommittedVectorWrites(createdMemories);
	return result;
}
