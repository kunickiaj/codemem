import { AccountRequestError, requestLearning } from "./account";

export const SCOPE_LABELS = {
	taskKey: "Task",
	branch: "Branch",
	tool: "Tool",
	toolVersion: "Tool version",
	environment: "Environment",
};
export type Scope = Partial<Record<keyof typeof SCOPE_LABELS, string | null>>;
export const STATUS_LABELS = {
	pending: "Pending",
	approved: "Approved",
	dismissed: "Dismissed",
	snoozed: "Snoozed",
	corrected: "Corrected",
	narrowed: "Scope narrowed",
};
type Channel = "review" | "shadow";
type Status = keyof typeof STATUS_LABELS;
export type Decision =
	| { action: "approve" | "dismiss" | "undo" }
	| { action: "correct"; correction: string }
	| { action: "narrow"; scope: Scope }
	| { action: "snooze"; snoozeUntilMs: number };
type Revision = { displayRevision: string };
type Versioned = Revision & { expectedVersion: number };
export type LearningDecisionRequest = Versioned & {
	kind: "decide";
	decision: Decision;
	requestToken: string;
	approvalToken?: string;
};
export type PassageDraft = {
	memoryId: number;
	conditions: {
		taskKey: string;
		tool: string;
		toolVersion: string;
		branch?: string;
		environment?: string;
	};
	change: ({ action: "suppress"; remove: string } | { action: "undo" }) & { position?: "trailing" };
};
export type PassagePreview = PassageDraft & {
	memoryRev: number;
	token: string;
	title: string;
	remove: string;
	retain: string;
};
export type SourceDraft = Pick<PassageDraft, "memoryId" | "conditions"> & {
	sourceKind: "explicit_request" | "correction";
	excerpt: string;
	validUntil: string | null;
};
export type SourcePreview = SourceDraft & {
	memoryRev: number;
	requestKey: string;
	previewToken: string;
	validFrom: string;
	start: number;
	end: number;
};
type Pair = { replacement: string; original: string };
type ReplacementSource = Excerpt & {
	field: string;
	start: number;
	end: number;
	scope: Conditions & { projectKey: string; version: number };
	subject?: Subject;
};
export type ReplacementPreview = {
	action: "replace" | "withdraw";
	previewToken: string;
	original: ReplacementSource;
	replacement: ReplacementSource;
};
export type StandingPreview = ReplacementSource & {
	body: string;
	action: "standing_project" | "withdraw";
	previewToken: string;
};
type StandingCursor = [string, number];
export type StandingChoice = Pick<
	StandingPreview,
	"memoryId" | "excerpt" | "action" | "previewToken"
>;
export type StandingPage = { items: StandingChoice[]; next: StandingCursor | null };
export type LearningRequest = {
	repositoryIdentity: string;
	operation:
		| ComparisonRating
		| { kind: "listStanding"; binding: string; after?: StandingCursor }
		| { kind: "previewStanding"; memoryId: number }
		| ({ kind: "confirmStanding" } & Pick<StandingPreview, "memoryId" | "previewToken" | "action">)
		| (Pair & { kind: "previewReplacement" })
		| (Pair & {
				kind: "confirmReplacement";
				action: ReplacementPreview["action"];
				previewToken: string;
		  })
		| (SourceDraft & { kind: "previewSource" })
		| (Omit<SourcePreview, "start" | "end"> & { kind: "confirmSource" })
		| (PassageDraft & { kind: "previewPassage" })
		| (PassageDraft & { kind: "confirmPassage"; memoryRev: number; previewToken: string })
		| { kind: "list"; after?: string }
		| ({ kind: "detail" } & Revision)
		| ({ kind: "preview" } & Versioned)
		| LearningDecisionRequest;
};
export const DELIVERY_CHANNELS = ["question", "notice", "digest"] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];
export type LearningPreferenceRequest = {
	operation:
		| { kind: "preferences" }
		| { kind: "setComparisonLimit"; binding: string; limit: number }
		| { kind: "setCorrections"; binding: string; enabled: boolean }
		| { kind: "setAdaptive"; enabled: boolean; binding: string; consent?: string }
		| { kind: "setPreference"; ownerBinding: string; channel: DeliveryChannel; enabled: boolean };
};
export type LearningPreferences = {
	ownerBinding: string;
	noticeOwner?: string;
	enabledChannels: DeliveryChannel[];
	adaptive?: AdaptivePreference;
	budget?: { binding: string; limit: number; attempts: number; clockPaused: boolean };
};

