import { createHmac, randomBytes } from "node:crypto";
import { beginLearningAccess } from "./learning-access.js";
import type { LearningApplicability, LearningProvenance } from "./learning-claim-store.js";
import { isLearningPilotStore } from "./learning-pilot-store.js";
import {
	type LearningReviewDecisionInput,
	normalizeReviewDecision,
	REVIEW_HANDLE,
} from "./learning-review-actions.js";
import {
	decisionFields,
	findReviewRequest,
	insertReviewDecision,
	projectReviewState,
	type ReviewStream,
	readReviewHistory,
	resetReviewStream,
} from "./learning-review-state.js";
import type { PackDeliveryStore } from "./pack-worker/pack-delivery-proof.js";

export type { LearningReviewDecisionInput } from "./learning-review-actions.js";
export type { LearningReviewState } from "./learning-review-state.js";

type Access = ReturnType<typeof beginLearningAccess>;
type Reads = Parameters<Parameters<Access["useShadowReads"]>[0]>[0];
type Channel = "review" | "shadow";

export interface ReviewClaimDependency {
	claimRevisionId: string;
	applicabilityVersion: number | null;
	role: "supports" | "opposes";
}

export interface LearningReviewInput {
	/** Trusted lesson identity. Never derive this from wording, a copy or a presentation. */
	lessonKey: string;
	/** Trusted identity of the presentation, separate from the lesson and the evidence. */
	presentationKey: string;
	channel: Channel;
	dependencies: readonly ReviewClaimDependency[];
}

export interface LearningReviewProposal {
	displayRevision: string;
	lessonId: string;
	evidenceId: string;
	channel: Channel;
	dependencies: readonly ReviewClaimDependency[];
}

type Head = Omit<LearningReviewProposal, "dependencies"> & { displayStamp: string };

const MAX_DEPENDENCIES = 16;
const MAX_CLAIM_ROWS = 64;
const DIRECT = new Set(["correction", "explicit_request", "explicit_approval", "observed_result"]);
const HEAD_COLUMNS = `display_revision AS displayRevision, lesson_id AS lessonId,
	evidence_id AS evidenceId, channel, display_stamp AS displayStamp`;

function label(value: string) {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value.trim() === value &&
		!value.includes("\0") &&
		Buffer.from(value).toString() === value
	);
}

function validDependency({ claimRevisionId, applicabilityVersion, role }: ReviewClaimDependency) {
	return (
		typeof claimRevisionId === "string" &&
		REVIEW_HANDLE.test(claimRevisionId) &&
		(applicabilityVersion === null ||
			(Number.isSafeInteger(applicabilityVersion) && applicabilityVersion > 0)) &&
		(role === "supports" || role === "opposes")
	);
}

function normalize(input: LearningReviewInput) {
	const { lessonKey, presentationKey, channel, dependencies } = input;
	if (
		!label(lessonKey) ||
		!label(presentationKey) ||
		(channel !== "review" && channel !== "shadow")
	)
		throw new Error("learning_review_invalid_proposal");
	if (
		!dependencies.length ||
		dependencies.length > MAX_DEPENDENCIES ||
		!dependencies.every(validDependency) ||
		new Set(dependencies.map(({ claimRevisionId }) => claimRevisionId)).size !== dependencies.length
	)
		throw new Error("learning_review_invalid_dependencies");
	const ordered = dependencies
		.map(({ claimRevisionId, applicabilityVersion, role }) => ({
			claimRevisionId,
			applicabilityVersion,
			role,
		}))
		.sort((a, b) => (a.claimRevisionId < b.claimRevisionId ? -1 : 1));
	return { lessonKey, presentationKey, channel, dependencies: ordered };
}

function opaque(owner: string, purpose: string, ...parts: unknown[]) {
	return createHmac("sha256", owner)
		.update(JSON.stringify([purpose, ...parts]))
		.digest("hex");
}

export function confirmedLessonKey(revisionId: string) {
	return `confirmed:${revisionId}`;
}

