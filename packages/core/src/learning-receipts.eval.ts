import { createHash } from "node:crypto";
import { scoreAttemptCorrections } from "./learning-correction-attribution.eval.js";

type Window = Parameters<typeof scoreAttemptCorrections>[0];
type Target = Window["targets"][number];
type Attempt = NonNullable<Target["attempt"]>;
type Identity = (input: {
	sessionID: string;
	requestKey: string;
	surface: "message";
	promptNumber: number;
	queryHash: string;
}) => { requestId: string; attemptId: string };

type Turn = {
	prompt: string;
	promptAt: string;
	messageId: string;
	/** Exact current part recorded by the evaluation hook before adding the marker. */
	context: string;
	attempt: Attempt;
};

type Trial = Pick<Window, "project" | "sourceSessionId" | "cutoff" | "review"> & {
	/** Freeze this single ordinary observation before running the synthetic session. */
	source: {
		memoryId: number;
		memoryImportKey: string;
		memoryRev: number;
		observedAt: string;
		body: string;
	};
	claim: string;
	turns: readonly Turn[];
};

type Receipt = {
	receiptId: string;
	at: string;
	/** Only the final user message as seen by the independent local receiver. */
	text: string;
};

export function receiptMarker(session: string, message: string) {
	return `\nreceipt186:${session}:${message}`;
}

export function receiptClaimId(claim: string) {
	return createHash("sha256").update(claim).digest("hex");
}

function matchesAttempt(sessionID: string, turn: Turn, identity: Identity) {
	const { attempt, messageId } = turn;
	if (!attempt.queryHashSha256 || !messageId.trim() || !turn.prompt.trim()) return false;
	const expected = identity({
		sessionID,
		requestKey: messageId,
		surface: "message",
		promptNumber: attempt.promptNumber ?? 0,
		queryHash: attempt.queryHashSha256,
	});
	return expected.requestId === attempt.requestId && expected.attemptId === attempt.attemptId;
}

function matchesClaim({ source, claim }: Trial, { context, attempt }: Turn) {
	if (!claim.trim() || /[\r\n]/.test(claim) || !source.body.split("\n").includes(`- ${claim}`))
		return false;
	const selected = attempt.exposures.filter((row) => row.disposition === "selected");
	if (attempt.selectedCount !== 1 || selected.length !== 1) return false;
	const [item] = selected;
	if (
		!item ||
		item.memoryId !== source.memoryId ||
		item.memoryImportKey !== source.memoryImportKey ||
		item.memoryRev !== source.memoryRev
	)
		return false;
	const sections = context.split("\n## Observations\n");
	const observation = sections[1] ?? "";
	return (
		context.startsWith("[codemem context]\n") &&
		sections.length === 2 &&
		observation.startsWith(`[${item.memoryId}] `) &&
		observation.slice(observation.indexOf("\n") + 1) === source.body
	);
}

/** Evaluation only. The caller supplies the tested plugin's promptPackIdentity.
 * Neither a hook capture nor a ledger status can substitute for a receiver row. */
export function scoreReceivedCorrections(
	trial: Trial,
	receipts: readonly Receipt[],
	identity: Identity,
) {
	const unknown = { corrections: null, repeatedCorrections: null };
	const { turns, sourceSessionId, project, cutoff, review } = trial;
	if (receipts.length !== turns.length) return unknown;
	const seen = new Set<string>();
	const byText = new Map<string, string>();
	for (const { receiptId, text, at } of receipts) {
		if (!receiptId.trim() || seen.has(receiptId) || byText.has(text)) return unknown;
		seen.add(receiptId);
		byText.set(text, at);
	}
	const claimId = receiptClaimId(trial.claim);
	const targets: Target[] = [];
	for (const turn of turns) {
		if (!matchesAttempt(sourceSessionId, turn, identity) || !matchesClaim(trial, turn))
			return unknown;
		const text = turn.prompt + turn.context + receiptMarker(sourceSessionId, turn.messageId);
		const handedOffAt = byText.get(text);
		if (!handedOffAt) return unknown;
		byText.delete(text);
		targets.push({
			claimId,
			promptEventId: turn.messageId,
			promptAt: turn.promptAt,
			attemptId: turn.attempt.attemptId,
			attempt: turn.attempt,
			observation: trial.source,
			handedOffAt,
		});
	}
	return scoreAttemptCorrections({ project, sourceSessionId, claimId, cutoff, targets, review });
}
