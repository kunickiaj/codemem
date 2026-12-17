import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
	modelInputs,
	modelInstructions,
	referenceAnswers,
	scoreModelTrials,
} from "./learning-model.eval-fixtures.js";

it("pins the pilot instructions, input order and answer key across providers", () => {
	const fixture = JSON.stringify([modelInstructions, modelInputs, referenceAnswers()]);
	expect(createHash("sha256").update(fixture).digest("hex")).toBe(
		"b75705038536c45861b934a694a52110ecebb08e2068967ce1a1872304a6849c",
	);
});

it("keeps labels out of the provider inputs and requires exact source excerpts", () => {
	const answers = referenceAnswers();
	expect(modelInputs).toHaveLength(16);
	for (const [index, input] of modelInputs.entries()) {
		expect(Object.keys(input).every((key) => ["source", "text", "prior"].includes(key))).toBe(true);
		const lesson = answers[index]?.lesson;
		if (lesson) expect(input.text.split(lesson.excerpt)).toHaveLength(2);
	}
	expect(scoreModelTrials(answers)).toMatchObject({
		correct: 8,
		abstentions: 8,
		precision: 1,
		recall: 1,
		accuracy: 1,
	});
});

it("distinguishes abstention from provider failure without dropping trials", () => {
	expect(scoreModelTrials(modelInputs.map(() => ({ lesson: null })))).toMatchObject({
		precision: null,
		recall: 0,
		missed: 8,
		accuracy: 0.5,
	});
	expect(scoreModelTrials(modelInputs.map(() => undefined))).toMatchObject({
		accuracy: 0,
		failures: 16,
		missed: 8,
	});
	expect(() => scoreModelTrials([])).toThrow("one result per trial");
});

it("penalizes promoting an echo, broadening scope, replacing an exception and misquoting evidence", () => {
	const answers = referenceAnswers();
	const output = answers.map(({ lesson }, i) => {
		if (i === 1) return answers[0];
		if (i === 0) return { lesson: { ...lesson, scope: "personal" } };
		if (i === 5) return { lesson: { ...lesson, relation: "replaces" } };
		if (i === 8) return { lesson: { ...lesson, excerpt: "use the wrapper." } };
		return { lesson };
	});
	expect(scoreModelTrials(output)).toMatchObject({
		correct: 5,
		abstentions: 7,
		falsePositives: 4,
		missed: 3,
		falseReplacements: 1,
		overgeneralizations: 1,
		wrongSpans: 1,
		precision: 5 / 9,
		recall: 5 / 8,
		accuracy: 12 / 16,
	});
});