export function isGeneratedLesson(read: Reads, proposal: LearningReviewProposal) {
	const [dependency] = proposal.dependencies;
	if (
		proposal.channel !== "review" ||
		proposal.dependencies.length !== 1 ||
		dependency?.role !== "supports"
	)
		return false;
	return (
		proposal.lessonId ===
		opaque(read.reviewIdentity, "review-lesson", confirmedLessonKey(dependency.claimRevisionId))
	);
}

function independent(source: LearningProvenance) {
	return source.eventId && source.rootInteractionId && DIRECT.has(source.origin);
}

function applicability(
	dependency: ReviewClaimDependency,
	conditions: readonly LearningApplicability[],
	repositoryIdentity: string,
	at: string,
) {
	const scope = conditions.find(({ version }) => version === dependency.applicabilityVersion);
	if (
		!scope ||
		(scope.projectKey !== null && scope.projectKey !== repositoryIdentity) ||
		scope.validFrom > at ||
		(scope.validUntil !== null && at >= scope.validUntil)
	)
		return;
	const { version: _, ...meaning } = scope;
	return meaning;
}

function evidenceAtoms(
	read: Reads,
	channel: Channel,
	dependency: ReviewClaimDependency,
	repositoryIdentity: string,
	at: string,
) {
	const claim = read.revision(dependency.claimRevisionId, MAX_CLAIM_ROWS);
	if (!claim || !independent(claim.source)) return;
	const scope = applicability(dependency, claim.applicability, repositoryIdentity, at);
	if (dependency.applicabilityVersion === null ? channel !== "shadow" : !scope) return;
	const { role } = dependency;
	const atom = (direction: ReviewClaimDependency["role"], source: LearningProvenance) =>
		JSON.stringify([direction, source.rootInteractionId, scope ?? null]);
	return {
		scope,
		atoms: [
			atom(role, claim.source),
			...claim.evidence
				.filter(({ source }) => independent(source))
				.map(({ stance, source }) => atom(stance === role ? "supports" : "opposes", source)),
		],
	};
}

/** Copies and paraphrases of one independent act have the same substantive identity. */
function reviewEvidence(
	read: Reads,
	channel: Channel,
	dependencies: readonly ReviewClaimDependency[],
	repositoryIdentity: string,
	at = new Date().toISOString(),
) {
	if (!dependencies.length || dependencies.length > MAX_DEPENDENCIES) return;
	const atoms = new Set<string>();
	const scopes: Omit<LearningApplicability, "version">[] = [];
	for (const dependency of dependencies) {
		const next = evidenceAtoms(read, channel, dependency, repositoryIdentity, at);
		if (!next) return;
		if (next.scope) scopes.push(next.scope);
		for (const atom of next.atoms) atoms.add(atom);
	}
	return { id: opaque(read.reviewIdentity, "review-evidence", channel, [...atoms].sort()), scopes };
}

type Db = PackDeliveryStore["db"];
type Registration = ReturnType<typeof normalize>;

function proposalView(
	head: Head,
	dependencies: readonly ReviewClaimDependency[],
): LearningReviewProposal {
	const { displayRevision, lessonId, evidenceId, channel } = head;
	return { displayRevision, lessonId, evidenceId, channel, dependencies };
}

function replaceHead(
	db: Db,
	owner: string,
	previous: Head | undefined,
	next: Head,
	input: Pick<LearningReviewProposal, "dependencies">,
) {
	if (previous) {
		db.prepare(
			"UPDATE project_learning_review_proposals SET is_current = 0 WHERE display_revision = ?",
		).run(previous.displayRevision);
		db.prepare(`DELETE FROM project_learning_review_proposals WHERE display_revision = ?
			AND NOT EXISTS (SELECT 1 FROM project_learning_review_decisions WHERE display_revision = ?)`).run(
			previous.displayRevision,
			previous.displayRevision,
		);
	}
	db.prepare(`INSERT INTO project_learning_review_proposals
		(display_revision, owner_stamp, lesson_id, evidence_id, display_stamp, channel, is_current)
		VALUES (@displayRevision, @owner, @lessonId, @evidenceId, @displayStamp, @channel, 1)`).run({
		...next,
		owner,
	});
	const link = db.prepare(`INSERT INTO project_learning_review_dependencies
		(display_revision, claim_revision_id, applicability_version, role)
		VALUES (@displayRevision, @claimRevisionId, @applicabilityVersion, @role)`);
	for (const dep of input.dependencies) link.run({ ...dep, displayRevision: next.displayRevision });
}

