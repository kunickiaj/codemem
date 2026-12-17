import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { expect } from "vitest";
import { learningExtraction } from "./learning-extraction.js";

const passage = gen
	.array(gen.constantFrom("a", " ", "\r\n", "\n", "é", "e\u0301", "🔧", '"', "\\"), {
		minLength: 1,
		maxLength: 16,
	})
	.map((parts) => parts.join(""));

propTest(
	"extraction records an exact excerpt and rejects a single inserted space",
	{ maxRuns: 100, failureDir: ".tmp/tear-failures" },
	property(passage, async (text) => {
		const signal = new AbortController().signal;
		const decide = (excerpt: string) =>
			learningExtraction(
				() => [],
				async ({ observation }) => {
					expect(JSON.parse(observation), "preserve-source").toEqual({ text });
					return JSON.stringify({ lesson: { excerpt } });
				},
			).provider(text, signal);
		expect(await decide(text), "accept-exact").toBe("record");
		expect(await decide(`${text} `), "reject-added-space").toBe("skip");
	}),
);
