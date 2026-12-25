/**
 * The message channel between the harness driver and one of its processes: a JSON request per line
 * on stdin and a JSON reply per line on stdout. It carries the test's commands. Sync traffic never
 * passes through it.
 */
import { createInterface } from "node:readline";
import { setProcessClock } from "./process-clock.js";

export interface ChannelRequest<Command> {
	/** What every process's clock reads when the command starts. */
	at: number;
	command: Command;
}
export type ChannelReply = { ok: true; value: unknown } | { ok: false; error: string };

/** Answers one command at a time, in order, until the driver closes stdin. */
export async function serveChannel<Command>(
	handle: (command: Command) => Promise<unknown> | unknown,
): Promise<void> {
	const reply = process.stdout.write.bind(process.stdout);
	// Stdout belongs to the channel, so anything the product logs goes to stderr.
	console.log = console.error;
	console.info = console.error;
	for await (const line of createInterface({ input: process.stdin })) {
		const { at, command } = JSON.parse(line) as ChannelRequest<Command>;
		setProcessClock(at);
		let answer: ChannelReply;
		try {
			answer = { ok: true, value: (await handle(command)) ?? null };
		} catch (error) {
			answer = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		reply(`${JSON.stringify(answer)}\n`);
	}
}
