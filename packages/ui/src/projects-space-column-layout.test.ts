/// <reference types="vite/client" />
/* ADR 0009: the Projects table's Space column grid must not override the narrow layouts. */
import { describe, expect, it } from "vitest";
import html from "../static/index.html?raw";

/** The media query around each rule that sets the Space column's grid, or "" at the top level. */
function spaceGridMedia(): string[] {
	const style = document.createElement("style");
	style.textContent = [...html.matchAll(/<style>([\s\S]*?)<\/style>/gu)]
		.map((match) => match[1])
		.join("\n");
	document.head.append(style);
	const found: string[] = [];
	const visit = (rules: CSSRuleList, media: string) => {
		for (const rule of [...rules]) {
			if (rule instanceof CSSMediaRule) visit(rule.cssRules, rule.media.mediaText);
			else if (
				rule instanceof CSSStyleRule &&
				rule.selectorText === ".project-inventory-table-with-space .project-inventory-table-row" &&
				rule.style.getPropertyValue("grid-template-columns")
			)
				found.push(media);
		}
	};
	if (style.sheet) visit(style.sheet.cssRules, "");
	style.remove();
	return found;
}

describe("Projects Space column layout", () => {
	it("sets the eight-column grid only above the narrow breakpoints", () => {
		const media = spaceGridMedia();

		expect(media.length).toBeGreaterThan(0);
		for (const query of media) expect(query).toContain("min-width: 901px");
	});
});
