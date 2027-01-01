/**
 * A person's choice of which copy of a memory this device uses, for `codemem sync duplicates use`.
 *
 * Everything is worked out from the copies this device may read. A copy it may not read is neither
 * named nor changed, and no answer shows that there is one: a memory whose other copies can't be read
 * gets the answer of a memory with nothing to choose.
 */

import { createHash } from "node:crypto";
import {
	copySetAsideAt,
	endCopySetAside,
	setAsideCopyIds,
	setCopyAside,
} from "./copies-set-aside.js";
import type { Database } from "./db.js";
import { countCopyChoice } from "./device-answers.js";
import { askToGoBack } from "./exchange-positions.js";
import { waitingForCopyChoice } from "./exchange-waiting.js";
import { clockDeviceIdFromMetadataJson } from "./memory-clock.js";
import { describeCopies, type StoredMemoryCopy } from "./memory-copies.js";
import { storedCopyId } from "./memory-copy-provenance.js";
import { storedPlacementId } from "./memory-placement.js";
import { readableCopiesOf, readableSetAsideRows } from "./memory-reads.js";
import { readStreamAgain } from "./read-again-after-answer.js";
import type { MemoryStore } from "./store.js";
import type { MemoryItem } from "./types.js";
import { listedForCopyChoice } from "./unapplied-changes.js";
import { compareVersions, type VersionClock } from "./version-clock.js";

/** What a person reads in a memory. A difference in any of these needs a second look. */
const TEXT_FIELDS = [
	"kind",
	"title",
	"subtitle",
	"body_text",
	"narrative",
	"facts",
	"concepts",
	"files_read",
	"files_modified",
	"tags_text",
] as const satisfies ReadonlyArray<keyof MemoryItem>;

export type CopyText = Record<(typeof TEXT_FIELDS)[number], string>;

export interface ChoosableCopy extends StoredMemoryCopy {
	updated_at: string;
	/** Null, with an empty title, for a copy that isn't in use: its text may have been deleted. */
	text: CopyText | null;
}

export type CopyChoiceRefusal =
	/** No memory with this ID, or none that this device may read. */
	| "not_found"
	| "nothing_to_choose"
	/** The copy was forgotten, removed or left behind by a move. */
	| "not_in_use"
	/** Another copy was written on this device. */
	| "written_here"
	| "already_chosen";

export type RefusedCopyChoice =
	| { status: Exclude<CopyChoiceRefusal, "written_here"> }
	/** `use_instead` is the copy that was written here, or null when that one can't be chosen either. */
	| { status: "written_here"; use_instead: number | null };

export interface CopyChoice {
	keep: ChoosableCopy;
	/** The copies that the choice sets aside. */
	others: ChoosableCopy[];
	texts_differ: boolean;
	/**
	 * Another copy that an author's text can name by its placement, when `keep` can't be named. If that
	 * copy is set aside, such a text still isn't applied.
	 */
	better_for_sync: number | null;
	/** Stands for the copies as they are shown here. The choice is stored only while it still fits. */
	shown: string;
}

export type CopyChoicePreview = { status: "choice"; choice: CopyChoice } | RefusedCopyChoice;

export function previewCopyChoice(store: MemoryStore, keepId: number): CopyChoicePreview {
	return store.db.transaction(() => readChoice(store, keepId))();
}

interface ReadableCopies {
	rows: readonly MemoryItem[];
	copies: readonly ChoosableCopy[];
}

function readCopies(store: MemoryStore, memoryId: number): ReadableCopies {
	const rows = readableCopiesOf(store, memoryId);
	const copies = describeCopies(store, rows).map((copy, index) =>
		choosable(copy, rows[index] as MemoryItem),
	);
	return { rows, copies };
}

/** A copy with what choosing it would answer. `choice` stands for one that can be chosen. */
export interface CopyWithAnswer extends ChoosableCopy {
	answer: "choice" | CopyChoiceRefusal;
	better_for_sync: number | null;
}

export type CopiesToCompare =
	| { status: "copies"; copies: CopyWithAnswer[]; texts_differ: boolean; shown: string }
	| { status: "not_found" | "nothing_to_choose" };

/**
 * Every copy of a memory with the answer that `previewCopyChoice` gives for it, for a view where a
 * person compares them first. `shown` fits whichever of them is then chosen.
 */