function registerCurrent(db: Db, read: Reads, input: Registration, repositoryIdentity: string) {
	const { dependencies, channel, presentationKey } = input;
	const owner = read.ownerStamp;
	const at = new Date().toISOString();
	const evidenceId = reviewEvidence(read, channel, dependencies, repositoryIdentity, at)?.id;
	if (!evidenceId) return null;
	const lessonId = opaque(read.reviewIdentity, "review-lesson", input.lessonKey);
	if (channel === "review") {
		const stream = { owner, lessonId, evidenceId };
		const history = readReviewHistory(db, stream);
		const options = { repositoryIdentity, at };
		// Only explicit registration with eligible dependencies can reset a blocked stream.
		if (!historySourcesEligible(db, read, stream, history, options)) {
			const latest = history?.latest;
			const keep =
				latest?.action === "dismiss" &&
				eligibleHistoryDisplay(db, read, stream, latest.displayRevision, options);
			resetReviewStream(db, stream, keep ? latest : undefined);
		}
	}
	const displayStamp = opaque(
		owner,
		"review-presentation",
		evidenceId,
		presentationKey,
		dependencies,
	);
	const previous = db
		.prepare<[string, string, Channel], Head>(
			`SELECT ${HEAD_COLUMNS} FROM project_learning_review_proposals
		 WHERE owner_stamp = ? AND lesson_id = ? AND channel = ? AND is_current = 1`,
		)
		.get(owner, lessonId, channel);
	if (previous?.displayStamp === displayStamp) return proposalView(previous, dependencies);
	const next = {
		displayRevision: randomBytes(32).toString("hex"),
		lessonId,
		channel,
		evidenceId,
		displayStamp,
	};
	replaceHead(db, owner, previous, next, input);
	return proposalView(next, dependencies);
}

function readDisplay(
	db: Db,
	read: Reads,
	displayRevision: string,
	repositoryIdentity: string,
	options: { at?: string; history?: boolean } = {},
) {
	const head = db
		.prepare<[string, string, number], Head>(
			`SELECT ${HEAD_COLUMNS} FROM project_learning_review_proposals
		 WHERE owner_stamp = ? AND display_revision = ? AND (is_current = 1 OR ? = 1)`,
		)
		.get(read.ownerStamp, displayRevision, Number(options.history ?? false));
	if (!head) return null;
	const dependencies = db
		.prepare<[string, number], ReviewClaimDependency>(
			`SELECT claim_revision_id AS claimRevisionId, applicability_version AS applicabilityVersion, role
		 FROM project_learning_review_dependencies WHERE display_revision = ? ORDER BY claim_revision_id LIMIT ?`,
		)
		.all(displayRevision, MAX_DEPENDENCIES + 1);
	const evidence = reviewEvidence(read, head.channel, dependencies, repositoryIdentity, options.at);
	if (evidence?.id !== head.evidenceId) return null;
	return { proposal: proposalView(head, dependencies), scopes: evidence.scopes };
}

function eligibleHistoryDisplay(
	db: Db,
	read: Reads,
	stream: ReviewStream,
	display: string,
	{ repositoryIdentity, at }: { repositoryIdentity: string; at: string },
) {
	const bound = readDisplay(db, read, display, repositoryIdentity, { at, history: true });
	return (
		bound?.proposal.evidenceId === stream.evidenceId && bound.proposal.lessonId === stream.lessonId
	);
}

