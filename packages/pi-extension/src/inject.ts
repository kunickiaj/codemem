/**
 * Cache-stable memory injection for pi's `context` event.
 *
 * Replays the exact framed bytes already decided for older user messages and
 * fetches at most one new pack for the latest undecided user message, appending
 * the block to that message only. Before anything is attached, codemem confirms
 * that the memories in each block can still be read. A block that fails is
 * dropped for good. Mutates the request copy in place and never
 * returns anything — a context handler that returns { messages } drops system
 * messages on Pi 0.84 and collapses them mid-conversation on Pi 0.87.
 *
 * Decisions live in memory for this extension instance only. A restart starts
 * with an empty cache and is not cache-safe; older messages replay again only
 * after new decisions build up.
 */

import {
	createSourceCheck,
	type SourceCheck,
	type SourceCheckViewer,
	type SourcePart,
	sourcesWithout,
} from "../../opencode-plugin/.opencode/lib/source-check.js";
import type { PiCodememClient } from "./client.js";
import type { PiExtensionConfig } from "./config.js";
import {
	CODEMEM_MEMORIES_HEADER,
	extractMessageRole,
	extractMessageText,
	formatPiInjectionBlock,
	stableMessageEntryId,
} from "./payloads.js";
import {
	type PackSources,
	packUrl,
	profileMatchesViewerTarget,
	promptPackProfileUrl,
	viewerRequestTarget,
} from "./viewer.js";

/** Structural view of a pi AgentMessage (pi-agent-core types are not a dependency). */
export type PiContextMessage = {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
};

export type PiInjector = {
	/** Mutates the given request-copy messages in place; returns nothing. */
	inject(messages: PiContextMessage[], signal?: AbortSignal): Promise<void>;
	/**
	 * One-shot replay skip. Arm only after session_compact with willRetry.
	 * The next inject replays and does not fetch.
	 */
	noteCompaction(): void;
	/** Drop a replay skip that will not be the immediate resume. */
	clearCompaction(): void;
	/** Re-key decision identity on session_start. */
	rekey(sessionId: string): void;
};

type InjectDecision = {
	/** Framed block bytes attached for this message; "" records an inject-nothing decision. */
	block: string;
	/** Item fingerprints cut out of later packs; empty when spans were missing, malformed, or truncated. */
	fingerprints: string[];
	/** The tokens of the pack that the block came from. */
	sources?: PackSources;
};

type InjectUser = {
	message: PiContextMessage;
	text: string;
	key: string;
};

/** A block that is about to be attached to a user message. */
type UserBlock = SourcePart & { user: InjectUser; decision: InjectDecision };

