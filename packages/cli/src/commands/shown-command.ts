import { resolveDbOpt } from "../shared-options.js";
import type { SpaceOptions } from "./coordinator-domain-access.js";

/**
 * Shells read apostrophes and backslashes differently inside quotes, and nobody sees a hidden
 * character, so no command has them.
 */
const shellWord = (value: string) => {
	if (/^[\w./:@=-]+$/.test(value)) return value;
	return /['\\\p{C}\p{Zl}\p{Zp}]/u.test(value) ? null : `'${value}'`;
};

/**
 * A coordinator command that the admin can run next, with the paths of this one. Null when it
 * can't be copied.
 */
export function shownCommand(words: readonly string[], options: SpaceOptions): string | null {
	const all = [
		...["codemem", "coordinator", ...words],
		...[
			["--db-path", resolveDbOpt(options)],
			["--config", options.config],
			["--keys-dir", options.keysDir],
		].flatMap(([flag, value]) => (value ? [flag as string, value] : [])),
	].map(shellWord);
	return all.includes(null) ? null : all.join(" ");
}