function historySourcesEligible(
	db: Db,
	read: Reads,
	stream: ReviewStream,
	history: ReturnType<typeof readReviewHistory>,
	{
		repositoryIdentity,
		at,
		checkedDisplay,
	}: { repositoryIdentity: string; at: string; checkedDisplay?: string },
) {
	if (!history) return false;
	const { latest, undo, correction, narrowings } = history;
	const displays = new Set(
		[latest, undo, correction, ...narrowings].flatMap((event) =>
			event && event.displayRevision !== checkedDisplay ? [event.displayRevision] : [],
		),
	);
	// A surviving duplicate cannot authorize use of a decision whose source is no longer eligible.
	return [...displays].every((display) =>
		eligibleHistoryDisplay(db, read, stream, display, { repositoryIdentity, at }),
	);
}

function loadState(
	db: Db,
	read: Reads,
	displayRevision: string,
	repositoryIdentity: string,
	now: number,
) {
	const at = new Date(now).toISOString();
	const current = readDisplay(db, read, displayRevision, repositoryIdentity, { at });
	if (!current) return null;
	const { lessonId, evidenceId } = current.proposal;
	const stream = { owner: read.ownerStamp, lessonId, evidenceId };
	const history = readReviewHistory(db, stream);
	if (
		!history ||
		!historySourcesEligible(db, read, stream, history, {
			repositoryIdentity,
			at,
			checkedDisplay: displayRevision,
		})
	)
		return null;
	const state = projectReviewState(
		{ displayRevision, channel: current.proposal.channel },
		history,
		now,
	);
	return state ? { state, stream, scopes: current.scopes } : null;
}

function recordCurrentDecision(
	db: Db,
	read: Reads,
	input: LearningReviewDecisionInput,
	repositoryIdentity: string,
) {
	const decidedAtMs = Date.now();
	const { displayRevision, expectedVersion, decision } = input;
	const current = loadState(db, read, displayRevision, repositoryIdentity, decidedAtMs);
	if (current?.state.channel !== "review") return null;
	const { state, stream } = current;
	const requestToken = opaque(stream.owner, "review-decision-request", input.requestToken);
	const payloadToken = opaque(
		stream.owner,
		"review-decision-payload",
		displayRevision,
		expectedVersion,
		decision,
	);
	const previous = findReviewRequest(db, stream.owner, requestToken);
	if (previous)
		return previous.version === state.version && previous.payloadToken === payloadToken
			? state
			: null;
	if (state.version !== expectedVersion || expectedVersion === Number.MAX_SAFE_INTEGER) return null;
	const fields = decisionFields(state, decision, current.scopes, decidedAtMs);
	if (!fields) return null;
	insertReviewDecision(db, {
		...stream,
		displayRevision,
		version: expectedVersion + 1,
		requestToken,
		payloadToken,
		...fields,
		decidedAtMs,
	});
	const updated = loadState(db, read, displayRevision, repositoryIdentity, decidedAtMs);
	if (!updated) throw new Error("learning_review_decision_not_readable");
	return updated.state;
}

/** A correction or narrowing needs its own display before the reviewer can approve it. */
export function previewAmendment(
	db: Db,
	read: Reads,
	repositoryIdentity: string,
	displayRevision: string,
	expectedVersion: number,
) {
	const current = loadState(db, read, displayRevision, repositoryIdentity, Date.now());
	if (!current?.state.approvalNeedsRefresh || current.state.version !== expectedVersion)
		return null;
	if (current.state.channel !== "review") return null;
	const previous = db
		.prepare<[string, string], Head>(
			`SELECT ${HEAD_COLUMNS} FROM project_learning_review_proposals
		WHERE owner_stamp = ? AND display_revision = ? AND is_current = 1`,
		)
		.get(read.ownerStamp, displayRevision);
	const display = readDisplay(db, read, displayRevision, repositoryIdentity);
	if (!previous || !display) return null;
	const next = { ...previous, displayRevision: randomBytes(32).toString("hex") };
	replaceHead(db, read.ownerStamp, previous, next, display.proposal);
	return next.displayRevision;
}

