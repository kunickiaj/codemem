import { describe, expect, it } from "vitest";
import { manifestForFrozenInstall } from "./locked-packed-cli.mjs";

const source = {
	name: "codemem",
	version: "1.2.3",
	dependencies: { "@codemem/core": "workspace:^", hono: "catalog:", commander: "^15.0.0" },
	optionalDependencies: { "@codemem/embeddings": "workspace:*" },
	devDependencies: { vitest: "catalog:" },
};
const packed = {
	name: "codemem",
	version: "1.2.3",
	dependencies: { "@codemem/core": "^1.2.3", hono: "^4.0.0", commander: "^15.0.0" },
	optionalDependencies: { "@codemem/embeddings": "1.2.3" },
	devDependencies: { vitest: "^4.0.0" },
};
const context = {
	catalog: { hono: "^4.0.0" },
	versions: { "@codemem/core": "1.2.3", "@codemem/embeddings": "1.2.3" },
};

describe("packed CLI workspace importer", () => {
	it("restores validated workspace and catalog references for frozen installation", () => {
		expect(manifestForFrozenInstall(packed, source, context)).toEqual(source);
		expect(packed.dependencies["@codemem/core"]).toBe("^1.2.3");
	});

	it.each([
		["dependencies", "@codemem/core"],
		["dependencies", "hono"],
		["optionalDependencies", "@codemem/embeddings"],
	])("rejects drift in packed %s entry %s", (field, name) => {
		const drift = { ...packed, [field]: { ...packed[field], [name]: "9.9.9" } };
		expect(() => manifestForFrozenInstall(drift, source, context)).toThrow(
			`packed ${field} entry ${name} differs`,
		);
	});

	it("passes ordinary packed dependency drift through for pnpm to reject", () => {
		const drift = { ...packed, dependencies: { ...packed.dependencies, commander: "^14.0.0" } };
		expect(manifestForFrozenInstall(drift, source, context).dependencies.commander).toBe("^14.0.0");
	});
});
