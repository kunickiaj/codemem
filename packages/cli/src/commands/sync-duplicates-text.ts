/* How the `codemem sync duplicates` commands show one stored copy of a memory. */

import type { MemoryCopyState, SetAsideCopy, StoredMemoryCopy } from "@codemem/core";

/** What each state means to the person, and why the copy is still stored. */
const STATE_TEXT: Record<MemoryCopyState, string> = {
	live: "in use",
	only_me: "in use, Only me",
	set_aside: "not shown on this device, because you use another copy",
	forgotten: "forgotten, kept so an older version can't bring it back",
	moved: "left behind when the memory moved to another Space",
	removed_here: "removed from this device only, kept so an older version can't bring it back",
	inactive: "not in use, and codemem can't tell why",
};

/** Titles and Space names can come from other people, so nothing in them may control the terminal. */
export function printable(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ");
}

/** The copy's Space and state. `changedAt` is added when it helps to tell copies apart. */
export function copyLine(
	{ id, title, state, written_here, space }: StoredMemoryCopy,
	changedAt?: string,
): string {
	const place = space ? printable(space.label || space.id) : "Space not available on this device";
	const author = written_here ? "written on this device" : "not written on this device";
	const changed = changedAt ? `; last changed ${printable(changedAt)}` : "";
	return `  #${id} ${printable(title)}\n      ${place}: ${STATE_TEXT[state]}; ${author}${changed}`;
}

/** What `codemem sync doctor` says about the copies that the person doesn't use on this device. */
export function setAsideLines(copies: readonly SetAsideCopy[]): string[] {
	if (copies.length === 0) return [];
	const newer = copies.filter((copy) => copy.newer_than_used).length;
	const alone = copies.filter((copy) => copy.only_one_left).length;
	return [
		`Copies you don't use on this device: ${copies.length}. To see them, run \`codemem sync duplicates --set-aside\`.`,
		...(newer > 0 ? [`  With a newer text than the copy in use: ${newer}.`] : []),
		...(alone > 0
			? [`  With no other copy in use, so the memory isn't shown here: ${alone}.`]
			: []),
	];
}
