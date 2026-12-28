import { createHash } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import { recallStatements } from "./learning-comparison-verification.js";
import { beginTurnFeedback, MAX_TURN_CLAIMS } from "./learning-turn-feedback.js";
import type { prepareLocalWorkflowShadow } from "./learning-workflow-replay.js";
import { factLines, formatItem, type PackArtifacts } from "./pack.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";
import { cacheReuseRequestId } from "./prompt-pack-ledger.js";
import type { RetrievalLedgerWriteOutcome } from "./retrieval-ledger.js";

type Feedback = ReturnType<typeof beginTurnFeedback>;
type Attempt = Parameters<Feedback["prepare"]>[0];
type Claims = Parameters<NonNullable<ReturnType<Feedback["prepare"]>>>[0];
type Read = Parameters<Parameters<ReturnType<typeof beginLearningAccess>["useShadowReads"]>[0]>[0];
type Project = NonNullable<Awaited<ReturnType<typeof prepareLocalWorkflowShadow>>>;
type Projection = NonNullable<ReturnType<Project>>;
type Snapshot = { digest: string; claims: Claims; stamps: ReadonlyMap<number, string> };

function digest(text: string) {
	return createHash("sha256").update(text).digest("hex");
}

// The plugin hands off the pack unchanged, including the line break after an empty last section.
function contextDigest(text: string) {
	return digest(`[codemem context]\n${text}`);
}

// Recency can be useful, but a fallback with no match evidence deserves review.
// Only the Viewer builds this trace. Never use the prompt or a client flag.
function recentFallbackIds({ response, trace }: PackArtifacts) {
	const { fallback_used, fallback, sources } = response.metrics;
	const ids = new Set<number>();
	if (
		!fallback_used ||
		fallback !== "recent" ||
		sources.fts !== 0 ||
		sources.semantic !== 0 ||
		sources.fuzzy !== 0
	)
		return ids;
	for (const { id, disposition, scores } of trace.retrieval.candidates) {
		if (disposition !== "selected" || scores.fusion) continue;
		const overlaps = [
			scores.text_overlap,
			scores.tag_overlap,
			scores.query_path_overlap,
			scores.working_set_overlap,
		];
		if (overlaps.every((value) => value === 0)) ids.add(id);
	}
	return ids;
}

// Match complete standard renderings within the renderer's own attribution spans.
// Compact summaries and text quoted by other memories cannot identify a claim.
function ordinaryClaims(read: Read, artifacts: PackArtifacts): Claims {
	const pack = artifacts.response;
	const fallback = recentFallbackIds(artifacts);
	const claims: Claims = [];
	for (const { id, spans } of pack.rendered_items ?? []) {
		if (claims.length >= MAX_TURN_CLAIMS) break;
		const memory = read.feedbackMemory(id);
		if (!memory) continue;
		const selected = { id, rev: memory.rev };
		// Linking a device can change the author label after rendering, so accept either form.
		const marks = [undefined, true, "not_verified"] as const;
		const expected = marks.map((mark) => formatItem({ ...memory, author_unverified: mark }));
		if (!spans.some(({ start, end }) => expected.includes(pack.pack_text.slice(start, end))))
			continue;
		const statements = memoryStatements(memory).slice(0, MAX_TURN_CLAIMS - claims.length);
		claims.push(...statements.map((statement) => ({ selected, ...statement })));
	}
	return claims.map((claim) =>
		fallback.has(claim.selected.id) ? { ...claim, uncertainty: "recent_without_match" } : claim,
	);
}

function selectedIds({ db }: PackDeliveryStore, attemptId: string) {
	return db
		.prepare<[string], number>(`SELECT memory_id FROM retrieval_exposures
		WHERE attempt_id=? AND disposition='selected' AND memory_id IS NOT NULL`)
		.pluck()
		.all(attemptId);
}

// A stamp leaves a lasting anchor, so skip items that were compressed into another one.
function captureOrdinary(read: Read, artifacts: PackArtifacts, selected: number[]): Snapshot {
	const { pack_text } = artifacts.response;
	const stamps = new Map<number, string>();
	for (const id of selected) {
		const stamp = read.feedbackStamp(id);
		if (stamp) stamps.set(id, stamp);
	}
	return { digest: contextDigest(pack_text), claims: ordinaryClaims(read, artifacts), stamps };
}

type FeedbackMemory = NonNullable<ReturnType<Read["feedbackMemory"]>>;
type Statement = Pick<Claims[number], "field" | "start" | "end" | "excerpt">;

/** Where each piece sits in a field that holds the pieces in order. */
function locate(field: Statement["field"], text: string, pieces: string[]): Statement[] {
	let offset = 0;
	return pieces.map((excerpt) => {
		const start = text.indexOf(excerpt, offset);
		offset = start + excerpt.length;
		return { field, start, end: offset, excerpt };
	});
}

/** The narrative and each fact that the renderer shows, or the whole body when it has neither. */
function memoryStatements({ narrative, facts, body_text }: FeedbackMemory): Statement[] {
	const lines = factLines(facts);
	const paragraphs = narrative ? [narrative] : [];
	const pieces = [...paragraphs, ...lines];
	if (!pieces.length) return body_text?.trim() ? locate("body_text", body_text, [body_text]) : [];
	const factText = lines.join("\n");
	if ([...paragraphs, factText].filter(Boolean).join("\n\n") === body_text)
		return locate("body_text", body_text, pieces);
	// Bodies written before May 2026 can leave out or reword what the renderer shows.
	return [...locate("narrative", narrative ?? "", paragraphs), ...locate("facts", factText, lines)];
}

