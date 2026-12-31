import * as p from "@clack/prompts";
import {
	listDuplicatedMemoryCopies,
	listMemoryCopies,
	MemoryStore,
	type MemoryWithCopies,
	resolveDbPath,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import {
	addDbOption,
	addJsonOption,
	emitJsonError,
	passOptionsToSubcommands,
	resolveDbOpt,
} from "../shared-options.js";
import { copyLine } from "./sync-duplicates-text.js";
import {
	buildShowCopyCommand,
	buildUseCopyCommand,
	printSetAsideCopies,
} from "./sync-duplicates-use.js";

export { printable } from "./sync-duplicates-text.js";

interface SyncDuplicatesOptions {
	allSpaces?: boolean;
	setAside?: boolean;
	db?: string;
	dbPath?: string;
	json?: boolean;
}

function memoryLines({ copies, withheld_from_sending }: MemoryWithCopies): string {
	const lines = copies.map((copy) => copyLine(copy));
	if (withheld_from_sending)
		lines.push("  Two or more of these copies are in one Space, so sync doesn't send those.");
	return lines.join("\n");
}

/** Prints the memories stored more than once in any Spaces, from the copies readable here. */
function printAllSpaces(store: MemoryStore, json: boolean | undefined): void {
	const memories = listMemoryCopies(store);
	if (json) {
		console.log(JSON.stringify({ memories, count: memories.length }));
		return;
	}
	if (memories.length === 0) {
		p.log.success("No memory you can read on this device has more than one copy.");
		return;
	}
	const count = memories.length === 1 ? "1 memory has" : `${memories.length} memories have`;
	p.log.info(`${count} more than one copy:\n${memories.map(memoryLines).join("\n\n")}`);
	p.log.message("To use only one of them on this device, run `codemem sync duplicates use <id>`.");
}

/** Prints the memories this device stores more than one copy of in one scope now. */
function printSameScope(store: MemoryStore, json: boolean | undefined): void {
	const duplicates = listDuplicatedMemoryCopies(store.db);
	if (json) {
		console.log(JSON.stringify({ duplicates, count: duplicates.length }));
		return;
	}
	if (duplicates.length === 0) {
		p.log.success("No memory has more than one copy in a scope.");
		return;
	}
	const lines = duplicates.map(
		(group) =>
			`  ${group.scope_id ?? "(no scope)"}: memories ${group.memory_ids.map((id) => `#${id}`).join(", ")}`,
	);
	p.log.warn(
		`${duplicates.length} memories are stored more than once in a scope. Sync sends none of their copies until only one is left. A newer version from another device can replace them:\n${lines.join("\n")}`,
	);
}

function runSyncDuplicates(opts: SyncDuplicatesOptions): void {
	let store: MemoryStore | null = null;
	try {
		store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
		if (opts.setAside) printSetAsideCopies(store, opts.json);
		else if (opts.allSpaces) printAllSpaces(store, opts.json);
		else printSameScope(store, opts.json);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Listing duplicate copies failed";
		if (opts.json) {
			emitJsonError("duplicates_failed", message);
			return;
		}
		p.log.error(message);
		process.exitCode = 1;
	} finally {
		store?.close();
	}
}

export function buildSyncDuplicatesCommand(): Command {
	const cmd = new Command("duplicates")
		.configureHelp(helpStyle)
		.description("List memories stored more than once in a scope, which sync withholds")
		.option("--all-spaces", "list every readable copy of a memory, across Spaces")
		.option("--set-aside", "list the copies you don't use on this device");
	addDbOption(cmd);
	addJsonOption(cmd);
	cmd.action((opts: SyncDuplicatesOptions) => runSyncDuplicates(opts));
	cmd.addCommand(buildUseCopyCommand());
	cmd.addCommand(buildShowCopyCommand());
	return passOptionsToSubcommands(cmd);
}
