import { expect, test, vi } from "vitest";
import {
	proposeChoices,
	type SemanticProvider,
	semanticInstructions,
} from "./learning-semantic-provider.js";

const first = { index: 0, excerpt: "  Use “blue”\non draft. ", choice: 0 };
const second = { index: 1, excerpt: "Use green.", choice: 15 };
const pair = [first.excerpt, second.excerpt];
const valid = JSON.stringify({ choices: [first, second] });

function propose(raw: string, excerpts = pair) {
	return proposeChoices(excerpts, () => Promise.resolve(raw), new AbortController().signal);
}

test("numbers exact excerpts as data and returns only choices in order", async () => {
	const provider = vi.fn<SemanticProvider>().mockResolvedValue(valid);
	const { signal } = new AbortController();
	expect(await proposeChoices(pair, provider, signal)).toEqual([0, 15]);
	expect(provider.mock.calls).toEqual([
		[
			{
				instructions: semanticInstructions,
				observation: JSON.stringify([
					{ index: 0, excerpt: first.excerpt },
					{ index: 1, excerpt: second.excerpt },
				]),
				reasoningEffort: "high",
				signal,
			},
		],
	]);
});

test("checks replies against the exact excerpts sent before the caller changed its array", async () => {
	const changed = { ...first, excerpt: "Changed." };
	const run = (reply: string) => {
		const input = [...pair];
		return proposeChoices(
			input,
			async () => {
				input[0] = changed.excerpt;
				return reply;
			},
			new AbortController().signal,
		);
	};
	expect(await run(valid)).toEqual([0, 15]);
	expect(await run(JSON.stringify({ choices: [changed, second] }))).toBeNull();
});

test("skips the provider when any excerpt is empty", async () => {
	const provider = vi.fn<SemanticProvider>();
	expect(
		await proposeChoices(["", second.excerpt], provider, new AbortController().signal),
	).toBeNull();
	expect(provider).not.toHaveBeenCalled();
});

test("requires one consistent choice for nonadjacent duplicate excerpts, including choice zero", async () => {
	const excerpts = [...pair, first.excerpt];
	const reply = (choice: number) =>
		JSON.stringify({ choices: [first, second, { ...first, index: 2, choice }] });
	expect(await propose(reply(0), excerpts)).toEqual([0, 15, 0]);
	expect(await propose(reply(1), excerpts)).toBeNull();
});

test.each([
	["abstention", '{"choices":null}'],
	["missing choices", "{}"],
	["invalid JSON", "{"],
	["empty response", ""],
	["commentary", `${valid}\nExplanation`],
	["extra field", JSON.stringify({ choices: [first, second], winner: 1 })],
	["reordered entries", JSON.stringify({ choices: [second, first] })],
	["extra entry", JSON.stringify({ choices: [first, second, { ...first, index: 2 }] })],
])("returns null for %s", async (_, raw) => {
	expect(await propose(raw)).toBeNull();
});

test.each([
	{ index: 1 },
	{ index: "0" },
	{ excerpt: first.excerpt.trim() },
	{ excerpt: second.excerpt },
	{ choice: -1 },
	{ choice: 16 },
	{ choice: 0.5 },
	{ choice: "0" },
	{ choice: undefined },
	{ explanation: "extra" },
])("rejects a changed entry: %j", async (change) => {
	expect(await propose(JSON.stringify({ choices: [{ ...first, ...change }, second] }))).toBeNull();
});

test("rejects partial answers and empty excerpts even when copied exactly", async () => {
	expect(await propose(valid, [...pair, "Third."])).toBeNull();
	const empty = JSON.stringify({ choices: [{ ...first, excerpt: "" }, second] });
	expect(await propose(empty, ["", second.excerpt])).toBeNull();
});

test("accepts sixteen excerpts and skips the provider outside the count limits or after abort", async () => {
	const choices = Array.from({ length: 16 }, (_, index) => ({
		index,
		excerpt: `Item ${index}`,
		choice: index,
	}));
	const excerpts = choices.map((item) => item.excerpt);
	expect(await propose(JSON.stringify({ choices }), excerpts)).toEqual(
		choices.map((item) => item.choice),
	);
	const provider = vi.fn<SemanticProvider>();
	for (const input of [[], ["One"], [...excerpts, "More"]]) {
		expect(await proposeChoices(input, provider, new AbortController().signal)).toBeNull();
	}
	expect(await proposeChoices(pair, provider, AbortSignal.abort())).toBeNull();
	expect(provider).not.toHaveBeenCalled();
});

test("limits serialized observations to 65536 UTF-8 bytes including JSON escaping", async () => {
	const prefix = 'é"\n';
	const base = JSON.stringify([
		{ index: 0, excerpt: prefix },
		{ index: 1, excerpt: second.excerpt },
	]);
	const excerpt = prefix + "a".repeat(65536 - Buffer.byteLength(base));
	const raw = JSON.stringify({ choices: [{ ...first, excerpt }, second] });
	expect(await propose(raw, [excerpt, second.excerpt])).toEqual([0, 15]);
	const provider = vi.fn<SemanticProvider>();
	expect(
		await proposeChoices([`${excerpt}a`, second.excerpt], provider, new AbortController().signal),
	).toBeNull();
	expect(provider).not.toHaveBeenCalled();
});

test("limits raw replies to 131072 UTF-8 bytes before parsing", async () => {
	const exact = valid + " ".repeat(131072 - Buffer.byteLength(valid));
	expect(await propose(exact)).toEqual([0, 15]);
	expect(await propose(`${exact} `)).toBeNull();
});

test("returns null without retrying or exposing provider errors", async () => {
	const provider = vi.fn<SemanticProvider>().mockRejectedValue(new Error("synthetic failure"));
	expect(await proposeChoices(pair, provider, new AbortController().signal)).toBeNull();
	expect(provider).toHaveBeenCalledTimes(1);
});

test("cancellation settles even when the provider ignores the signal", async () => {
	const controller = new AbortController();
	const pending = Promise.withResolvers<string>();
	const result = proposeChoices(pair, () => pending.promise, controller.signal);
	controller.abort();
	expect(await result).toBeNull();
	pending.resolve(valid);
});

test("discards a ready response if cancelled before processing", async () => {
	const controller = new AbortController();
	const result = proposeChoices(pair, () => Promise.resolve(valid), controller.signal);
	controller.abort();
	expect(await result).toBeNull();
});
