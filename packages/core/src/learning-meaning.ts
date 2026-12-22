import type { LearningApplicability } from "./learning-claim-store.js";

// Negative evidence only. An unrecognized phrase says nothing about standing intent.
export function hasOneOffLimit(field: string) {
	const text = field.toLowerCase().replaceAll("’", "'").replace(/\s+/gu, " ");
	return (
		/\b(?:this once|just this time|this time only|for (?:today|tonight) only)\b/u.test(text) ||
		/\bfor (?:today's|tonight's) (?:[a-z-]+ ){1,4}(?:alone|only)\b/u.test(text) ||
		/\bfor (?:this|the next) (?:run|session|task|request|rehearsal|attempt|demo|turn) (?:alone|only)\b/u.test(
			text,
		)
	);
}

// Only complete, affirmative instructions in these decision families have a
// known interpretation. Do not strip qualifiers or infer scope from repetition.
function decisionFor(instruction: string) {
	const detail =
		/^(?:use|give|send|provide) (short|brief|concise|detailed) (?:progress|status) (?:updates|reports)$/.exec(
			instruction,
		)?.[1] ??
		/^keep (?:progress|status) (?:updates|reports) (short|brief|concise|detailed)$/.exec(
			instruction,
		)?.[1];
	if (detail) {
		return {
			decision: "progress_detail",
			alternative: detail === "detailed" ? "detailed" : "brief",
		};
	}
	const first =
		/^(?:run|start with) (targeted tests|focused tests|the full suite|all tests)( first)?$/.exec(
			instruction,
		);
	if (first && (instruction.startsWith("start with ") || first[2])) {
		const full = first[1] === "the full suite" || first[1] === "all tests";
		return { decision: "test_order", alternative: full ? "full" : "targeted" };
	}
	const manager =
		/^(?:use|prefer) (npm|pnpm|yarn|bun)(?: as the package manager| for package management)$/.exec(
			instruction,
		)?.[1];
	if (manager) return { decision: "package_manager", alternative: manager };
	const timeout = /^(?:use|prefer) (short|long) api timeouts$/.exec(instruction)?.[1];
	if (timeout) return { decision: "api_timeout", alternative: timeout };
	return;
}

function intentFor(prefix: string, scope: LearningApplicability) {
	if (/^(?:everywhere|across all my projects|in all my projects)$/i.test(prefix)) return "personal";
	if (/^(?:in|for) this (?:repo|repository|project)$/i.test(prefix)) return "project";
	const branch = /^in this repo on branch ([a-z0-9._/-]+)$/i.exec(prefix)?.[1];
	if (branch && branch === scope.branch) return "project";
	return;
}

function preferenceFor(choice: string) {
	const detail = /^(short|brief|concise|detailed) (?:progress|status) (?:updates|reports)$/.exec(
		choice,
	);
	if (detail) return decisionFor(`give ${choice}`);
	return decisionFor(`prefer ${choice}`);
}

const FIRST_PERSON_PREFERENCE =
	/^(?:(?:in|for) this (?:repo|repository|project), )?i prefer ([a-z ]+)\.?$/i;

export function interpretGuidance(excerpt: string, scope: LearningApplicability) {
	const preference = FIRST_PERSON_PREFERENCE.exec(excerpt);
	if (preference?.[1]) {
		const meaning = preferenceFor(preference[1].toLowerCase());
		if (meaning) return { intent: "personal", ...meaning } as const;
		return;
	}
	const match = /^([^,\r\n]+), ([a-z ]+)\.?$/i.exec(excerpt);
	if (!match?.[1] || !match[2]) return;
	const intent = intentFor(match[1], scope);
	if (!intent) return;
	const instruction = match[2].toLowerCase().replace(/ instead$/, "");
	const meaning = decisionFor(instruction);
	if (meaning) return { intent, ...meaning } as const;
	return;
}

// A name is part of the statement, never an account identifier. Keep the
// subject in the original excerpt rather than trying to resolve it to a user.
export function descriptiveSubject(excerpt: string) {
	const speaker = /^([@\p{L}\p{M}\d_-]+(?: [\p{L}\p{M}-]+){0,2}) prefers [^.!?\r\n]+\.?$/u.exec(
		excerpt,
	)?.[1];
	if (speaker && describesAnotherPerson(speaker)) return "other_preference";
	if (/^the (?:service|api) timeout is [1-9]\d{0,5} (?:seconds|milliseconds)\.?$/i.test(excerpt))
		return "fact";
	if (
		/^this (?:repo|repository|project) uses (?:npm|pnpm|yarn|bun) as its package manager\.?$/i.test(
			excerpt,
		)
	)
		return "fact";
	return;
}

function describesAnotherPerson(speaker: string) {
	if (/^(?:(?:my|our) (?:teammate|colleague)(?: [\p{L}\p{M}]+)?|@[a-z0-9_-]+)$/iu.test(speaker))
		return true;
	if (
		/^(?:Nobody|Someone|Somebody|Anyone|Anybody|Everyone|Everybody|User|Team|Project|It)$/i.test(
			speaker,
		)
	)
		return false;
	return speaker.split(" ").every((part) => /^\p{Lu}[\p{L}\p{M}]+$/u.test(part));
}

type Passage = { excerpt: string; start: number; end: number };

function sentenceBoundary({ excerpt, start, end }: Passage, field: string) {
	const before = field.slice(0, start);
	const after = field.slice(end);
	const finalPeriod = after.trim() === "." && !excerpt.endsWith(".");
	if (!before.trim() && (!after.trim() || finalPeriod)) return "standalone";
	if (before.trim() && !/\.\s+$/u.test(before)) return "partial";
	if (after.trim() && !finalPeriod && !(excerpt.endsWith(".") && /^\s+[A-Z]/u.test(after)))
		return "partial";
	return "embedded";
}

/** Classify a passage only inside the current review snapshot. A personal
 * instruction describes the confirming speaker, never whoever can read it. */
export function interpretLesson(
	passage: Passage,
	context: {
		field: string | null | undefined;
		repository: string;
		confirmedScope: LearningApplicability | undefined;
	},
) {
	const { field, confirmedScope, repository } = context;
	const { excerpt, start, end } = passage;
	const unknown = { subject: "unknown", guidance: undefined } as const;
	// Don't let a selected span strip a speaker, quote or qualification.
	if (!field || field.slice(start, end) !== excerpt || hasOneOffLimit(field)) return unknown;
	const boundary = sentenceBoundary(passage, field);
	if (boundary === "partial") return unknown;
	const subject = descriptiveSubject(excerpt);
	if (subject) return { subject, guidance: undefined } as const;
	if (!confirmedScope || !repository || confirmedScope.projectKey !== repository) return unknown;
	const guidance = interpretGuidance(excerpt, confirmedScope);
	if (!guidance) return unknown;
	// A separate sentence can attribute first-person wording to someone else.
	if (boundary !== "standalone" && FIRST_PERSON_PREFERENCE.test(excerpt)) return unknown;
	return {
		subject: guidance.intent === "personal" ? "personal_preference" : "project_convention",
		guidance,
	} as const;
}