function validBudget(raw: unknown): raw is NonNullable<LearningPreferences["budget"]> {
	const { binding, limit, attempts, clockPaused } = object(raw);
	return (
		handle(binding) &&
		typeof limit === "number" &&
		Number.isSafeInteger(limit) &&
		limit >= 0 &&
		limit <= 10000 &&
		typeof attempts === "number" &&
		Number.isSafeInteger(attempts) &&
		attempts >= 0 &&
		typeof clockPaused === "boolean"
	);
}

type AdaptivePreference = {
	corrections?: { binding: string; enabled: boolean; reviewed: boolean };
	enabled: boolean;
	binding: string;
	discoveryPaused?: true;
	comparisonPaused?: true;
	subscription?: { provider: "claude" | "codex"; model: string; consent?: string };
};
function validSubscription(value: unknown, enabled: boolean) {
	if (value === undefined) return true;
	const data = object(value);
	return (
		(data.provider === "claude" || data.provider === "codex") &&
		typeof data.model === "string" &&
		/^[a-z0-9.-]{1,80}$/.test(data.model) &&
		(enabled ? data.consent === undefined : handle(data.consent))
	);
}
function validCorrections(raw: unknown) {
	const { binding, enabled, reviewed } = object(raw);
	return (
		handle(binding) &&
		typeof enabled === "boolean" &&
		typeof reviewed === "boolean" &&
		(!enabled || reviewed)
	);
}

function validAdaptive(value: unknown): value is AdaptivePreference {
	const data = object(value);
	if (
		data.corrections !== undefined &&
		(!data.enabled ||
			!data.subscription ||
			data.comparisonPaused ||
			data.discoveryPaused ||
			!validCorrections(data.corrections))
	)
		return false;
	return (
		typeof data.enabled === "boolean" &&
		handle(data.binding) &&
		validSubscription(data.subscription, data.enabled) &&
		(data.comparisonPaused === undefined || (data.enabled && data.comparisonPaused === true)) &&
		(data.discoveryPaused === undefined || (data.enabled && data.discoveryPaused === true))
	);
}

function deliveryChannel(value: unknown): value is DeliveryChannel {
	return DELIVERY_CHANNELS.some((channel) => value === channel);
}

function readBudget(raw: unknown, operation: LearningPreferenceRequest["operation"]) {
	if (raw === undefined && operation.kind !== "setComparisonLimit") return;
	if (!validBudget(raw)) throw new AccountRequestError(0, "invalid_response");
	if (
		operation.kind === "setComparisonLimit" &&
		(raw.limit !== operation.limit || raw.binding === operation.binding)
	)
		throw new AccountRequestError(0, "invalid_response");
	return raw;
}

function checkCorrectionWrite(
	operation: LearningPreferenceRequest["operation"],
	saved: AdaptivePreference["corrections"],
) {
	if (operation.kind !== "setCorrections") return;
	if (
		!saved?.reviewed ||
		saved.enabled !== operation.enabled ||
		saved.binding === operation.binding
	)
		throw new AccountRequestError(0, "invalid_response");
}

function checkDeliveryWrite(
	operation: LearningPreferenceRequest["operation"],
	owner: string,
	channels: DeliveryChannel[],
) {
	if (operation.kind !== "setPreference") return;
	if (owner !== operation.ownerBinding) throw new AccountRequestError(409, "request_failed");
	if (channels.includes(operation.channel) !== operation.enabled)
		throw new AccountRequestError(0, "invalid_response");
}

