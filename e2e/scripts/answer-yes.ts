/**
 * Runs a codemem command in a terminal of its own and answers every question with yes, as an
 * admin would after reading the preview. Commands that ask such questions refuse to run without
 * a terminal. Exits like the command.
 */
import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

const command = process.argv.slice(2).map((part) => `'${part.replaceAll("'", "'\\''")}'`);
// A new terminal has no width, which would put each character on its own line.
const run = `stty cols 200 rows 50; ${command.join(" ")}`;
const child = spawn("script", ["-qec", run, "/dev/null"], { stdio: ["pipe", "pipe", "inherit"] });
/** A question that still waits shows both answers. Once answered, it shows only one. */
const WAITING = /Yes\s*\/.{0,4}No/u;
let unread = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (text: string) => {
	process.stdout.write(text);
	unread += text;
	if (!WAITING.test(stripVTControlCharacters(unread))) return;
	unread = "";
	child.stdin.write("y");
});
child.on("close", (code) => {
	process.exitCode = code ?? 1;
});
