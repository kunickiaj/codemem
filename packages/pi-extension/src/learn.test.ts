import { describe, expect, it } from "vitest";
import { PiCodememClient } from "./client.js";
import { defaultPiExtensionConfig } from "./config.js";
import { MEMORY_LEARN_PAYLOAD } from "./learn.js";
import { registerMemoryTools } from "./tools.js";

interface RegisteredTool {
	name: string;
	parameters: { properties?: Record<string, unknown> };
}

const registered = new Map<string, string[]>();
registerMemoryTools(
	{
		registerTool: (tool: RegisteredTool) =>
			registered.set(tool.name, Object.keys(tool.parameters.properties ?? {})),
	} as never,
	new PiCodememClient(defaultPiExtensionConfig()),
);

const help = JSON.stringify(Object.values(MEMORY_LEARN_PAYLOAD), (_key, value) =>
	typeof value === "string" ? value.replaceAll('"', "'") : value,
);
/** Each `memory_x(...)` in the help, with its arguments split at top-level commas. */
const calls = [...help.matchAll(/\b(memory_[a-z_]+)\(([^)]*)\)/g)].map(([, name, list]) => ({
	name: name as string,
	args: (list ?? "").replace(/\[[^\]]*\]|'[^']*'/g, "value").split(/,\s*/),
}));

describe("memory_learn help", () => {
	it("names only tools that Pi registers", () => {
		const names = [...help.matchAll(/\bmemory[._-][a-z_]+/g)].map(([name]) => name);

		expect(names.length).toBeGreaterThan(0);
		expect(names.filter((name) => !registered.has(name) && name !== "memory_id")).toEqual([]);
	});

	it("passes each example call only arguments that the tool accepts, by name", () => {
		expect(calls.length).toBeGreaterThan(0);
		for (const { name, args } of calls) {
			for (const arg of args) {
				const [parameter, value] = arg.split("=");
				// The signature form `memory_forget(memory_id)` names a parameter without a value.
				expect(registered.get(name), `${name}(${arg})`).toContain(parameter);
				expect(value === undefined || value.length > 0, `${name}(${arg})`).toBe(true);
			}
		}
	});
});