export async function learningPreferences(
	body: LearningPreferenceRequest,
	signal: AbortSignal,
): Promise<LearningPreferences> {
	const {
		ownerBinding,
		noticeOwner: rawNoticeOwner,
		enabledChannels,
		adaptive: raw,
		budget: rawBudget,
	} = object(await requestLearning(body, signal));
	const budget = readBudget(rawBudget, body.operation);
	const adaptive = validAdaptive(raw) ? raw : undefined;
	checkCorrectionWrite(body.operation, adaptive?.corrections);
	const noticeOwner = handle(rawNoticeOwner) ? rawNoticeOwner : undefined;
	if (
		!handle(ownerBinding) ||
		(rawNoticeOwner !== undefined && !noticeOwner) ||
		(raw !== undefined && !adaptive) ||
		!Array.isArray(enabledChannels) ||
		!enabledChannels.every(deliveryChannel) ||
		new Set(enabledChannels).size !== enabledChannels.length
	)
		throw new AccountRequestError(0, "invalid_response");
	checkDeliveryWrite(body.operation, ownerBinding, enabledChannels);
	if (
		body.operation.kind === "setAdaptive" &&
		(!adaptive ||
			adaptive.enabled !== body.operation.enabled ||
			adaptive.binding === body.operation.binding)
	)
		throw new AccountRequestError(0, "invalid_response");
	return {
		ownerBinding,
		enabledChannels,
		...(noticeOwner && { noticeOwner }),
		...(adaptive && { adaptive }),
		...(budget && { budget }),
	};
}
export type LearningItem = Revision & {
	channel: Channel;
	status: Status;
	version: number;
	title: string;
	hasConflict: boolean;
};
export const RELATIONSHIPS = {
	qualifies: "Adds a condition to",
	reinforces: "Supports",
	supersedes: "May replace",
	contradicts: "Conflicts with",
	resolves: "May resolve",
};
type Observation = { title: string; body: string };
export const RATINGS = { accurate: "Accurate", inaccurate: "Inaccurate", unsure: "Unsure" };
export type ComparisonRating = {
	kind: "rateComparison";
	id: string;
	token: string;
	rating: keyof typeof RATINGS | "undo";
};
export type Comparison = {
	checkout?: { branch: string; commit: string; matched: boolean };
	token?: string;
	rating?: keyof typeof RATINGS | null;
	id: string;
	kind: keyof typeof RELATIONSHIPS;
	rationale: string;
	provider: "claude" | "codex";
	requestedModel: string;
	newer: Observation;
	earlier: Observation;
};
export type LearningPage = {
	items: LearningItem[];
	next: string | null;
	comparisons?: { binding: string; proposals: Comparison[] };
};

function validObservation(value: unknown) {
	const row = object(value);
	return typeof row.title === "string" && text(row.body);
}

function validCheckout(value: unknown) {
	if (value === undefined) return true;
	const data = object(value);
	return (
		text(data.branch) &&
		typeof data.commit === "string" &&
		/^[a-f0-9]{12}$/.test(data.commit) &&
		typeof data.matched === "boolean"
	);
}

function validComparison(value: unknown) {
	const data = object(value);
	return (
		validRating(data) &&
		validCheckout(data.checkout) &&
		handle(data.id) &&
		typeof data.kind === "string" &&
		Object.hasOwn(RELATIONSHIPS, data.kind) &&
		text(data.rationale) &&
		(data.provider === "codex" || data.provider === "claude") &&
		text(data.requestedModel) &&
		validObservation(data.newer) &&
		validObservation(data.earlier)
	);
}

function validRating(data: Record<string, unknown>) {
	if (data.token === undefined) return data.rating === undefined;
	return (
		handle(data.token) &&
		(data.rating === null ||
			(typeof data.rating === "string" && Object.hasOwn(RATINGS, data.rating)))
	);
}

export async function rateComparison(
	repositoryIdentity: string,
	operation: ComparisonRating,
	signal: AbortSignal,
) {
	const saved = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (
		saved.id !== operation.id ||
		saved.rating !== (operation.rating === "undo" ? null : operation.rating)
	)
		throw new AccountRequestError(0, "invalid_response");
}

function validComparisons(value: unknown) {
	if (value === undefined) return true;
	const data = object(value);
	return (
		handle(data.binding) &&
		Array.isArray(data.proposals) &&
		data.proposals.length <= 5 &&
		data.proposals.every(validComparison)
	);
}
type Role = "supports" | "opposes";
// Confirming a passage does not prove who said it, so never call it the reader's.
export const SUBJECT_LABELS = {
	personal_preference: "Personal preference",
	project_convention: "Project convention",
	other_preference: "Someone else's preference",
	fact: "Fact",
	unknown: "Not identified",
} as const;
export type Subject = keyof typeof SUBJECT_LABELS;
export type Excerpt = { excerpt: string; memoryId: number; memoryRev: number; origin: string };
type Conditions = Scope & {
	projectKey?: string | null;
	validFrom: string;
	validUntil: string | null;
};
type Claim = {
	generatedFromConfirmation?: true;
	role: Role;
	source: Excerpt;
	evidence: (Excerpt & { role: Role })[];
	scope: Conditions | null;
	subject?: Subject;
};
export type LearningDetail = Revision & {
	channel: Channel;
	claims: Claim[];
	approvalToken: string | null;
	state: Revision & {
		channel: Channel;
		status: Status;
		version: number;
		correction: string | null;
		scope: Scope | null;
		snoozeUntilMs: number | null;
		approvalNeedsRefresh: boolean;
	};
};

