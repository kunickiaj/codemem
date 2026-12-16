import { randomUUID } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import {
	findConfirmationRevision,
	isConfirmationScopeCurrent,
	type LearningConfirmationInput,
} from "./learning-confirmation-store.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { getSummaryMetadata, isSummaryLikeMemory } from "./summary-memory.js";

type SourceDraft = {
	memoryId: number;
	sourceKind: LearningConfirmationInput["kind"];
	excerpt: string;
	conditions: {
		taskKey: string;
		tool: string;
		toolVersion: string;
		branch?: string;
		environment?: string;
	};
	validUntil: string | null;
};
export type SourceOperation = SourceDraft &
	(
		| { kind: "previewSource" }
		| {
				kind: "confirmSource";
				memoryRev: number;
				validFrom: string;
				requestKey: string;
				previewToken: string;
		  }
	);

// Match textarea line endings but always bind the exact stored UTF-16 range.
function uniqueSpan(body: string, excerpt: string) {
	const normalized = body.replace(/\r\n?/g, "\n");
	const selected = excerpt.replace(/\r\n?/g, "\n");
	const at = normalized.indexOf(selected);
	if (at < 0 || at !== normalized.lastIndexOf(selected)) return null;
	let offset = 0;
	const advance = () => {
		offset += body.startsWith("\r\n", offset) ? 2 : 1;
	};
	for (let i = 0; i < at; i++) advance();
	const start = offset;
	for (let i = 0; i < selected.length; i++) advance();
	return { start, end: offset, expectedExcerpt: body.slice(start, offset) };
}

function confirmation(
	repositoryIdentity: string,
	operation: SourceOperation,
	body: string,
	memoryRev: number,
): LearningConfirmationInput | null {
	const { memoryId, sourceKind, excerpt, conditions, validUntil } = operation;
	const span = uniqueSpan(body, excerpt);
	if (!span) return null;
	const { taskKey, tool, toolVersion, branch = null, environment = null } = conditions;
	const { validFrom, requestKey } =
		operation.kind === "previewSource"
			? { validFrom: new Date().toISOString(), requestKey: randomUUID() }
			: operation;
	const applicability = {
		version: 1,
		projectKey: repositoryIdentity,
		validFrom,
		validUntil,
		taskKey,
		tool,
		toolVersion,
		branch,
		environment,
	};
	if (!isConfirmationScopeCurrent(applicability)) return null;
	return {
		repositoryIdentity,
		memoryId,
		memoryRev,
		kind: sourceKind,
		requestKey,
		field: "body_text",
		...span,
		applicability,
	};
}

// A tracked revision can only replay an existing receipt. confirmPassage
// still checks the signed preview, request digest and current evidence.
function permitsSourceRequest(
	store: PackDeliveryStore,
	owner: string,
	row: { tracked: boolean; id: number; rev: number },
	operation: SourceOperation,
) {
	if (!row.tracked) return true;
	return (
		operation.kind === "confirmSource" &&
		!!findConfirmationRevision(store.db, owner, row.id, row.rev)
	);
}

export function reviewSource(
	store: PackDeliveryStore,
	repository: string,
	operation: SourceOperation,
) {
	const access = beginLearningAccess(store, repository);
	try {
		return access.useShadowReads((read) => {
			const row = read.memory(operation.memoryId);
			if (!row || row.narrative || row.facts || row.body_text.length > 16384) return null;
			if (!permitsSourceRequest(store, read.ownerStamp, row, operation)) return null;
			if (isSummaryLikeMemory({ kind: row.kind, metadata: getSummaryMetadata(row.metadata_json) }))
				return null;
			// Tracking the memory would make an existing passage suppression impossible to undo.
			if (
				store.db
					.prepare("SELECT 1 FROM project_learning_corrections WHERE memory_id=? AND active=1")
					.get(row.id)
			)
				return null;
			const input = confirmation(repository, operation, row.body_text, row.rev);
			if (!input) return null;
			const { memoryId, memoryRev, start, end, expectedExcerpt, requestKey, applicability } = input;
			if (operation.kind === "previewSource") {
				const previewToken = access.previewConfirmation(input);
				return {
					memoryId,
					memoryRev,
					start,
					end,
					excerpt: expectedExcerpt,
					requestKey,
					validFrom: applicability.validFrom,
					previewToken,
				};
			}
			if (memoryRev !== operation.memoryRev) return null;
			access.confirmPassage(input, operation.previewToken);
			return { memoryId, memoryRev, confirmed: true };
		});
	} catch (error) {
		if (
			error instanceof Error &&
			(error.message === "learning_sources_unavailable" ||
				error.message.startsWith("learning_confirmation_"))
		)
			return null;
		throw error;
	}
}
