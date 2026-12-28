/* Project names as a review shows them, written the way the CLI writes them. */

/** Characters that show as nothing, as an ordinary space, or not at all as themselves. */
const HIDDEN =
	/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;

const NOT_PLAIN_ASCII = /[^ -~]/u;

function visible(character: string, hidden: RegExp): string {
	if (hidden.test(character)) return `\\u{${character.codePointAt(0)?.toString(16)}}`;
	return character === '"' || character === "\\" ? `\\${character}` : character;
}

/**
 * A Project's name in quotes, so that it can't pass for a list or for the words around it. Hidden
 * characters are written out, so that two different names don't read the same. A name that isn't
 * in composed form looks like the one that is, so all but its plain characters are written out.
 */
export function quotedProject(projectName: string): string {
	const hidden = projectName === projectName.normalize("NFC") ? HIDDEN : NOT_PLAIN_ASCII;
	return `"${Array.from(projectName, (character) => visible(character, hidden)).join("")}"`;
}