const handle = (value: unknown): value is string =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const object = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => typeof value === "string";
const role = (value: unknown) => value === "supports" || value === "opposes";
const time = (value: unknown): value is string =>
	typeof value === "string" && Number.isFinite(Date.parse(value));
const version = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const status = (value: unknown) => typeof value === "string" && Object.hasOwn(STATUS_LABELS, value);
const channel = (value: unknown) => value === "review" || value === "shadow";

export async function previewSource(
	repositoryIdentity: string,
	draft: SourceDraft,
	signal: AbortSignal,
): Promise<SourcePreview> {
	const result = object(
		await requestLearning(
			{ repositoryIdentity, operation: { kind: "previewSource", ...draft } },
			signal,
		),
	);
	const { memoryId, memoryRev, requestKey, previewToken, validFrom, start, end, excerpt } = result;
	if (
		memoryId !== draft.memoryId ||
		!version(memoryRev) ||
		typeof requestKey !== "string" ||
		!handle(previewToken) ||
		!time(validFrom) ||
		!version(start) ||
		!version(end) ||
		typeof excerpt !== "string" ||
		end - start !== excerpt.length ||
		excerpt.replace(/\r\n?/g, "\n") !== draft.excerpt.replace(/\r\n?/g, "\n")
	)
		throw new AccountRequestError(0, "invalid_response");
	return { ...draft, memoryRev, requestKey, previewToken, validFrom, start, end, excerpt };
}

export async function confirmSource(
	repositoryIdentity: string,
	preview: SourcePreview,
	signal: AbortSignal,
) {
	const {
		memoryId,
		memoryRev,
		requestKey,
		previewToken,
		validFrom,
		sourceKind,
		conditions,
		validUntil,
		excerpt,
	} = preview;
	const operation = {
		kind: "confirmSource" as const,
		memoryId,
		memoryRev,
		requestKey,
		previewToken,
		validFrom,
		sourceKind,
		conditions,
		validUntil,
		// Keep the textarea limit on the wire. The server reconstructs the signed stored span.
		excerpt: excerpt.replace(/\r\n?/g, "\n"),
	};
	const result = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (result.memoryId !== memoryId || result.memoryRev !== memoryRev || result.confirmed !== true)
		throw new AccountRequestError(0, "invalid_response");
}

export async function previewPassage(
	repositoryIdentity: string,
	draft: PassageDraft,
	signal: AbortSignal,
): Promise<PassagePreview> {
	const sentConditions = Object.entries(draft.conditions).filter(
		([, value]) => value !== undefined,
	);
	const response = object(
		await requestLearning(
			{ repositoryIdentity, operation: { ...draft, kind: "previewPassage" } },
			signal,
		),
	);
	const { title, memoryRev, token, remove, retain } = response;
	const conditions = object(response.conditions);
	if (
		response.repositoryIdentity !== repositoryIdentity ||
		response.memoryId !== draft.memoryId ||
		response.action !== draft.change.action ||
		response.position !== draft.change.position ||
		typeof memoryRev !== "number" ||
		!version(memoryRev) ||
		!handle(token) ||
		!text(title) ||
		!text(remove) ||
		!remove.trim() ||
		!text(retain) ||
		!retain.trim() ||
		(draft.change.action === "suppress" &&
			remove.replace(/\r\n?/g, "\n") !== draft.change.remove.replace(/\r\n?/g, "\n")) ||
		Object.keys(conditions).length !== sentConditions.length ||
		sentConditions.some(([key, value]) => conditions[key] !== value)
	)
		throw new AccountRequestError(0, "invalid_response");
	return { ...draft, title, memoryRev, token, remove, retain };
}

export async function confirmPassage(
	repositoryIdentity: string,
	preview: PassagePreview,
	signal: AbortSignal,
) {
	const { memoryId, memoryRev, conditions, change, token } = preview;
	const operation = {
		kind: "confirmPassage" as const,
		memoryId,
		memoryRev,
		conditions,
		change,
		previewToken: token,
	};
	const result = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (
		result.action !== change.action ||
		result.memoryId !== memoryId ||
		result.memoryRev !== memoryRev
	)
		throw new AccountRequestError(0, "invalid_response");
}