function replacementClaims(read: Read, projection: Projection): Claims {
	const { seedId, candidate, successorRev, pack } = projection;
	if (candidate.action !== "successor") return [];
	const seed = read.memory(seedId);
	const next = read.memory(candidate.successorId);
	if (!seed || !next || next.rev !== successorRev) return [];
	const excerpt = recallStatements(seed, next)?.after;
	if (!excerpt) return [];
	const mixed = seed.narrative || seed.facts;
	const rendered = pack.rendered_items.find((item) => item.id === (mixed ? seed.id : next.id));
	const line = `Current [${next.id}]: ${excerpt}`;
	const complete = rendered?.spans.some(({ start, end }) => {
		const text = pack.pack_text.slice(start, end);
		if (!mixed) return text === `[${next.id}] (note) ${excerpt}`;
		return text.split("\n").some((value) => value === line || value === `- ${line}`);
	});
	if (!complete) return [];
	return [
		{
			selected: { id: seed.id, rev: seed.rev },
			replacement: { id: next.id, rev: next.rev },
			field: "checkout_statement",
			start: 0,
			end: excerpt.length,
			statementDigest: digest(excerpt),
			excerpt,
		},
	];
}

function inserted(result: RetrievalLedgerWriteOutcome, attempt: Attempt) {
	if (!result.ok || !result.value.inserted) return false;
	const row = result.value.attempt;
	return (
		row.attemptId === attempt.attemptId &&
		row.sourceSessionId === attempt.sessionId &&
		row.requestId === attempt.requestId
	);
}

/** Rebuild the pack without the memories the session already had. The digest decides, not the list. */
function withoutOmitted(
	{ pack_text, rendered_items }: PackArtifacts["response"],
	claims: Claims,
	omitted: readonly number[],
) {
	const left = new Set(omitted);
	const spans = (rendered_items ?? [])
		.filter(({ id }) => left.has(id))
		.flatMap((item) => item.spans)
		.toSorted((a, b) => b.start - a.start);
	if (!spans.length) return;
	let text = pack_text;
	for (const { start, end } of spans) text = text.slice(0, start) + text.slice(end);
	return {
		digest: contextDigest(text),
		claims: claims.filter(({ selected }) => !left.has(selected.id)),
	};
}

function prepareRetry(
	api: Feedback,
	generation: number,
	original: Attempt,
	stamps: Snapshot["stamps"],
	verified: (digest: string | null) => Claims,
) {
	return (input: Attempt) => {
		if (
			input.location !== original.location ||
			input.sessionId !== original.sessionId ||
			input.messageId !== original.messageId
		)
			return;
		if (!input.requestId) return;
		const attempt = {
			...input,
			requestId: cacheReuseRequestId(original.attemptId, input.requestId),
		};
		const supply = api.prepare(attempt, generation);
		if (!supply) return;
		return (result: RetrievalLedgerWriteOutcome) => {
			if (!inserted(result, attempt)) return;
			return (finalDigest: string | null) => supply(verified(finalDigest), stamps);
		};
	};
}

/** Bind before insertion. Only the Viewer renderer supplies artifacts or projections.
 * The plugin reports a digest of its final part, never source IDs or proposed text. */
export function beginSuppliedTurn(store: PackDeliveryStore, repository: string, input: Attempt) {
	const attempt = { ...input };
	const api = beginTurnFeedback(store, repository);
	const pref = api.preferences();
	if (!pref?.enabled) return;
	const supply = api.prepare(attempt, pref.version);
	if (!supply) return;
	const access = beginLearningAccess(store, repository);
	return (result: RetrievalLedgerWriteOutcome, artifacts: PackArtifacts) => {
		if (!inserted(result, attempt)) return;
		const ordinary = access.useShadowReads((read) =>
			captureOrdinary(read, artifacts, selectedIds(store, attempt.attemptId)),
		);
		const { stamps } = ordinary;
		let corrected: Omit<Snapshot, "stamps"> | undefined;
		let shortened: Omit<Snapshot, "stamps"> | undefined;
		// A replay sends the same text again, which may be the shortened one.
		const replayed = (finalDigest: string | null) =>
			[ordinary, shortened].find((sent) => sent?.digest === finalDigest)?.claims ?? [];
		const rendered = new Map(
			artifacts.response.rendered_items?.map((item) => [item.id, item.fingerprint]),
		);
		return {
			prepareRetry: prepareRetry(api, pref.version, attempt, stamps, replayed),
			released(projection: Projection) {
				if (!rendered.has(projection.seedId)) return;
				const retained = new Set(
					projection.pack.rendered_items
						.filter(
							(item) =>
								(projection.candidate.action === "supplement" || item.id !== projection.seedId) &&
								rendered.get(item.id) === item.fingerprint,
						)
						.map((item) => item.id),
				);
				corrected = {
					// The release channel trims corrected text before sending it.
					digest: contextDigest(projection.pack.pack_text.trim()),
					claims: [
						...access.useShadowReads((read) => replacementClaims(read, projection)),
						...ordinary.claims.filter((claim) => retained.has(claim.selected.id)),
					].slice(0, MAX_TURN_CLAIMS),
				};
			},
			finish(finalDigest: string | null, omitted: readonly number[] = []) {
				if (corrected && finalDigest === corrected.digest) return supply(corrected.claims, stamps);
				shortened = withoutOmitted(artifacts.response, ordinary.claims, omitted);
				const claims = replayed(finalDigest);
				if (claims.length) return supply(claims, stamps);
				// No complete attributable part. The turn can still be missing context.
				return supply([], stamps);
			},
		};
	};
}
