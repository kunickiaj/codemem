/* `codemem sync unapplied`: the changes from paired devices that this device did not apply. */

import {
	canChooseOneOf,
	dismissUnappliedChange,
	dismissUnlistedChanges,
	isWaiting,
	MemoryStore,
	readUnappliedChanges,
	readWaitingChanges,
	resolveDbPath,
	SETTLED_BY_COPY_CHOICE,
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

const SEE_COPIES = "To see the copies on this device, run `codemem sync duplicates --all-spaces`.";
const USE_ONE = "To use only one of them here, run `codemem sync duplicates use <id>`.";

function printReport(report: UnappliedReport, waiting: WaitingReport): void {
	const waits = waitingLines(waiting);
	const listed = unappliedLines(report);
	if (waits.length + listed.length === 0) {
		console.log("No unapplied changes from paired devices are recorded.");
		return;
	}
	const hints = [...copyHints(report, waiting), ...seenHints(report)];
	const blocks = [waits, listed, report.entries.flatMap(entryLines), hints];
	const shown = blocks.filter((lines) => lines.length > 0).map((lines) => lines.join("\n"));
	console.log(shown.join("\n\n"));
}

/** A change that only waits names the commands when one of the copies can be chosen. */
function copyHints(report: UnappliedReport, { devices }: WaitingReport): string[] {
	const settles =
		devices.some(({ needs_choice }) => needs_choice) ||
		report.entries.some(({ reason }) => SETTLED_BY_COPY_CHOICE.includes(reason));
	if (settles) return [SEE_COPIES, USE_ONE];
	return unappliedLines(report).length > 0 ? [SEE_COPIES] : [];
}

const seenHints = (report: UnappliedReport): string[] => [
	...(report.entries.length > 0
		? ["To mark a change as seen, run `codemem sync unapplied --dismiss <id>`."]
		: []),
	...unlistedHints(report),
];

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
		const opened = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		store = opened;
		if (opts.dismiss === undefined && opts.dismissUnlisted === undefined) {
			const report = readUnappliedChanges(store.db, readOptions(store));
			const waiting = readWaitingChanges(store.db, {
				...readOptions(store),
				deviceId: store.deviceId,
				maxTitles: Number.POSITIVE_INFINITY,
				canChoose: (copyIds) => canChooseOneOf(opened, copyIds),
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
