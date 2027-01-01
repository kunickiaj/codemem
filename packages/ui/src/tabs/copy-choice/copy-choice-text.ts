/* The words for one stored copy, shared by the dialog and the lists in Devices. */

import type { CopyWithAnswer, SetAsideCopy } from "../../lib/api/copy-choice";
import { formatDate } from "../../lib/format";

type StoredCopy = Pick<SetAsideCopy, "space" | "state" | "title" | "written_here">;

/** What each state means to the person, except for the copies in use. */
const STATE_TEXT: Partial<Record<StoredCopy["state"], string>> = {
	set_aside: "Not shown on this device",
	forgotten: "Forgotten",
	moved: "Left behind when the memory moved to another Space",
	removed_here: "Removed from this device",
	inactive: "Not in use",
};

/** Other people can choose titles and Space names. Direction characters could reorder the rest. */
export const shownText = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ");

export const spaceOf = ({ space }: Pick<StoredCopy, "space">) =>
	space ? shownText(space.label || space.id) : "Space not available on this device";

export const titleOf = ({ title }: Pick<StoredCopy, "title">) =>
	shownText(title).trim() || "(untitled)";

/** What tells this copy apart from the others. */
export function factsOf(copy: CopyWithAnswer): string[] {
	const isUsed = copy.answer === "already_chosen";
	return [
		isUsed ? "The only copy this device uses" : STATE_TEXT[copy.state],
		copy.state === "only_me" ? "Only me" : undefined,
		copy.written_here ? "Written on this device" : undefined,
		`Last changed ${formatDate(copy.updated_at)}`,
	].filter((fact): fact is string => Boolean(fact));
}