export function compareCopies(store: MemoryStore, memoryId: number): CopiesToCompare {
	return store.db.transaction((): CopiesToCompare => {
		const read = readCopies(store, memoryId);
		if (read.copies.length === 0) return { status: "not_found" };
		if (read.copies.length === 1) return { status: "nothing_to_choose" };
		const texts = read.copies.flatMap(({ text }) => text ?? []);
		return {
			status: "copies",
			copies: read.copies.map((copy) => {
				const answer = choiceOf(store, read, copy.id);
				const better = answer.status === "choice" ? answer.choice.better_for_sync : null;
				return { ...copy, answer: answer.status, better_for_sync: better };
			}),
			texts_differ: texts.some((text) => !sameText(text, texts[0] ?? null)),
			shown: fingerprint(store.db, read.copies, read.rows),
		};
	})();
}

/** Whether choosing at least one of these copies of a memory wouldn't be refused. */
export const canChooseOneOf = (store: MemoryStore, copyIds: readonly number[]): boolean =>
	copyIds.some((id) => previewCopyChoice(store, id).status === "choice");

const readChoice = (store: MemoryStore, keepId: number): CopyChoicePreview =>
	choiceOf(store, readCopies(store, keepId), keepId);

function choiceOf(
	store: MemoryStore,
	{ rows, copies }: ReadableCopies,
	keepId: number,
): CopyChoicePreview {
	const keep = copies.find(({ id }) => id === keepId);
	if (!keep) return { status: "not_found" };
	const others = copies.filter(({ id }) => id !== keepId);
	if (others.length === 0) return { status: "nothing_to_choose" };
	if (keep.text === null) return { status: "not_in_use" };
	if (others.some((copy) => copy.written_here))
		return { status: "written_here", use_instead: onlyCopyWrittenHere(copies) };
	if (isChosen(store.db, rows, keepId)) return { status: "already_chosen" };
	return {
		status: "choice",
		choice: {
			keep,
			others,
			texts_differ: others.some(({ text }) => text !== null && !sameText(text, keep.text)),
			better_for_sync: betterForSync(store.db, keepId, others),
			shown: fingerprint(store.db, copies, rows),
		},
	};
}

function onlyCopyWrittenHere(copies: readonly ChoosableCopy[]): number | null {
	const [copy, ...more] = copies.filter(({ written_here }) => written_here);
	return copy?.text && more.length === 0 ? copy.id : null;
}

function choosable(copy: StoredMemoryCopy, row: MemoryItem): ChoosableCopy {
	const inUse = row.active === 1 && !row.deleted_at;
	const { updated_at } = row;
	return inUse
		? { ...copy, updated_at, text: textOf(row) }
		: { ...copy, updated_at, title: "", text: null };
}

const textOf = (row: MemoryItem): CopyText =>
	Object.fromEntries(TEXT_FIELDS.map((field) => [field, row[field] ?? ""])) as CopyText;

const sameText = (one: CopyText, other: CopyText | null): boolean =>
	TEXT_FIELDS.every((field) => one[field] === other?.[field]);

function isChosen(db: Database, rows: readonly MemoryItem[], keepId: number): boolean {
	const setAside = setAsideIds(db, rows);
	return rows.every(({ id }) => setAside.has(id) === (id !== keepId));
}

const setAsideIds = (db: Database, [row]: readonly MemoryItem[]): Set<number> =>
	new Set(row?.import_key ? setAsideCopyIds(db, row.import_key) : []);

function betterForSync(
	db: Database,
	keepId: number,
	others: readonly ChoosableCopy[],
): number | null {
	if (storedPlacementId(db, keepId) !== null) return null;
	const named = others.filter(({ id, text }) => text && storedPlacementId(db, id) !== null);
	return named.length === 1 ? (named[0]?.id ?? null) : null;
}

/** Changes with every field of a shown copy, with what it is described as, and with their number. */
function fingerprint(
	db: Database,
	copies: readonly ChoosableCopy[],
	rows: readonly MemoryItem[],
): string {
	const stored = rows.map((row) => [storedCopyId(db, row.id), row]);
	return createHash("sha256")
		.update(JSON.stringify([copies, stored]))
		.digest("hex");
}

export type CopyChoiceResult =
	| { status: "chosen"; set_aside: number[]; reads_again: boolean }
	/** The copies or the access to them are no longer what the person was shown. */
	| { status: "changed" }
	| RefusedCopyChoice;

/**
 * Uses one copy on this device and sets the other readable ones aside. `shown` is what the preview
 * gave, so that a person never decides about a copy or a text that they didn't see.
 */
export function chooseCopy(
	store: MemoryStore,
	{ keepId, shown, now }: { keepId: number; shown: string; now: string },
): CopyChoiceResult {
	return store.db
		.transaction((): CopyChoiceResult => {
			const preview = readChoice(store, keepId);
			if (preview.status !== "choice") return preview;
			const { keep, others } = preview.choice;
			if (preview.choice.shown !== shown) return { status: "changed" };
			endCopySetAside(store.db, keep.id);
			for (const { id } of others) setCopyAside(store.db, id, now);
			countCopyChoice(store.db);
			return {
				status: "chosen",
				set_aside: others.map(({ id }) => id),
				reads_again: tryChangesAgain(store, keep.id),
			};
		})
		.immediate();
}

