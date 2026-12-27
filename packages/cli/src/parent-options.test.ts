import { Command, type Option } from "commander";
import { describe, expect, it } from "vitest";
import { registerRootCommands } from "./command-tree.js";

const root = registerRootCommands(new Command("codemem").enablePositionalOptions());

interface Shared {
	path: Command[];
	parentAt: number;
	option: Option;
}

/** Every option that a subcommand has in common with a command above it. */
function sharedOptions(command: Command, path: Command[] = []): Shared[] {
	const own = path
		.slice(0, -1)
		.flatMap((parent, parentAt) =>
			command.options
				.filter((option) => parent.options.some(({ long }) => long === option.long))
				.map((option) => ({ path, parentAt, option })),
		);
	return [...own, ...command.commands.flatMap((child) => sharedOptions(child, [...path, child]))];
}

/** Whether the subcommand's action gets the option, written after its name or right after its parent's. */
async function reaches(
	{ path, parentAt, option }: Shared,
	position: "after" | "before",
): Promise<boolean> {
	const command = path.at(-1) as Command;
	let received: unknown;
	command.action(() => {
		received = command.getOptionValueSource(option.attributeName());
	});
	const flag = [String(option.long), ...(option.required ? ["7"] : [])];
	const names = path.map((part) => part.name());
	const words = command.registeredArguments.map(() => "word");
	const argv =
		position === "after"
			? [...names, ...words, ...flag]
			: [...names.slice(0, parentAt + 1), ...flag, ...names.slice(parentAt + 1), ...words];
	await root.parseAsync(argv, { from: "user" });
	return received === "cli";
}

async function ignored(shared: Shared[], position: "after" | "before"): Promise<string[]> {
	const lost: string[] = [];
	for (const one of shared) {
		if (await reaches(one, position)) continue;
		lost.push(`${one.path.map((part) => part.name()).join(" ")} ${one.option.long}`);
	}
	return lost;
}

describe("options that a subcommand shares with its parent", () => {
	const all = sharedOptions(root);
	const sync = all.filter(({ path }) => path[0]?.name() === "sync");

	it("finds them under sync", () => {
		const found = new Set(sync.map(({ path }) => path.map((part) => part.name()).join(" ")));
		expect([...found]).toEqual(
			expect.arrayContaining(["sync peers remove", "sync peers confirm", "sync peers approve-key"]),
		);
	});

	it.each(["after", "before"] as const)(
		"reach every sync subcommand when written %s its name",
		async (position) => {
			expect(await ignored(sync, position)).toEqual([]);
		},
	);

	it("reach every other subcommand when written after its name", async () => {
		// `mcp http` reads the database option from `mcp` itself.
		expect(await ignored(all, "after")).toEqual(["mcp http --db-path", "mcp http --db"]);
	});
});
