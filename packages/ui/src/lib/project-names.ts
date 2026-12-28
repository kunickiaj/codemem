/* Project names as a review shows them, written the way the CLI writes them. */

/** Characters that show as nothing, as an ordinary space, or not at all as themselves. */
const HIDDEN =
	/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;

function visible(character: string): string {
	if (HIDDEN.test(character)) return `\\u{${character.codePointAt(0)?.toString(16)}}`;
	return character === '"' || character === "\\" ? `\\${character}` : character;
}

/**
 * A Project's name in quotes, so that it can't pass for a list or for the words around it. Hidden
 * characters are written out, so that two different names don't read the same.
 */
export const quotedProject = (projectName: string) =>
	`"${Array.from(projectName, visible).join("")}"`;
