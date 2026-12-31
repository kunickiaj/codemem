/*
 * `codemem sync duplicates use <id>` and `show <id>`: which copy of a memory this device uses, and
 * the way back. A choice needs a person in a terminal who saw every copy, so nothing here chooses
 * with an option.
 */

import * as p from "@clack/prompts";
import {
	type ChoosableCopy,
	type CopyChoice,
	type CopyText,
	chooseCopy,
	listSetAsideCopies,
	MemoryStore,
	previewCopyChoice,
	type RefusedCopyChoice,
	resolveDbPath,
	showCopyAgain,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addDbOption,
	addJsonOption,
	type DbOpts,
	emitJsonError,
	type JsonOpts,
	resolveDbOpt,
} from "../shared-options.js";
import { copyLine, printable } from "./sync-duplicates-text.js";

type CopyOptions = DbOpts & JsonOpts;

const NOT_FOUND = "This device has no memory with this ID that you can read.";

const REFUSED: Record<Exclude<RefusedCopyChoice["status"], "written_here">, string> = {
	not_found: NOT_FOUND,
	nothing_to_choose: "There is nothing to choose for this memory.",
	not_in_use:
		"This copy isn't in use any more. Choose one that is. To see them, run `codemem sync duplicates --all-spaces`.",
	already_chosen: "This device already uses only this copy.",
};

function refusal(refused: RefusedCopyChoice): string {
	if (refused.status !== "written_here") return REFUSED[refused.status];
	const next =
		refused.use_instead === null
			? "To see the copies, run `codemem sync duplicates --all-spaces`."
			: `To use that copy instead, run \`codemem sync duplicates use ${refused.use_instead}\`.`;
	return `Another copy of this memory was written on this device, so you can't stop using it here. ${next}`;
}

const CHANGED =
	"The copies changed after they were shown. Nothing was stored. Run the command again.";
const NOTHING_CHANGED = "Nothing changed.";

const TEXT_LABELS: Record<keyof CopyText, string> = {
	kind: "Kind",
	title: "Title",
	subtitle: "Subtitle",
	body_text: "Text",
	narrative: "Narrative",
	facts: "Facts",
	concepts: "Concepts",
	files_read: "Files read",
	files_modified: "Files changed",
	tags_text: "Tags",
};

function parseId(value: string): number | null {
	const id = /^#?[1-9]\d*$/.test(value) ? Number(value.replace("#", "")) : Number.NaN;
	return Number.isSafeInteger(id) ? id : null;
}

const canAsk = () =>
	[process.stdin, process.stdout, process.stderr].every(({ isTTY }) => isTTY === true);

function fail(opts: CopyOptions, code: string, message: string, exitCode = 1): void {
	if (opts.json) {
		emitJsonError(code, message, exitCode);
		return;
	}
	p.log.error(message);
	process.exitCode = exitCode;
}

/** Runs a command on one copy. `failed` is the JSON error code for anything that goes wrong. */
async function withCopy(
	opts: CopyOptions,
	idText: string,
	{
		failed,
		run,
	}: { failed: string; run: (store: MemoryStore, id: number) => Promise<void> | void },
): Promise<void> {
	const id = parseId(idText);
	if (id === null) {
		fail(opts, "invalid_id", "The ID has to be a number, as `codemem sync duplicates` shows it.");
		return;
	}
	let store: MemoryStore | null = null;
	try {
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		await run(store, id);
	} catch (error) {
		fail(opts, failed, error instanceof Error ? error.message : "The command failed.");
	} finally {
		store?.close();
	}
}

const describe = (copies: readonly ChoosableCopy[]): string =>
	copies.map((copy) => copyLine(copy, copy.updated_at)).join("\n");

function printCopies({ keep, others, better_for_sync }: CopyChoice): void {
	p.log.message(`This device would use:\n${describe([keep])}`);
	p.log.message(`It would no longer show:\n${describe(others)}`);
	p.log.message(
		"The next sync then tries again to apply the author's changes that didn't go through because of these copies. If one of them is a deletion, it can remove the memory from this device.",
	);
	if (better_for_sync !== null)
		p.log.warn(
			`The device that wrote this memory sends its changes for #${better_for_sync}. If you stop using that copy, this device may not apply them.`,
		);
}

function fullText({ id, text }: ChoosableCopy): string {
	if (!text) return "";
	const fields = Object.entries(TEXT_LABELS).flatMap(([field, label]) => {
		const value = text[field as keyof CopyText];
		const lines = value.split("\n").map((line) => `    ${printable(line)}`);
		return value ? [`  ${label}:`, ...lines] : [];
	});
	return [`#${id}`, ...fields].join("\n");
}

async function confirm(message: string): Promise<boolean> {
	return (await p.confirm({ message, initialValue: false })) === true;
}

