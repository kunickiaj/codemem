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
	return;
}

function intentFor(prefix: string, scope: LearningApplicability) {
	if (/^(?:everywhere|across all my projects|in all my projects)$/i.test(prefix)) return "personal";
	if (/^(?:in|for) this (?:repo|repository|project)$/i.test(prefix)) return "project";
	const branch = /^in this repo on branch ([a-z0-9._/-]+)$/i.exec(prefix)?.[1];
	if (branch && branch === scope.branch) return "project";
	return;
}

export function interpretGuidance(excerpt: string, scope: LearningApplicability) {
	const match = /^([^,\r\n]+), ([a-z ]+)\.?$/i.exec(excerpt);
	if (!match?.[1] || !match[2]) return;
	const intent = intentFor(match[1], scope);
	if (!intent) return;
	const instruction = match[2].toLowerCase().replace(/ instead$/, "");
	const meaning = decisionFor(instruction);
	if (meaning) return { intent, ...meaning } as const;
	return;
}
