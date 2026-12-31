import * as p from "@clack/prompts";
import {
	listDuplicatedMemoryCopies,
	listMemoryCopies,
	type MemoryCopyState,
	MemoryStore,
	type MemoryWithCopies,
	resolveDbPath,
	type StoredMemoryCopy,
} from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addDbOption, addJsonOption, emitJsonError, resolveDbOpt } from "../shared-options.js";

interface SyncDuplicatesOptions {
	allSpaces?: boolean;
	db?: string;
	dbPath?: string;
	json?: boolean;
}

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

function copyLine({ id, title, state, written_here, space }: StoredMemoryCopy): string {
	const place = space ? printable(space.label || space.id) : "Space not available on this device";
	const author = written_here ? "written on this device" : "not written on this device";
	return `  #${id} ${printable(title)}\n      ${place}: ${STATE_TEXT[state]}; ${author}`;
}

function memoryLines({ copies, withheld_from_sending }: MemoryWithCopies): string {
	const lines = copies.map(copyLine);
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
		if (opts.allSpaces) printAllSpaces(store, opts.json);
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
		.option("--all-spaces", "list every readable copy of a memory, across Spaces");
	addDbOption(cmd);
	addJsonOption(cmd);
	cmd.action((opts: SyncDuplicatesOptions) => runSyncDuplicates(opts));
	return cmd;
}