/** Shows the copies, and their full texts when these differ. Whether the person agreed to both. */
async function personChose(choice: CopyChoice): Promise<boolean> {
	const { keep, others, texts_differ } = choice;
	printCopies(choice);
	if (!(await confirm(`Use only #${keep.id} on this device?`))) return false;
	if (!texts_differ) return true;
	for (const copy of [keep, ...others]) if (copy.text) p.log.message(fullText(copy));
	return confirm(`The copies above differ. Still use only #${keep.id} on this device?`);
}

async function runUse(store: MemoryStore, id: number, opts: CopyOptions): Promise<void> {
	const preview = previewCopyChoice(store, id);
	if (preview.status !== "choice") {
		refuse(opts, preview);
		return;
	}
	if (opts.json || !canAsk()) {
		const message = "Run this command in a terminal without --json to choose. Nothing changed.";
		if (!opts.json) printCopies(preview.choice);
		fail(opts, "confirmation_required", message, 2);
		return;
	}
	if (!(await personChose(preview.choice))) {
		p.log.info(NOTHING_CHANGED);
		return;
	}
	const now = new Date().toISOString();
	const result = chooseCopy(store, { keepId: id, shown: preview.choice.shown, now });
	if (result.status === "changed") fail(opts, "copies_changed", CHANGED);
	else if (result.status !== "chosen") refuse(opts, result);
	else printChosen(id, result);
}

function refuse(opts: CopyOptions, refused: RefusedCopyChoice): void {
	const { status } = refused;
	if (status !== "already_chosen") {
		fail(opts, status, refusal(refused));
		return;
	}
	if (opts.json) console.log(JSON.stringify({ status }));
	else p.log.info(refusal(refused));
}

function printChosen(
	id: number,
	{ set_aside, reads_again }: { set_aside: readonly number[]; reads_again: boolean },
): void {
	p.log.success(`This device now uses only #${id}.`);
	const one = set_aside.length === 1;
	const kept = one
		? "The other copy is kept and still syncs"
		: "The others are kept and still sync";
	const undo = set_aside.map((other) => `\`codemem sync duplicates show ${other}\``).join(" or ");
	p.log.message(`${kept}. To show ${one ? "it" : "one"} here again, run ${undo}.`);
	if (reads_again)
		p.log.message(
			"The next sync tries again to apply the changes that are listed because of these copies. Some can stay listed. To see them, run `codemem sync unapplied`.",
		);
}

function runShow(store: MemoryStore, id: number, opts: CopyOptions): void {
	const result = showCopyAgain(store, id);
	if (result.status === "not_found") {
		fail(opts, "not_found", NOT_FOUND);
		return;
	}
	if (result.status === "not_set_aside") {
		fail(opts, "not_set_aside", "This copy is already shown on this device.");
		return;
	}
	if (opts.json) {
		console.log(JSON.stringify(result));
		return;
	}
	p.log.success(`#${id} is shown on this device again.`);
	if (result.newer_copy !== null) p.log.message(`#${result.newer_copy} has a newer text.`);
}

/** Prints the copies that this device doesn't show because the person uses another one. */
export function printSetAsideCopies(store: MemoryStore, json: boolean | undefined): void {
	const copies = listSetAsideCopies(store);
	if (json) {
		console.log(JSON.stringify({ copies, count: copies.length }));
		return;
	}
	if (copies.length === 0) {
		p.log.success("This device shows every copy you can read.");
		return;
	}
	const lines = copies.map((copy) => {
		const only = copy.only_one_left ? "\n      The memory isn't shown on this device at all." : "";
		const newer = copy.newer_than_used ? "\n      It has a newer text than the copy in use." : "";
		return `${copyLine(copy)}; since ${printable(copy.set_aside_at)}${only}${newer}`;
	});
	p.log.info(
		`Copies you don't use on this device:\n${lines.join("\n")}\nTo show one again, run \`codemem sync duplicates show <id>\`.`,
	);
}

function copyCommand(name: string, description: string): Command {
	const cmd = new Command(name)
		.configureHelp(helpStyle)
		.description(description)
		.argument("<id>", "ID of the copy, as `codemem sync duplicates --all-spaces` shows it");
	addDbOption(cmd);
	addJsonOption(cmd);
	return cmd;
}

export const buildUseCopyCommand = (): Command =>
	copyCommand("use", "Use one copy of a memory on this device and stop showing the others").action(
		(id: string, opts: CopyOptions) =>
			withCopy(opts, id, {
				failed: "use_copy_failed",
				run: (store, copyId) => runUse(store, copyId, opts),
			}),
	);

export const buildShowCopyCommand = (): Command =>
	copyCommand("show", "Show a copy again that you stopped using on this device").action(
		(id: string, opts: CopyOptions) =>
			withCopy(opts, id, {
				failed: "show_copy_failed",
				run: (store, copyId) => runShow(store, copyId, opts),
			}),
	);