const INJECT_NOTHING: InjectDecision = { block: "", fingerprints: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

/** ceil(chars / 4) — the OpenCode plugin's estimate, not a provider tokenizer. */
function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/**
 * OpenCode resolveRetainedTokenBudget: unset, invalid, zero, and negative mean
 * no cap. Only an explicit positive integer (decimal digits) enables the ceiling.
 */
function resolveRetainedTokenBudget(): number {
	const text = String(process.env.CODEMEM_INJECT_RETAINED_TOKEN_BUDGET ?? "").trim();
	const parsed = Number(text);
	return /^\d+$/.test(text) && Number.isSafeInteger(parsed) && parsed > 0
		? parsed
		: Number.POSITIVE_INFINITY;
}

/** Validate one rendered item's fingerprint and spans; null when malformed. */
function validatedItemSpans(
	packText: string,
	item: unknown,
	seen: Set<number>,
): { id: number; fingerprint: string; spans: Array<{ start: number; end: number }> } | null {
	if (
		!isRecord(item) ||
		typeof item.id !== "number" ||
		!Number.isSafeInteger(item.id) ||
		item.id <= 0 ||
		seen.has(item.id) ||
		!/^[a-f0-9]{64}$/.test(String(item.fingerprint)) ||
		!Array.isArray(item.spans) ||
		!item.spans.length
	) {
		return null;
	}
	const spans: Array<{ start: number; end: number }> = [];
	for (const span of item.spans) {
		if (
			!isRecord(span) ||
			typeof span.start !== "number" ||
			typeof span.end !== "number" ||
			!Number.isSafeInteger(span.start) ||
			!Number.isSafeInteger(span.end) ||
			span.start < 0 ||
			span.end <= span.start ||
			span.end > packText.length
		) {
			return null;
		}
		spans.push({ start: span.start, end: span.end });
	}
	return { id: item.id, fingerprint: String(item.fingerprint), spans };
}

/**
 * OpenCode filterRetainedPack span validation, narrowed to the fields the pi
 * client carries (rendered items + metrics.total_items). Missing or malformed
 * span data keeps the full text and records no fingerprints — never guess
 * which prose to cut.
 */
function filterRetainedPack(
	packText: string,
	renderedItems: unknown,
	itemCount: unknown,
	retained: Set<string>,
): { text: string; fingerprints: string[]; omitted: number[] } {
	const fallback = { text: packText, fingerprints: [], omitted: [] };
	if (!Array.isArray(renderedItems) || !renderedItems.length) return fallback;
	if (itemCount !== renderedItems.length) return fallback;
	const valid: Array<{ id: number; fingerprint: string }> = [];
	const spans: Array<{ start: number; end: number; omit: boolean }> = [];
	const seen = new Set<number>();
	for (const item of renderedItems) {
		const parsed = validatedItemSpans(packText, item, seen);
		if (!parsed) return fallback;
		seen.add(parsed.id);
		const omit = retained.has(`${parsed.id}:${parsed.fingerprint}`);
		for (const span of parsed.spans) spans.push({ ...span, omit });
		valid.push({ id: parsed.id, fingerprint: parsed.fingerprint });
	}
	spans.sort((a, b) => a.start - b.start);
	if (spans.some((span, index) => index > 0 && span.start < (spans[index - 1]?.end ?? 0))) {
		return fallback;
	}
	const kept = valid.filter((item) => !retained.has(`${item.id}:${item.fingerprint}`));
	let text = packText;
	for (const span of spans.reverse()) {
		if (span.omit) text = text.slice(0, span.start) + text.slice(span.end);
	}
	return {
		text: kept.length ? text : "",
		fingerprints: kept.map(({ id, fingerprint }) => `${id}:${fingerprint}`),
		omitted: valid.filter((item) => !kept.includes(item)).map(({ id }) => id),
	};
}

/**
 * Append-only attachment: string content concatenates, array content pushes
 * one text block. Never converts a string message into blocks — that would
 * change the bytes a later replay must reproduce.
 */
function appendBlockToMessage(message: PiContextMessage, block: string): void {
	if (typeof message.content === "string") {
		message.content = `${message.content}\n\n${block}`;
		return;
	}
	if (Array.isArray(message.content)) {
		message.content.push({ type: "text", text: block });
	}
}

function collectUsers(
	messages: PiContextMessage[],
	sessionId: string,
	discriminator: (message: PiContextMessage) => string | number,
): InjectUser[] {
	return messages
		.filter((message) => extractMessageRole(message) === "user")
		.map((message) => {
			const text = extractMessageText(message);
			return {
				message,
				text,
				key: stableMessageEntryId(sessionId, "user", text, discriminator(message)),
			};
		});
}

/** Compaction: drop cache entries whose user messages are no longer present. */
function dropDecisionsForAbsentMessages(
	decisions: Map<string, InjectDecision>,
	users: InjectUser[],
): void {
	const present = new Set(users.map((user) => user.key));
	for (const key of [...decisions.keys()]) {
		if (!present.has(key)) decisions.delete(key);
	}
}

function decidedBlocks(decisions: Map<string, InjectDecision>, users: InjectUser[]): UserBlock[] {
	return users.flatMap((user) => {
		const decision = decisions.get(user.key);
		return decision?.block ? [{ id: user.key, text: decision.block, user, decision }] : [];
	});
}

/**
 * Retained-token ceiling (OpenCode parity): a full ceiling attaches nothing
 * new and must not spawn a pack fetch that cannot be attached. Null means skip.
 */
function packRequestBudget(
	config: PiExtensionConfig,
	retainedTokenBudget: number,
	headerTokens: number,
	retainedTokens: number,
): { allowance: number | null; packBudget: number } | null {
	if (retainedTokenBudget === Number.POSITIVE_INFINITY) {
		return { allowance: null, packBudget: config.injectTokenBudget };
	}
	const remaining = retainedTokenBudget - retainedTokens;
	if (!(remaining > 0)) return null;
	const allowance = Math.min(config.injectTokenBudget, remaining);
	const packBudget = allowance - headerTokens;
	// Never forward a non-positive pack budget; the header alone cannot fit.
	if (!(packBudget > 0)) return null;
	return { allowance, packBudget };
}

type PackRequest = {
	query: string;
	allowance: number | null;
	packBudget: number;
	retained: Set<string>;
	onPackWithoutSources: () => Promise<void>;
	signal?: AbortSignal;
};

async function fetchDecision(
	client: PiCodememClient,
	config: PiExtensionConfig,
	request: PackRequest,
): Promise<InjectDecision> {
	const { query, allowance, packBudget, retained, onPackWithoutSources, signal } = request;
	try {
		const pack = await client.fetchPackText(query, signal, { tokenBudget: packBudget });
		if (pack.fromPackCommand && pack.sources === null) await onPackWithoutSources();
		if (!pack.text.trim()) return INJECT_NOTHING;
		const dedup = filterRetainedPack(pack.text, pack.renderedItems, pack.itemCount, retained);
		if (!dedup.text.trim()) return INJECT_NOTHING;
		const sources = sourcesWithout(pack.sources, dedup.omitted);
		if (pack.preformatted) return { block: dedup.text, fingerprints: dedup.fingerprints, sources };
		const block = formatPiInjectionBlock(dedup.text, config.injectMaxChars);
		const bodyMaxChars = config.injectMaxChars - CODEMEM_MEMORIES_HEADER.length;
		const truncated = bodyMaxChars <= 0 || dedup.text.trim().length > bodyMaxChars;
		if (truncated) return { block, fingerprints: [], sources };
		if (allowance != null && estimateTokens(block) > allowance) return INJECT_NOTHING;
		return { block, fingerprints: dedup.fingerprints, sources };
	} catch {
		return INJECT_NOTHING;
	}
}

/** Where to check the memories of a conversation again. Null when the Viewer is turned off. */
function sourceCheckViewer(config: PiExtensionConfig, cwd: string): SourceCheckViewer | null {
	if (!config.viewerEnabled) return null;
	const { db_path: dbPath, identity_target: identityTarget } = viewerRequestTarget(cwd);
	return {
		checkUrl: `${packUrl(config)}/check`,
		profileUrl: promptPackProfileUrl(config),
		dbPath,
		identityTarget,
		isMatchingProfile: (profile) => profileMatchesViewerTarget(profile, dbPath, identityTarget),
	};
}

function attachBlocks(blocks: UserBlock[]): void {
	for (const { user, text } of blocks) appendBlockToMessage(user.message, text);
}

function createPiSourceCheck(options: {
	client: PiCodememClient;
	config: PiExtensionConfig;
	notifySlow?: () => void;
}): SourceCheck {
	const { client, config, notifySlow } = options;
	return createSourceCheck({
		viewer: () => sourceCheckViewer(config, client.cwd),
		runCli: (args, { stdinText, timeoutMs } = {}) =>
			client.execCodemem(args, { stdin: stdinText, timeoutMs }).then(
				({ stdout }) => ({ exitCode: 0, stdout }),
				() => ({ exitCode: 1, stdout: "" }),
			),
		notifySlow,
	});
}

/** The blocks whose memories can still be read. The others are dropped from `decisions` for good. */
async function checkBlocks(
	sourceCheck: SourceCheck,
	decisions: Map<string, InjectDecision>,
	{ session, users, last }: { session: string; users: InjectUser[]; last: boolean },
): Promise<UserBlock[]> {
	const blocks = decidedBlocks(decisions, users);
	const turn = users.at(-1)?.key;
	const unreadable = await sourceCheck.unreadable(session, blocks, { turn, last });
	for (const { id, decision } of unreadable) {
		if (decisions.get(id) === decision) decisions.delete(id);
	}
	return blocks.filter((block) => !unreadable.has(block));
}

export function createPiInjector(options: {
	client: PiCodememClient;
	config: PiExtensionConfig;
	/**
	 * Timestamp when the message has one. When it does not, a fresh id that is
	 * not the ingest counter, so a missing timestamp is not cached.
	 */
	discriminator: (message: PiContextMessage) => string | number;
	/** Called once per conversation when each request has to wait for a command. */
	notifySlow?: () => void;
}): PiInjector {
	const { client, config, discriminator } = options;
	/** Decision key (stableMessageEntryId) → frozen decision. */
	const decisions = new Map<string, InjectDecision>();
	let compactionPending = false;
	let sessionId: string | null = null;
	const retainedTokenBudget = resolveRetainedTokenBudget();
	const headerTokens = estimateTokens(CODEMEM_MEMORIES_HEADER);
	const sourceCheck = createPiSourceCheck(options);

	/** Decides once what a new prompt gets. */
	async function decide(
		session: string,
		users: InjectUser[],
		latest: InjectUser,
		signal?: AbortSignal,
	): Promise<void> {
		const attached = await checkBlocks(sourceCheck, decisions, { session, users, last: false });
		const retained = new Set(attached.flatMap(({ decision }) => decision.fingerprints));
		const retainedTokens = attached.reduce((sum, { text }) => sum + estimateTokens(text), 0);
		const budget = packRequestBudget(config, retainedTokenBudget, headerTokens, retainedTokens);
		if (!budget) return;
		const decision = await fetchDecision(client, config, {
			...budget,
			query: latest.text,
			retained,
			onPackWithoutSources: () => sourceCheck.recordCommandPack(session, latest.key),
			signal,
		});
		if (sessionId !== session) return;
		sourceCheck.remember(session, { id: latest.key, text: decision.block }, decision.sources);
		decisions.set(latest.key, decision);
	}

	async function inject(messages: PiContextMessage[], signal?: AbortSignal): Promise<void> {
		if (!sessionId) return;
		const session = sessionId;
		const oneShotCompaction = compactionPending;
		compactionPending = false;

		const users = collectUsers(messages, session, discriminator);
		if (oneShotCompaction) dropDecisionsForAbsentMessages(decisions, users);
		const latest = users.at(-1);
		if (!latest) return;

		if (!oneShotCompaction && !decisions.has(latest.key)) {
			await decide(session, users, latest, signal);
		}
		// Nothing may wait between this check and the end, or access could end in between.
		attachBlocks(await checkBlocks(sourceCheck, decisions, { session, users, last: true }));
	}

	return {
		inject,
		noteCompaction() {
			compactionPending = true;
		},
		clearCompaction() {
			compactionPending = false;
		},
		rekey(nextSessionId: string) {
			sourceCheck.clearSession(sessionId);
			sessionId = nextSessionId;
			decisions.clear();
			compactionPending = false;
		},
	};
}