function validItem(value: unknown) {
	const item = object(value);
	return (
		handle(item.displayRevision) &&
		channel(item.channel) &&
		status(item.status) &&
		version(item.version) &&
		text(item.title) &&
		typeof item.hasConflict === "boolean"
	);
}
function validExcerpt(value: unknown) {
	const source = object(value);
	return (
		version(source.memoryId) &&
		source.memoryId !== 0 &&
		version(source.memoryRev) &&
		text(source.excerpt) &&
		text(source.origin)
	);
}
function validScope(value: unknown) {
	return (
		value === null ||
		(!!value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			Object.keys(SCOPE_LABELS).every(
				(key) => object(value)[key] == null || text(object(value)[key]),
			))
	);
}
function validSubject(value: unknown) {
	return value === undefined || (typeof value === "string" && Object.hasOwn(SUBJECT_LABELS, value));
}
function replacementSource(value: unknown, repository: string): value is ReplacementSource {
	const source = object(value);
	const scope = object(source.scope);
	return (
		validExcerpt(value) &&
		validSubject(source.subject) &&
		(source.field === "title" || source.field === "narrative" || source.field === "body_text") &&
		version(source.start) &&
		version(source.end) &&
		text(source.excerpt) &&
		!!source.excerpt.trim() &&
		source.end - source.start === source.excerpt.length &&
		validScope(source.scope) &&
		scope.projectKey === repository &&
		Object.keys(SCOPE_LABELS).every(
			(key) => scope[key] === null || (text(scope[key]) && !!scope[key].trim()),
		) &&
		version(scope.version) &&
		time(scope.validFrom) &&
		(scope.validUntil === null || time(scope.validUntil))
	);
}

export async function listStanding(
	repositoryIdentity: string,
	binding: string,
	signal: AbortSignal,
	after?: StandingCursor,
): Promise<StandingPage> {
	const operation = { kind: "listStanding" as const, binding, after };
	const { items, next } = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (
		!Array.isArray(items) ||
		items.length > 12 ||
		(next !== null &&
			(!Array.isArray(next) ||
				next.length !== 2 ||
				!handle(next[0]) ||
				!version(next[1]) ||
				!next[1]))
	)
		throw new AccountRequestError(0, "invalid_response");
	const choices = items.map((item): StandingChoice => {
		const { memoryId, excerpt, action, previewToken } = object(item);
		if (
			!version(memoryId) ||
			!memoryId ||
			!text(excerpt) ||
			!excerpt.trim() ||
			!handle(previewToken) ||
			(action !== "standing_project" && action !== "withdraw")
		)
			throw new AccountRequestError(0, "invalid_response");
		return { memoryId, excerpt, action, previewToken };
	});
	return { items: choices, next: next && [next[0], next[1]] };
}

export async function previewStanding(
	repositoryIdentity: string,
	memoryId: number,
	signal: AbortSignal,
): Promise<StandingPreview> {
	const operation = { kind: "previewStanding" as const, memoryId };
	const data = object(await requestLearning({ repositoryIdentity, operation }, signal));
	const { body, action, previewToken } = data;
	if (
		!replacementSource(data, repositoryIdentity) ||
		(data.scope.toolVersion !== null && data.scope.tool === null) ||
		data.memoryId !== memoryId ||
		data.field !== "body_text" ||
		!handle(previewToken) ||
		(action !== "standing_project" && action !== "withdraw") ||
		(data.origin !== "explicit_request" && data.origin !== "correction") ||
		!text(body) ||
		body.length > 16384 ||
		data.end > body.length ||
		body.slice(data.start, data.end) !== data.excerpt
	)
		throw new AccountRequestError(0, "invalid_response");
	return { ...data, body, action, previewToken };
}

export async function confirmStanding(
	repositoryIdentity: string,
	{ memoryId, action, previewToken }: StandingPreview,
	signal: AbortSignal,
) {
	const operation = { kind: "confirmStanding" as const, memoryId, action, previewToken };
	const result = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (result.saved !== true || result.action !== action || result.memoryId !== memoryId)
		throw new AccountRequestError(0, "invalid_response");
}

