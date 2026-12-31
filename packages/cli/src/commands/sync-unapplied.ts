/* `codemem sync unapplied`: the changes from paired devices that this device did not apply. */

import {
	dismissUnappliedChange,
	dismissUnlistedChanges,
	isWaiting,
	MemoryStore,
	readUnappliedChanges,
	readWaitingChanges,
	resolveDbPath,
	type UnappliedEntry,
	type UnappliedReport,
	unappliedLines,
	type WaitingReport,
	waitingLines,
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

interface SyncUnappliedOptions extends DbOpts, JsonOpts {
	dismiss?: string;
	/** A device ID, or true for the warning that belongs to no device. */
	dismissUnlisted?: string | true;
}

const KIND_TEXT: Record<string, string> = {
	content: "A change",
	deletion: "A deletion",
	move_old: "A move to another Space",
	move_new: "A move to another Space",
	batch: "A group of changes",
	snapshot: "A full copy of a Space",
};

/** Entries of other kinds stay listed, whichever copy a person uses. */
const CHOICE_CAN_SETTLE: ReadonlyArray<UnappliedEntry["reason"]> = ["two_copies", "several_copies"];

const readOptions = (store: MemoryStore) => ({
	visibleScopeIds: () => store.visibleScopeIds(),
	titleOf: (memoryId: number) => store.get(memoryId)?.title ?? null,
});

function entryLines(entry: UnappliedEntry): string[] {
	const place = entry.space_label ?? "more than one Space";
	const earlier = entry.earlier_pairing ? ", earlier pairing" : "";
	const seen = entry.dismissed_at ? " (marked as seen)" : "";
	const what = KIND_TEXT[entry.kind] ?? "A change";
	const title = entry.title === null ? "" : `: ${entry.title}`;
	return [
		`${entry.id}  ${entry.name}, ${place}${earlier}${seen}`,
		`  ${what}, first seen ${entry.first_seen_at}${title}`,
	];
}

function printReport(report: UnappliedReport, waiting: WaitingReport): void {
	for (const line of waitingLines(waiting)) console.log(line);
	const lines = unappliedLines(report);
	if (lines.length === 0) {
		if (isWaiting(waiting)) return;
		console.log("No unapplied changes from paired devices are recorded.");
		return;
	}
	if (isWaiting(waiting)) console.log("");
	for (const line of lines) console.log(line);
	if (report.entries.length > 0) console.log("");
	for (const entry of report.entries) for (const line of entryLines(entry)) console.log(line);
	console.log("");
	console.log("To see the copies on this device, run `codemem sync duplicates --all-spaces`.");
	if (report.entries.some(({ reason }) => CHOICE_CAN_SETTLE.includes(reason)))
		console.log("To use only one of them here, run `codemem sync duplicates use <id>`.");
	if (report.entries.length > 0)
		console.log("To mark a change as seen, run `codemem sync unapplied --dismiss <id>`.");
	for (const hint of unlistedHints(report)) console.log(hint);
}

/** How to end each warning about changes that are not listed. */
function unlistedHints({ devices, earlier, more }: UnappliedReport): string[] {
	const ids = [...devices, ...earlier].flatMap((device) =>
		device.more ? [device.peer_device_id] : [],
	);
	const command = "To mark changes that are not listed as seen, run `codemem sync unapplied";
	// A peer chose its ID, so one that a shell could read as more than a word isn't printed.
	const word = (id: string) => (/^[\w.:-]+$/.test(id) ? id : "<device-id>");
	return [...new Set(more ? [...ids, ""] : ids)].map(
		(id) => `${command} --dismiss-unlisted${id ? ` ${word(id)}` : ""}\`.`,
	);
}

/** Marks what the options name as seen. Returns what was done, or null when there is none. */
function dismiss(store: MemoryStore, { dismiss, dismissUnlisted }: SyncUnappliedOptions) {
	if (dismissUnlisted !== undefined) {
		const device = dismissUnlisted === true ? "" : dismissUnlisted.trim();
		if (!dismissUnlistedChanges(store.db, device, readOptions(store))) return null;
		return { dismissed_unlisted: device, text: "Marked the changes that are not listed as seen." };
	}
	const id = dismiss?.trim() ?? "";
	if (!dismissUnappliedChange(store.db, id, readOptions(store))) return null;
	return { dismissed: id, text: `Marked ${id} as seen. The change was not applied.` };
}

function fail(opts: SyncUnappliedOptions, code: string, message: string): void {
	if (opts.json) {
		emitJsonError(code, message);
		return;
	}
	console.error(message);
	process.exitCode = 1;
}

function runSyncUnapplied(opts: SyncUnappliedOptions): void {
	let store: MemoryStore | null = null;
	try {
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		if (opts.dismiss === undefined && opts.dismissUnlisted === undefined) {
			const report = readUnappliedChanges(store.db, readOptions(store));
			const waiting = readWaitingChanges(store.db, {
				...readOptions(store),
				maxTitles: Number.POSITIVE_INFINITY,
			});
			const json = isWaiting(waiting) ? { ...report, waiting } : report;
			if (opts.json) console.log(JSON.stringify(json, null, 2));
			else printReport(report, waiting);
			return;
		}
		const done = dismiss(store, opts);
		if (!done) {
			fail(opts, "not_listed", "Nothing listed matches. Run `codemem sync unapplied` to see it.");
			return;
		}
		const { text, ...result } = done;
		console.log(opts.json ? JSON.stringify(result) : text);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Reading unapplied changes failed";
		fail(opts, "unapplied_failed", message);
	} finally {
		store?.close();
	}
}

export function buildSyncUnappliedCommand(): Command {
	const cmd = new Command("unapplied")
		.configureHelp(helpStyle)
		.description("List changes from paired devices that this device did not apply")
		.option("--dismiss <id>", "mark one listed change as seen")
		.option("--dismiss-unlisted [device]", "mark a device's changes that are not listed as seen");
	addDbOption(cmd);
	addJsonOption(cmd);
	cmd.action((opts: SyncUnappliedOptions) => runSyncUnapplied(opts));
	return cmd;
}
