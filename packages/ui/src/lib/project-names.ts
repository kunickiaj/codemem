/* Names as a review shows them. Project names are written the way the CLI writes them. */

/** Characters that show as nothing, as an ordinary space, or not at all as themselves. */
const HIDDEN =
	/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?! )\p{Zs}/u;

const NOT_PLAIN_ASCII = /[^ -~]/u;

const escaped = (character: string) => `\\u{${character.codePointAt(0)?.toString(16)}}`;

/**
 * The name of a device, a person or a Team, with its hidden characters written out. A backslash is
 * doubled, so that a name can't pass for one with a hidden character.
 */
export const shownName = (name: string): string =>
	Array.from(name.replaceAll("\\", "\\\\"), (character) =>
		HIDDEN.test(character) ? escaped(character) : character,
	).join("");

function visible(character: string, hidden: RegExp): string {
	if (hidden.test(character)) return escaped(character);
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
