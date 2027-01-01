/** Somebody else chose the name of their device, so it can't hide characters or fill the page. */
const MAX_NAME_LENGTH = 80;

/** The name on one line, without hidden characters. Empty when nothing of it can be read. */
export function readableName(name: string | null | undefined): string {
	const shown = (name ?? "")
		.replace(/[\p{Cc}\p{Z}]/gu, " ")
		.replace(/[\p{C}\p{Default_Ignorable_Code_Point}]/gu, "")
		.replace(/ +/gu, " ")
		.trim();
	return [...shown].slice(0, MAX_NAME_LENGTH).join("").trim();
}