/**
 * Lets the next sync try what waited for this choice. A change that still waits is in front of the
 * position, so its Space isn't read again. One that is only listed was passed, so its Space is. Which
 * of the copies count isn't checked here, because the answer must not show one that can't be read.
 */
function tryChangesAgain(store: MemoryStore, keepId: number): boolean {
	const { db } = store;
	const key = readableCopiesOf(store, keepId)[0]?.import_key;
	if (!key) return false;
	const listed = listedForCopyChoice(db, key);
	for (const waiting of waitingForCopyChoice(db, key)) askToGoBack(db, waiting);
	for (const { peerDeviceId, stream } of listed) readStreamAgain(db, peerDeviceId, stream);
	return listed.length > 0;
}

export interface SetAsideCopy extends StoredMemoryCopy {
	set_aside_at: string;
	/** Whether no other copy of the memory is in use on this device, so it isn't shown at all. */
	only_one_left: boolean;
	/** Whether it got a later text than every copy in use. */
	newer_than_used: boolean;
}

/** The copies that this device doesn't show because a person uses another one. */
export function listSetAsideCopies(store: MemoryStore): SetAsideCopy[] {
	return newestSetAsideCopies(store, Number.POSITIVE_INFINITY).copies;
}

/** The same copies, latest choice first and up to `limit`, with how many there are in all. */
export function newestSetAsideCopies(
	store: MemoryStore,
	limit: number,
): { copies: SetAsideCopy[]; total: number } {
	return store.db.transaction(() => {
		const rows = readableSetAsideRows(store).filter((row) => row.active === 1 && !row.deleted_at);
		const at = new Map(rows.map(({ id }) => [id, copySetAsideAt(store.db, id) ?? ""]));
		const newest = rows.toSorted(
			(one, other) =>
				(at.get(other.id) ?? "").localeCompare(at.get(one.id) ?? "") || one.id - other.id,
		);
		const copies = newest.slice(0, limit).flatMap((row) => describeSetAside(store, row));
		return { copies, total: rows.length };
	})();
}

function describeSetAside(store: MemoryStore, row: MemoryItem): SetAsideCopy[] {
	const rows = readableCopiesOf(store, row.id);
	const copy = describeCopies(store, rows).find(({ id }) => id === row.id);
	const at = copySetAsideAt(store.db, row.id);
	if (!copy || at === null) return [];
	const used = usedCopies(store.db, rows);
	return [
		{
			...copy,
			set_aside_at: at,
			only_one_left: used.length === 0,
			newer_than_used: used.length > 0 && used.every((other) => hasNewerText(row, other)),
		},
	];
}

/** The copies that this device shows. */
function usedCopies(db: Database, rows: readonly MemoryItem[]): MemoryItem[] {
	const setAside = setAsideIds(db, rows);
	return rows.filter((row) => row.active === 1 && !row.deleted_at && !setAside.has(row.id));
}

const clockOf = (row: MemoryItem): VersionClock => [
	row.rev ?? 0,
	row.updated_at ?? "",
	clockDeviceIdFromMetadataJson(row.metadata_json),
];

/** Newer in the order that sync uses, so that both name the same copy. */
const hasNewerText = (one: MemoryItem, other: MemoryItem): boolean =>
	compareVersions(clockOf(one), clockOf(other)) > 0 && !sameText(textOf(one), textOf(other));

export type ShowCopyResult =
	| {
			status: "shown";
			/** Another copy in use that has a newer text than this one. */
			newer_copy: number | null;
	  }
	| { status: "not_found" }
	| { status: "not_set_aside" };

/** Takes back a choice for one copy. It is shown as it is stored now, with every edit since. */
export function showCopyAgain(store: MemoryStore, memoryId: number): ShowCopyResult {
	return store.db
		.transaction((): ShowCopyResult => {
			const rows = readableCopiesOf(store, memoryId);
			const row = rows.find(({ id }) => id === memoryId);
			if (!row) return { status: "not_found" };
			if (!setAsideIds(store.db, rows).has(memoryId)) return { status: "not_set_aside" };
			const newer = usedCopies(store.db, rows).find((other) => hasNewerText(other, row));
			endCopySetAside(store.db, memoryId);
			// A pass that runs now decided about the memory's changes while the copy didn't count.
			countCopyChoice(store.db);
			return { status: "shown", newer_copy: newer?.id ?? null };
		})
		.immediate();
}
