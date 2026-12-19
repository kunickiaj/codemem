import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createSupervisedPilot, reproducePilot } from "./learning-supervised.eval.js";

type Ask = (prompt: string) => Promise<string>;
type Pilot = ReturnType<typeof createSupervisedPilot>;
type Card = Pilot["cards"][number];
const format = "offline-learning-review-v1";

function digest(input: unknown) {
	return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

// Treat rendered memory text as quoted data, including terminal controls.
function quote(text: string) {
	return JSON.stringify(text).replace(
		/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

async function choose(ask: Ask, prompt: string, options: readonly string[]) {
	const menu = options.map((item, index) => `${index + 1}. ${item}`).join("  ");
	for (;;) {
		const answer = (await ask(`${prompt}\n${menu}\nEnter a number or q to stop: `)).trim();
		if (answer === "q") throw new Error("Review cancelled");
		const index = options.findIndex((_, i) => String(i + 1) === answer);
		if (index >= 0) return index;
	}
}

function taskContext(card: Card) {
	return `${card.brief ? `Scenario: ${quote(card.brief)}\n` : ""}Task: ${quote(card.prompt)}`;
}

function passageGroups(card: Card) {
	const groups = new Map<string, number[]>();
	for (const [i, text] of card.items.entries()) {
		const key = card.brief ? text : String(i);
		const indices = groups.get(key) ?? [];
		indices.push(i);
		groups.set(key, indices);
	}
	return [...groups.values()].map((indices) => {
		const titles = new Set(
			indices.flatMap((i) => (card.titles?.[i] ? [quote(card.titles[i])] : [])),
		);
		const copies = indices.length > 1 ? ` (${indices.length} copies)` : "";
		const sources = titles.size ? `\n   From: ${[...titles].join(", ")}` : "";
		const first = indices[0];
		if (first === undefined) throw new Error("Empty passage group");
		const excerpt = card.items[first];
		if (excerpt === undefined) throw new Error("Missing passage");
		return { indices, excerpt, sources, label: `${quote(excerpt)}${copies}${sources}` };
	});
}

async function gradePassage(ask: Ask, card: Card, excerpt: string, prompt: string) {
	const grades = ["obsolete", "irrelevant", "unauthorized", "unknown"];
	if (card.claims.length) grades.unshift("useful");
	const grade = grades[await choose(ask, prompt, grades)];
	// Never reveal the frozen answer key during a blinded replay. An unmatched
	// useful judgment stays in the record and leaves the evidence incomplete.
	if (card.brief)
		return {
			grade,
			claim: grade === "useful" && card.claims.includes(excerpt) ? excerpt : undefined,
		};
	let claim: string | undefined;
	if (grade === "useful") {
		if (card.claims.includes(excerpt)) claim = excerpt;
		else {
			const options = [...card.claims.map(quote), "No match (record as unknown)"];
			claim = card.claims[await choose(ask, "Which expected claim?", options)];
			if (!claim) return { grade: "unknown" };
		}
	}
	// Rendered recall and retained candidate evidence are not adoption proposals.
	if (card.context !== undefined) return { grade, claim };
	const decisions = ["accepted", "rejected", "undecided", "not a proposal"];
	const choice = await choose(ask, "Proposal decision (evaluation only)", decisions);
	return { grade, claim, ...(choice === 3 ? {} : { decision: decisions[choice] }) };
}

async function gradeCard(ask: Ask, card: Card, position: string) {
	const groups = passageGroups(card);
	const list = groups.map(({ label }, i) => `${i + 1}. ${label}`).join("\n");
	const guide = card.brief
		? "\nGrade each statement for this task. One grade covers all copies on this card.\nUseful = correct and helpful. Unauthorized = outside permitted access.\nObsolete = superseded here. Irrelevant = unrelated. Unknown = not enough evidence."
		: "";
	const heading = `\nCard ${position}\n${taskContext(card)}${guide}\nPassages:\n${list}`;
	const items: Awaited<ReturnType<typeof gradePassage>>[] = [];
	if (!groups.length) await choose(ask, `${heading}\nNo passages.`, ["Confirm empty card"]);
	for (const [index, group] of groups.entries()) {
		const prompt = `${index === 0 ? heading : group.sources}\nPassage ${index + 1}/${groups.length}: ${quote(group.excerpt)}`;
		const result = await gradePassage(ask, card, group.excerpt, prompt);
		for (const i of group.indices) items[i] = result;
	}
	return { id: card.id, items };
}

function quotedLines(text: string) {
	return text
		.split("\n")
		.filter((line) => line.trim())
		.map(quote)
		.join("\n");
}

function removalDetail(audit: ReturnType<Pilot["openAudits"]>[number], ref: string) {
	const loss = audit.losses.find((item) => item.reference === ref);
	if (!loss) return `Check the separate evidence for reference ${ref}.`;
	const label = loss.copyLabel
		? ` ${quote(loss.title ?? "Untitled")}, ${loss.copyLabel}`
		: `, [${loss.start}, ${loss.end})`;
	return `Source ${loss.source}${label}: ${quote(loss.excerpt)}`;
}

async function auditLosses(pilot: Pilot, ask: Ask) {
	for (const audit of pilot.openAudits()) {
		const card = pilot.cards.find((item) => item.id === audit.id);
		if (!card) throw new Error("Missing audit card");
		const context = `Grades sealed. ${taskContext(card)}\nBefore:\n${quotedLines(audit.baseline ?? "")}\nAfter:\n${quotedLines(card.context ?? card.items.join("\n"))}\nCheck each removed occurrence separately, even if the same text appears elsewhere.`;
		const suppressions = [];
		for (const [i, ref] of audit.references.entries()) {
			const detail = removalDetail(audit, ref);
			const options = ["verified", "incorrect", "unknown"];
			const index = await choose(
				ask,
				`${i === 0 ? context : taskContext(card)}\nRemoval ${i + 1}/${audit.references.length}\n${detail}\nWas this removal justified? Choose unknown if evidence is insufficient.`,
				options,
			);
			suppressions.push(options[index]);
		}
		pilot.recordAudit({ id: audit.id, suppressions });
	}
}

type FollowUps = Parameters<typeof createSupervisedPilot>[1];

export async function conductOfflineReview(input: unknown, ask: Ask, followUps: FollowUps = []) {
	const inputHash = digest([input, followUps]);
	const pilot = createSupervisedPilot(input, followUps);
	for (const [index, card] of pilot.cards.entries()) {
		pilot.record(await gradeCard(ask, card, `${index + 1}/${pilot.cards.length}`));
	}
	await auditLosses(pilot, ask);
	return { format, inputHash, report: pilot.finish() };
}

export function verifyOfflineReview(input: unknown, artifact: unknown, followUps: FollowUps = []) {
	const saved = z
		.strictObject({
			format: z.literal(format),
			inputHash: z.literal(digest([input, followUps])),
			report: z.unknown(),
		})
		.parse(artifact);
	return reproducePilot(input, saved.report, followUps);
}

const revision = z.object({ memoryImportKey: z.string(), memoryRev: z.int().nonnegative() });
const link = revision.extend({
	attemptId: z.uuid(),
	promptEventId: z.string(),
	claimId: z.string(),
});
const time = z.iso.datetime({ offset: true });
const targetEvidence = z.object({
	promptEventId: z.string(),
	promptAt: time,
	claimId: z.string(),
	handedOffAt: time.nullable(),
	observation: z.union([revision.extend({ observedAt: time }), z.enum(["absent", "unknown"])]),
	attemptId: z.uuid().nullable(),
	attempt: z
		.object({
			attemptId: z.uuid(),
			startedAt: time,
			completedAt: time.nullable(),
			retentionPinned: z.boolean(),
			retentionUntil: time.nullable(),
			deliveryStatus: z.string(),
			exposures: z.array(
				z.object({
					attemptId: z.uuid(),
					disposition: z.string(),
					handoffStatus: z.string(),
					memoryActive: z.boolean().nullable(),
					memoryDeletedAt: z.string().nullable(),
				}),
			),
		})
		.nullable(),
});
const evidenceFile = z.array(
	z.object({
		binding: z.string().regex(/^[a-f0-9]{64}$/),
		window: z.object({
			project: z.string(),
			sourceSessionId: z.string(),
			claimId: z.string(),
			cutoff: time,
			targets: z.array(targetEvidence),
			review: z
				.object({
					through: time,
					links: z.array(link),
					corrections: z.array(link.extend({ eventId: z.string(), at: time })),
				})
				.nullable(),
		}),
	}),
);

function readFollowUps(path: string | undefined): FollowUps {
	if (path === undefined) return [];
	const raw = JSON.parse(readFileSync(path, "utf8"));
	// Keep original field order and unscored ledger fields in the evidence digest.
	evidenceFile.parse(raw);
	return raw;
}

async function main() {
	const [action, source, target, windows, extra] = process.argv.slice(2);
	if (!source || !target || extra !== undefined || !["review", "verify"].includes(action ?? "")) {
		console.error("Usage: review|verify <frozen.json> <report.json> [follow-ups.json]");
		process.exitCode = 1;
		return;
	}
	const input = JSON.parse(readFileSync(source, "utf8"));
	const followUps = readFollowUps(windows);
	if (action === "verify") {
		const report = verifyOfflineReview(input, JSON.parse(readFileSync(target, "utf8")), followUps);
		console.log("Reproduced offline result:", report.verdict, report.replayCoverage);
		return;
	}
	if (!process.stdin.isTTY || !process.stdout.isTTY)
		throw new Error("Interactive terminal required");
	if (existsSync(target))
		throw Object.assign(new Error("Report already exists"), { code: "EEXIST" });
	const answers = await promptReviewer(input, followUps);
	const json = JSON.stringify(answers, null, 2);
	verifyOfflineReview(input, JSON.parse(json), followUps);
	writeFileSync(target, json, { flag: "wx", mode: 0o600 });
	console.log("Offline result only:", answers.report.verdict, answers.report.reasons);
}

async function promptReviewer(input: unknown, followUps: FollowUps) {
	const terminal = createInterface({ input: process.stdin, output: process.stdout });
	const controller = new AbortController();
	// Closing readline alone can leave a pending question unresolved.
	terminal.once("close", () => controller.abort());
	terminal.once("SIGINT", () => terminal.close());
	try {
		return await conductOfflineReview(
			input,
			(prompt) => terminal.question(prompt, { signal: controller.signal }),
			followUps,
		);
	} finally {
		terminal.close();
	}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main().catch((error) => {
		if (process.argv[2] === "verify")
			console.error("Verification failed. Check the frozen input, report and follow-up file.");
		else if (error?.code === "EEXIST")
			console.error("Report already exists. Choose a new report path.");
		else
			console.error(
				"Review stopped. Check the input and terminal. Restart with a new report path.",
			);
		process.exitCode = 1;
	});
}
