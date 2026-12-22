import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	beginLearningAccess,
	type LearningScanPosition,
	type LearningSourceRevision,
} from "./learning-access.js";
import { isConfirmationScopeCurrent } from "./learning-confirmation-store.js";
import { comparisonDisplayBinding } from "./learning-delivery.js";
import { descriptiveSubject, hasOneOffLimit } from "./learning-meaning.js";
import type { LearningEventLink } from "./learning-signals.js";
import { beginPackDelivery, type PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

export type StandingAct = Readonly<{
	repositoryIdentity: string;
	ownerStamp: string;
	eventId: string;
	rootInteractionId: string;
	span: Readonly<LearningEventLink["span"]>;
}>;

type Decision = { generation: number; binding: string | null; preference: number };

function snapshot(
	store: PackDeliveryStore,
	repositoryIdentity: string,
	revision: LearningSourceRevision,
) {
	const access = beginLearningAccess(store, repositoryIdentity);
	return access.useShadowReads(({ ownerStamp }) => {
		const receipt = access.readConfirmation(revision);
		if (!receipt) return;
		const { link, applicability } = receipt;
		const { eventId, rootInteractionId, span, excerpt, kind } = link;
		if (
			!rootInteractionId ||
			link.actor !== "user" ||
			(kind !== "explicit_request" && kind !== "correction") ||
			// A fact or someone else's preference is not an instruction to follow.
			descriptiveSubject(excerpt)
		)
			return;
		const source = access.readObservation(span, { confirmedReceiptsOnly: true });
		const field = source?.observation[span.field];
		if (!source || !field || field.slice(span.start, span.end) !== excerpt || hasOneOffLimit(field))
			return;
		const act = { repositoryIdentity, ownerStamp, eventId, rootInteractionId, span };
		const binding = createHash("sha256")
			.update(JSON.stringify([act, kind, applicability, source.stamp, field]))
			.digest("hex");
		return { act, kind, applicability, field, excerpt, binding };
	});
}

function standingDecisions(store: PackDeliveryStore) {
	const entries = store.db.prepare<[string, string], Decision>(`SELECT generation,binding,preference
		FROM project_learning_standing_intent WHERE event_id=? AND owner_stamp=?`);
	const save = store.db.prepare(`INSERT INTO project_learning_standing_intent
		(event_id,owner_stamp,generation,binding,preference) VALUES (?,?,1,?,?)
		ON CONFLICT(event_id) DO UPDATE SET generation=generation+1,
			binding=excluded.binding, preference=excluded.preference
		WHERE owner_stamp=excluded.owner_stamp`);
	const version = store.db
		.prepare("SELECT version FROM local_adaptive_learning WHERE id=1 AND enabled=1")
		.pluck();
	const commit = store.db.transaction(
		(
			current: NonNullable<ReturnType<typeof snapshot>>,
			prior: Decision | undefined,
			preference: number,
			next: string | null,
		) => {
			const { act, binding } = current;
			const owner = beginPackDelivery(store);
			if (preference !== version.get()) return false;
			if (!isDeepStrictEqual(entries.get(act.eventId, act.ownerStamp), prior)) return false;
			if (snapshot(store, act.repositoryIdentity, act.span)?.binding !== binding) return false;
			const result = save.run(act.eventId, act.ownerStamp, next, preference);
			owner.assertCurrent();
			// Expiry during the write must roll back the generation change.
			if (!isConfirmationScopeCurrent(current.applicability))
				throw new Error("learning_sources_unavailable");
			return result.changes === 1;
		},
	);
	return { entries, version, commit };
}

/** Local operator decisions only. This repository never starts extraction. */
export function learningStandingIntent(store: PackDeliveryStore) {
	const { preview, standingGeneration } = standingSession(store);
	return { preview, standingGeneration };
}

function standingSession(store: PackDeliveryStore) {
	const { entries, version, commit } = standingDecisions(store);

	function preview(repository: string, revision: LearningSourceRevision) {
		if (!store.db.open || store.db.inTransaction) return;
		return readPreview(repository, revision);
	}

	function readPreview(repository: string, revision: LearningSourceRevision) {
		const preference = version.get();
		if (typeof preference !== "number") return;
		const current = snapshot(store, repository, revision);
		if (!current) return;
		const { act, binding } = current;
		const prior = entries.get(act.eventId, act.ownerStamp);
		const action =
			prior?.preference === preference && prior.binding === binding
				? "withdraw"
				: "standing_project";
		// Keep the displayed data separate from the closure's revision and binding.
		const display = structuredClone(current);
		const previewToken = createHash("sha256")
			.update(JSON.stringify(["standing-intent-v1", binding, preference, prior, action]))
			.digest("hex");
		return {
			display,
			action,
			previewToken,
			confirm(decision: "standing_project" | "withdraw") {
				if (decision !== action || !store.db.open || store.db.inTransaction) return false;
				if (!isDeepStrictEqual(display, current)) return false;
				return commit.immediate(current, prior, preference, action === "withdraw" ? null : binding);
			},
		};
	}

	function standingGeneration(act: StandingAct) {
		if (!store.db.open) return;
		return store.db
			.transaction(() => {
				const decision = entries.get(act.eventId, act.ownerStamp);
				if (!decision?.binding || version.get() !== decision.preference) return;
				const current = snapshot(store, act.repositoryIdentity, act.span);
				if (
					decision.binding === current?.binding &&
					isDeepStrictEqual(current.act, act) &&
					isConfirmationScopeCurrent(current.applicability)
				)
					return decision.generation;
			})
			.deferred();
	}
	return { preview, standingGeneration, readPreview };
}

export type StandingOperation =
	| {
			kind: "listStanding";
			binding: string;
			after?: readonly [previewToken: string, memoryId: number];
	  }
	| { kind: "previewStanding"; memoryId: number }
	| {
			kind: "confirmStanding";
			memoryId: number;
			action: "standing_project" | "withdraw";
			previewToken: string;
	  };

function standingChoices(
	store: PackDeliveryStore,
	repository: string,
	operation: Extract<StandingOperation, { kind: "listStanding" }>,
) {
	const access = beginLearningAccess(store, repository);
	const version = standingDecisions(store).version.get();
	if (typeof version !== "number" || comparisonDisplayBinding(store, version) !== operation.binding)
		return null;
	const { readPreview } = standingSession(store);
	const inspect = (memoryId: number) =>
		standingById(store, repository, { kind: "previewStanding", memoryId }, readPreview);
	let cursor: LearningScanPosition | null = null;
	if (operation.after) {
		const [token, id] = operation.after;
		const anchor = inspect(id);
		if (anchor?.previewToken !== token) return null;
		const row = access.findRetryRevision(id, anchor.memoryRev, { confirmedReceiptsOnly: true });
		if (!row) return null;
		cursor = [row.updatedAt, id];
	}
	const items = [];
	let last = null;
	let next = null;
	const scopes = [];
	// Only eligible passages can produce a continuation or appear in the response.
	for (const id of access.standingCandidates(cursor)) {
		const result = inspect(id);
		if (!result?.scope) continue;
		scopes.push(result.scope);
		if (items.length === 12) {
			next = last;
			break;
		}
		const { memoryId, excerpt, previewToken, action } = result;
		last = [previewToken, memoryId] as const;
		items.push({ memoryId, excerpt, previewToken, action });
	}
	if (!scopes.every(isConfirmationScopeCurrent)) return null;
	return { items, next };
}

export function reviewStanding(
	store: PackDeliveryStore,
	repository: string,
	operation: StandingOperation,
) {
	if (operation.kind === "listStanding")
		return beginLearningAccess(store, repository).useShadowReads(() =>
			standingChoices(store, repository, operation),
		);
	return standingById(store, repository, operation);
}

/** Never expose receipt identifiers or the binding digest. */
function standingById(
	store: PackDeliveryStore,
	repository: string,
	operation: Exclude<StandingOperation, { kind: "listStanding" }>,
	readPreview = learningStandingIntent(store).preview,
) {
	const { memoryId } = operation;
	const revision = beginLearningAccess(store, repository).useShadowReads((read) => {
		const row = read.memory(memoryId);
		if (!row || row.body_text.length > 16384 || row.narrative || row.facts) return null;
		return { memoryImportKey: row.import_key, memoryRev: row.rev };
	});
	if (!revision) return null;
	const preview = readPreview(repository, revision);
	if (!preview) return null;
	const { display, action } = preview;
	const { span } = display.act;
	if (span.field !== "body_text" || display.field.length > 16384) return null;
	const previewToken = createHash("sha256")
		.update(JSON.stringify([memoryId, preview.previewToken]))
		.digest("hex");
	if (operation.kind === "previewStanding") {
		return {
			memoryId,
			memoryRev: span.memoryRev,
			start: span.start,
			end: span.end,
			body: display.field,
			excerpt: display.excerpt,
			origin: display.kind,
			scope: display.applicability,
			field: span.field,
			action,
			previewToken,
		};
	}
	if (operation.previewToken !== previewToken || operation.action !== action) return null;
	if (!preview.confirm(operation.action)) return null;
	return { saved: true, action, memoryId };
}