export async function previewReplacement(
	repositoryIdentity: string,
	pair: Pair,
	signal: AbortSignal,
): Promise<ReplacementPreview> {
	const operation = { kind: "previewReplacement" as const, ...pair };
	const { action, previewToken, original, replacement } = object(
		await requestLearning({ repositoryIdentity, operation }, signal),
	);
	if (
		(action !== "replace" && action !== "withdraw") ||
		!handle(previewToken) ||
		!replacementSource(original, repositoryIdentity) ||
		!replacementSource(replacement, repositoryIdentity) ||
		original.memoryId === replacement.memoryId ||
		replacement.origin !== "correction" ||
		!replacement.scope.taskKey ||
		!replacement.scope.tool ||
		!replacement.scope.toolVersion
	)
		throw new AccountRequestError(0, "invalid_response");
	return { action, previewToken, original, replacement };
}

export async function confirmReplacement(
	repositoryIdentity: string,
	pair: Pair,
	{ action, previewToken }: ReplacementPreview,
	signal: AbortSignal,
) {
	const operation = { kind: "confirmReplacement" as const, ...pair, action, previewToken };
	const result = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (result.action !== action || result.saved !== true)
		throw new AccountRequestError(0, "invalid_response");
}

function validClaim(value: unknown) {
	const claim = object(value);
	const scope = object(claim.scope);
	return (
		role(claim.role) &&
		(claim.generatedFromConfirmation === undefined || claim.generatedFromConfirmation === true) &&
		validExcerpt(claim.source) &&
		validScope(claim.scope) &&
		validSubject(claim.subject) &&
		(scope.projectKey == null || text(scope.projectKey)) &&
		(claim.scope === null ||
			(time(scope.validFrom) && (scope.validUntil === null || time(scope.validUntil)))) &&
		Array.isArray(claim.evidence) &&
		claim.evidence.every((item) => validExcerpt(item) && role(object(item).role))
	);
}
function validState(value: unknown) {
	const state = object(value);
	return (
		handle(state.displayRevision) &&
		channel(state.channel) &&
		status(state.status) &&
		version(state.version) &&
		(state.correction === null || text(state.correction)) &&
		validScope(state.scope) &&
		(state.snoozeUntilMs === null || version(state.snoozeUntilMs)) &&
		typeof state.approvalNeedsRefresh === "boolean"
	);
}
function validDetail(
	value: unknown,
	request: Extract<LearningRequest["operation"], { kind: "detail" | "preview" }>,
) {
	const detail = object(value);
	const state = object(detail.state);
	const matches =
		request.kind === "detail"
			? detail.displayRevision === request.displayRevision
			: state.version === request.expectedVersion;
	return (
		matches &&
		validState(state) &&
		detail.displayRevision === state.displayRevision &&
		detail.channel === state.channel &&
		Array.isArray(detail.claims) &&
		detail.claims.length > 0 &&
		detail.claims.every(validClaim) &&
		(detail.approvalToken === null ||
			(detail.channel === "review" && !state.approvalNeedsRefresh && handle(detail.approvalToken)))
	);
}

export async function learningPage(
	body: LearningRequest,
	signal: AbortSignal,
): Promise<LearningPage> {
	const data = object(await requestLearning(body, signal));
	if (
		!Array.isArray(data.items) ||
		!data.items.every(validItem) ||
		!validComparisons(data.comparisons) ||
		(data.next !== null && !handle(data.next))
	)
		throw new AccountRequestError(0, "invalid_response");
	return data as LearningPage;
}
export async function learningDetail(
	repositoryIdentity: string,
	operation: Extract<LearningRequest["operation"], { kind: "detail" | "preview" }>,
	signal: AbortSignal,
): Promise<LearningDetail> {
	const data = await requestLearning({ repositoryIdentity, operation }, signal);
	if (!validDetail(data, operation)) throw new AccountRequestError(0, "invalid_response");
	return data as LearningDetail;
}

export async function decideLesson(
	repositoryIdentity: string,
	operation: LearningDecisionRequest,
	signal: AbortSignal,
) {
	const data = object(await requestLearning({ repositoryIdentity, operation }, signal));
	if (
		!validState(data) ||
		data.channel !== "review" ||
		data.displayRevision !== operation.displayRevision ||
		data.version !== operation.expectedVersion + 1
	)
		throw new AccountRequestError(0, "invalid_response");
}
