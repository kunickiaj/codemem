const SPACE_REPAIR_UNAVAILABLE =
	"You can't repair this here because changing a folder's Space is unavailable.";

/** Advice in earlier servers' text to change a folder's Space or name, and what replaces it. */
const UNAVAILABLE_ADVICE: ReadonlyArray<[advice: string, replacement: string]> = [
	[" Review the git remote or path before assigning a non-local Sharing domain.", ""],
	[" Resolve the conflicting mappings before sharing this Project.", ""],
	[" until the mappings agree.", "."],
	[" Confirm before mapping; this does not grant", " This does not grant"],
	[
		"Assign a stable canonical Project identity.",
		"Sharing needs a path, Git remote, or workspace ID.",
	],
	[
		"Restore or replace the inactive enforcement boundary.",
		"Restore the inactive enforcement boundary.",
	],
	[
		"Assign each Project to its own managed scope and move its memories out of the shared boundary.",
		SPACE_REPAIR_UNAVAILABLE,
	],
	[
		"Repair the ambiguous legacy Project-to-scope mapping in Advanced settings.",
		SPACE_REPAIR_UNAVAILABLE,
	],
];

/** A server's text, without the advice an earlier one gives to make changes that are unavailable. */
export function withoutUnavailableAdvice(text: string): string {
	return UNAVAILABLE_ADVICE.reduce(
		(shown, [advice, replacement]) => shown.replace(advice, replacement),
		text,
	);
}