function pendingDelivery(current: ReturnType<typeof loadState>, expectedVersion: number) {
	if (!current) return null;
	const { state, stream, scopes } = current;
	if (
		state.channel !== "review" ||
		state.status !== "pending" ||
		state.version !== expectedVersion ||
		state.approvalNeedsRefresh
	)
		return null;
	return {
		lessonId: stream.lessonId,
		evidenceId: stream.evidenceId,
		expires: Math.min(
			...scopes.map((scope) => (scope.validUntil ? Date.parse(scope.validUntil) : Infinity)),
		),
	};
}

/** Resolve corrections and undo from the existing stream rather than copying user text. */
export function judgmentReviewState(
	db: Db,
	read: Reads,
	repository: string,
	judgmentId: string,
	endpoints: readonly { revisionId: string; applicabilityVersion: number }[],
) {
	const lesson = opaque(read.reviewIdentity, "review-lesson", `judgment:${judgmentId}`);
	const head = db
		.prepare<[string, string], { displayRevision: string }>(
			`SELECT display_revision AS displayRevision FROM project_learning_review_proposals
		WHERE owner_stamp = ? AND lesson_id = ? AND channel = 'review' AND is_current = 1`,
		)
		.get(read.ownerStamp, lesson);
	if (!head) return null;
	const deps = readDisplay(db, read, head.displayRevision, repository)?.proposal.dependencies;
	if (
		deps?.length !== 2 ||
		!endpoints.every((ref) =>
			deps.some(
				(dep) =>
					dep.claimRevisionId === ref.revisionId &&
					dep.applicabilityVersion === ref.applicabilityVersion,
			),
		)
	)
		return null;
	return loadState(db, read, head.displayRevision, repository, Date.now())?.state ?? null;
}

/** Internal storage operations. They do not apply decisions to recall or write files. */
export function beginLearningReview(store: PackDeliveryStore, repositoryIdentity: string) {
	const access = beginLearningAccess(store, repositoryIdentity);
	return {
		register(input: LearningReviewInput) {
			const normalized = normalize(input);
			if (normalized.channel === "review" && isLearningPilotStore(store)) return null;
			return access.useShadowReads((read) =>
				registerCurrent(store.db, read, normalized, repositoryIdentity),
			);
		},
		getCurrent(displayRevision: string) {
			if (!REVIEW_HANDLE.test(displayRevision)) return null;
			return access.useShadowReads(
				(read) =>
					readDisplay(store.db, read, displayRevision, repositoryIdentity)?.proposal ?? null,
			);
		},
		getState(displayRevision: string) {
			if (!REVIEW_HANDLE.test(displayRevision)) return null;
			return access.useShadowReads(
				(read) =>
					loadState(store.db, read, displayRevision, repositoryIdentity, Date.now())?.state ?? null,
			);
		},
		pendingDelivery(displayRevision: string, expectedVersion: number) {
			if (!REVIEW_HANDLE.test(displayRevision)) return null;
			return access.useShadowReads((read) => {
				const current = loadState(store.db, read, displayRevision, repositoryIdentity, Date.now());
				return pendingDelivery(current, expectedVersion);
			});
		},
		recordDecision(input: LearningReviewDecisionInput, viewer?: { approvalToken?: string }) {
			const normalized = normalizeReviewDecision(input);
			if (store.db.inTransaction) throw new Error("learning_review_requires_immediate_transaction");
			return access.useShadowReads((read) => {
				if (
					viewer &&
					normalized.decision.action === "approve" &&
					viewer.approvalToken !==
						reviewApprovalToken(
							read.ownerStamp,
							normalized.displayRevision,
							normalized.expectedVersion,
						)
				)
					return null;
				return recordCurrentDecision(store.db, read, normalized, repositoryIdentity);
			});
		},
	};
}

export function reviewApprovalToken(owner: string, revision: string, version: number) {
	return opaque(owner, "review-full-detail", revision, version);
}
