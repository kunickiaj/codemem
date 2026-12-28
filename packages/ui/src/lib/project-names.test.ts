import { describe, expect, it } from "vitest";
import { quotedProject } from "./project-names";

describe("quotedProject", () => {
	it("tells a composed name from a decomposed one", () => {
		expect(quotedProject("caf\u00e9")).toBe('"caf\u00e9"');
		expect(quotedProject("cafe\u0301")).toBe('"cafe\\u{301}"');
	});
});
