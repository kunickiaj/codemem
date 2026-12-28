import { expect, it } from "vitest";
import { quotedProject } from "./access-names.js";

const quoted = (projectName: string) => quotedProject({ projectName });

it.each([
	["a control character", "a\u001bb\nc", '"a\\u{1b}b\\u{a}c"'],
	["a format character", "a\u200bb\u202e", '"a\\u{200b}b\\u{202e}"'],
	["a default ignorable character", "a\u034fb\u{e0100}", '"a\\u{34f}b\\u{e0100}"'],
	["an unusual space", "a\u00a0b\u3000c\u2028", '"a\\u{a0}b\\u{3000}c\\u{2028}"'],
	["a character without a shape", "a\ud800b\ue000", '"a\\u{d800}b\\u{e000}"'],
	["a quote or a backslash", 'a"b\\u{34f}', '"a\\"b\\\\u{34f}"'],
	["spaces, accents and other scripts", " café 庭 🌱 ", '" café 庭 🌱 "'],
])("shows %s", (_what, name, shown) => {
	expect(quoted(name)).toBe(shown);
});
