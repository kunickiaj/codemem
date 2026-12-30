import { describe, expect, it } from "vitest";
import { quotedProject, shownName } from "./project-names";

describe("quotedProject", () => {
	it("tells a composed name from a decomposed one", () => {
		expect(quotedProject("caf\u00e9")).toBe('"caf\u00e9"');
		expect(quotedProject("cafe\u0301")).toBe('"cafe\\u{301}"');
	});
});

it("tells a hidden character in a name from the text that stands for it", () => {
	expect(shownName("Lap\u200btop")).toBe("Lap\\u{200b}top");
	expect(shownName("Lap\\u{200b}top")).toBe("Lap\\\\u{200b}top");
});
