import { MemoryStore, resolveDbPath } from "@codemem/core";
import { Command } from "commander";
import { helpStyle } from "../help-style.js";
import { addDbOption, type DbOpts, emitJsonError, resolveDbOpt } from "../shared-options.js";

/** As many tokens as the Viewer's route accepts. */
const MAX_TOKENS = 10_000;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;

async function readTokens(): Promise<string[]> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const bytes = Buffer.from(chunk);
		size += bytes.length;
		if (size > MAX_INPUT_BYTES) throw new Error("too many source tokens");
		chunks.push(bytes);
	}
	const input: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const tokens = (input as { source_tokens?: unknown } | null)?.source_tokens;
	if (!Array.isArray(tokens) || tokens.length > MAX_TOKENS)
		throw new Error("source tokens must be a list");
	if (!tokens.every((token) => typeof token === "string"))
		throw new Error("source tokens must be text");
	return tokens;
}

/**
 * Tells a plugin which memories it added to a conversation are still readable and unchanged, as
 * `POST /api/pack/check` does, for when no Viewer answers. The tokens come on standard input.
 */
export function createSourceCheckCommand(): Command {
	const command = new Command("check-sources")
		.configureHelp(helpStyle)
		.description("Check whether memories in a conversation are still readable and unchanged");
	addDbOption(command);
	return command.action(async (opts: DbOpts) => {
		let store: MemoryStore | null = null;
		try {
			const tokens = await readTokens();
			store = new MemoryStore(resolveDbPath(resolveDbOpt(opts)));
			console.log(JSON.stringify({ held: [...store.stillReadable(tokens)] }));
		} catch {
			// Parsing errors can repeat the input, and tokens belong in no output.
			emitJsonError("source_check_failed", "memories could not be checked");
		} finally {
			await store?.closeAsync();
		}
	});
}
