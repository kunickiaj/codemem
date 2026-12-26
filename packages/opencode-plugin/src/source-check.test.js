import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({ appendFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal()),
	appendFile: io.appendFile,
	mkdir: vi.fn(async () => undefined),
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal()),
	spawn: io.spawn,
	execSync: () => {
		throw new Error("No real commands in this test");
	},
}));

import { createSourceCheck, sourcesWithout, takeSources } from "../.opencode/lib/source-check.js";
import { createFakeCodemem, DB_PATH, WAYS } from "./source-check.fixture.js";

let fake;
let notices;
let opened;

beforeEach(() => {
	fake = createFakeCodemem();
	notices = [];
	opened = [];
	for (const [key, value] of Object.entries({
		HOME: "/fixture",
		CODEMEM_DB: DB_PATH,
		CODEMEM_PLUGIN_IGNORE: "0",
		CODEMEM_PLUGIN_DEBUG: "1",
		CODEMEM_PLUGIN_LOG: "1",
		CODEMEM_VIEWER: "1",
		CODEMEM_VIEWER_AUTO: "0",
		CODEMEM_RAW_EVENTS: "0",
		CODEMEM_BACKEND_UPDATE_POLICY: "off",
		CODEMEM_INJECT_CONTEXT: "1",
		CODEMEM_INJECT_SURFACE: "message",
		CODEMEM_RUNNER: "node",
		CODEMEM_RUNNER_FROM: "/fixture/cli.js",
		// An inherited variable must not reach any other command.
		CODEMEM_PACK_SOURCES: "tokens",
	}))
		vi.stubEnv(key, value);
	io.appendFile.mockReset().mockResolvedValue();
	io.spawn.mockReset().mockImplementation(fake.spawn);
	vi.stubGlobal("fetch", fake.fetch);
	for (const id of [1, 2, 3]) fake.write(id);
});

afterEach(async () => {
	for (const way of opened) await way.close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function open(name, options = {}) {
	const way = await WAYS[name]({ fake, notify: (message) => notices.push(message), ...options });
	opened.push(way);
	return way;
}

const isSlowNotice = (message) => /slow|isn't answering/.test(message);

/** A conversation with memory 1 in its first prompt and memory 2 in its second. */
async function twoPrompts(way) {
	fake.next = [1];
	await way.ask(["one"]);
	fake.next = [2];
	return way.ask(["one", "second"]);
}

const names = Object.keys(WAYS);
const keepsEveryPrompt = names.filter((name) => !name.endsWith("system"));
const NOTHING = [""];

describe.each(keepsEveryPrompt)("older prompts: %s", (name) => {
	it.each([
		["access ends", () => fake.endAccess(1)],
		["it's deleted", () => fake.remove(1)],
		["it's edited", () => fake.write(1, "another text")],
	])("drops only the part whose memory changed after %s", async (_label, change) => {
		const way = await open(name);
		const before = await twoPrompts(way);
		expect(before[0]).toContain("memory 1");
		expect(before[1]).toContain("memory 2");
		expect(await way.ask(["one", "second"])).toEqual(before);
		change();
		expect(await way.ask(["one", "second"])).toEqual(["", before[1]]);
	});

	it("leaves a conversation alone that didn't use the memory", async () => {
		const way = await open(name);
		await twoPrompts(way);
		fake.next = [3];
		const other = await way.ask(["one"], { sessionID: "other" });
		fake.endAccess(1);
		await way.ask(["one", "second"]);
		expect(await way.ask(["one"], { sessionID: "other" })).toEqual(other);
	});
});

describe.each(keepsEveryPrompt)("older prompts, new pack: %s", (name) => {
	it("never brings a removed part back, but can pick its memory again", async () => {
		const way = await open(name);
		const [, second] = await twoPrompts(way);
		fake.endAccess(1);
		await way.ask(["one", "second"]);
		fake.restoreAccess(1);
		expect(await way.ask(["one", "second"])).toEqual(["", second]);
		fake.next = [1];
		const answers = await way.ask(["one", "second", "the third"]);
		expect(answers.slice(0, 2)).toEqual(["", second]);
		expect(answers[2]).toContain("memory 1");
	});

	it("counts a removed memory as not delivered, so the next pack can hold it", async () => {
		const way = await open(name);
		fake.next = [1];
		await way.ask(["one"]);
		fake.touch(1);
		const [first, second] = await way.ask(["one", "second"]);
		expect(first).toBe("");
		expect(second).toContain("memory 1");
	});

	it("sends neither the old nor the new part when access ends while a pack is built", async () => {
		const way = await open(name);
		await twoPrompts(way);
		fake.next = [3];
		fake.afterPack = () => {
			for (const id of [1, 3]) fake.endAccess(id);
		};
		const answers = await way.ask(["one", "second", "the third"]);
		expect(answers[0]).toBe("");
		expect(answers[1]).toContain("memory 2");
		expect(answers[2]).toBe("");
	});

	it("keeps the parts of an older codemem that proves its version", async () => {
		fake.knowsTokens = false;
		const way = await open(name);
		const before = await twoPrompts(way);
		expect(before[0]).toContain("memory 1");
		expect(await way.ask(["one", "second"])).toEqual(before);
	});
});

describe.each(keepsEveryPrompt)("a memory in two packs: %s", (name) => {
	/** The second pack has memory 1 again, and memory 2. */
	async function repeatMemory(way) {
		fake.next = [1];
		await way.ask(["one"]);
		fake.next = [1, 2];
		return way.ask(["one", "second"]);
	}

	it("checks a memory only for the part that has its text", async () => {
		const way = await open(name);
		const [first, second] = await repeatMemory(way);
		expect(first).toContain("memory 1");
		expect(second).toContain("memory 2");
		expect(second).not.toContain("memory 1");
		fake.endAccess(1);
		expect(await way.ask(["one", "second"])).toEqual(["", second]);
		fake.endAccess(2);
		expect(await way.ask(["one", "second"])).toEqual(["", ""]);
	});

	it("checks it for both parts when its text couldn't be cut out of the second", async () => {
		const way = await open(name);
		fake.hasSpans = false;
		const [, second] = await repeatMemory(way);
		expect(second).toContain("memory 1");
		expect(second).toContain("memory 2");
		fake.endAccess(1);
		expect(await way.ask(["one", "second"])).toEqual(["", ""]);
	});
});

describe.each(names)("newest prompt: %s", (name) => {
	it("drops the part between two steps of a turn", async () => {
		const way = await open(name);
		fake.next = [1];
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
		fake.endAccess(1);
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});

	it("drops the whole part when one of its memories can't be read any more", async () => {
		const way = await open(name);
		fake.next = [1, 2];
		fake.afterPack = () => fake.endAccess(1);
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});

	it("gets a new pack for the next step after its part was dropped", async () => {
		const way = await open(name);
		fake.next = [1];
		await way.ask(["one"]);
		fake.touch(1);
		await way.ask(["one"]);
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
	});

	it("drops a pack whose memory became unreadable before it was sent", async () => {
		const way = await open(name);
		fake.next = [1];
		fake.afterPack = () => fake.endAccess(1);
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});

	it("drops a pack with a memory that has no token", async () => {
		const way = await open(name);
		fake.next = [1, 2];
		fake.missingTokens = 1;
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});
});

describe.each(names)("no Viewer: %s", (name) => {
	it("asks the command while no Viewer answers, and says so once", async () => {
		const way = await open(name);
		fake.next = [1];
		fake.viewer = false;
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
		expect(fake.runs("check-sources")).toBeGreaterThan(1);
		await vi.waitFor(() => expect(notices.filter(isSlowNotice)).toHaveLength(1));
		fake.endAccess(1);
		expect(await way.ask(["one"])).toEqual(NOTHING);
		expect(notices.filter(isSlowNotice)).toHaveLength(1);
	});

	it("drops every part when neither the Viewer nor the command can check", async () => {
		const way = await open(name);
		fake.next = [1];
		fake.afterPack = () => {
			fake.viewer = false;
			fake.command = false;
		};
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});

	it.each([
		["no list", { error: "invalid" }],
		["a list of other values", { held: [1] }],
	])("asks the command when the Viewer answers with %s", async (_label, answer) => {
		const way = await open(name);
		fake.next = [1];
		fake.answerCheck = () => answer;
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
		fake.command = false;
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});
});

describe.each(names)("packs without tokens: %s", (name) => {
	it.each([
		["the Viewer's profile", true],
		["the command's version", false],
	])("keeps a pack without tokens on proof from %s", async (_label, viewer) => {
		fake.knowsTokens = false;
		fake.version = "0.52.1";
		fake.viewer = viewer;
		const way = await open(name);
		fake.next = [1];
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
		expect((await way.ask(["one"]))[0]).toContain("memory 1");
	});

	it.each(["0.53.0", "0.53.0-rc.1", "0.60.2", "unknown"])(
		"drops a pack without tokens from command version %s",
		async (version) => {
			fake.knowsTokens = false;
			fake.version = version;
			fake.viewer = false;
			const way = await open(name);
			fake.next = [1];
			expect(await way.ask(["one"])).toEqual(NOTHING);
		},
	);

	it.each([
		["names the check", { capabilities: ["pack_source_check"] }],
		["is of another database", { db_path: "/fixture/other.sqlite" }],
		["is of another service", { service: "other" }],
	])("drops a pack without tokens when the Viewer's profile %s", async (_label, profile) => {
		fake.knowsTokens = false;
		fake.version = "0.52.1";
		const way = await open(name);
		fake.next = [1];
		fake.afterPack = () => {
			fake.profile = profile;
		};
		expect(await way.ask(["one"])).toEqual(NOTHING);
	});
});

describe.each(names)("tokens stay private: %s", (name) => {
	it("shows no token in a request, a log line or a notice, and asks for them only in packs", async () => {
		const way = await open(name);
		fake.next = [1];
		const answers = [await way.ask(["one"])];
		fake.viewer = false;
		answers.push(await way.ask(["one", "second"]));
		fake.command = false;
		answers.push(await way.ask(["one", "second", "the third"]));
		const seen = JSON.stringify([answers, notices, io.appendFile.mock.calls]);
		for (const token of fake.tokens()) {
			expect(seen).not.toContain(token);
			expect(seen).not.toContain(token.split(".").at(-1));
		}
		expect(fake.commands.length).toBeGreaterThan(1);
		for (const { args, env } of fake.commands) {
			expect([args, env.CODEMEM_PACK_SOURCES]).toEqual([
				args,
				args.includes("pack") ? "tokens" : undefined,
			]);
		}
	});
});

it("checks the replayed request after a compaction in Pi", async () => {
	const way = await open("Pi");
	const [, second] = await twoPrompts(way);
	fake.endAccess(1);
	way.compact();
	expect(await way.ask(["one", "second"])).toEqual(["", second]);
});

it("checks parts that OpenCode 1 kept in the compaction request", async () => {
	const way = await open("OpenCode 1, message");
	await twoPrompts(way);
	const kept = await way.keep(["one", "second"]);
	fake.endAccess(1);
	await way.compact();
	const [first, second] = await way.ask(["one", "second"], { kept });
	expect(first).toBe("");
	expect(second).toContain("memory 2");
});

// The system hook of OpenCode 1 notes the use after its last check, and doesn't wait for it.
it.each(["OpenCode 1, message", "OpenCode 2, message", "OpenCode 2, system"])(
	"drops a memory that becomes unreadable while its use is noted: %s",
	async (name) => {
		const way = await open(name);
		fake.next = [1];
		let noted = 0;
		fake.onLedger = () => {
			noted += 1;
			fake.endAccess(1);
		};
		const answer = await way.ask(["one"]);
		if (noted > 0) expect(answer).toEqual(NOTHING);
		await vi.waitFor(() => expect(noted).toBeGreaterThan(0));
		expect(await way.ask(["one"])).toEqual(NOTHING);
	},
);

it("keeps the text of Pi's hook command only with a Viewer that proves to be older", async () => {
	const way = await open("Pi");
	fake.next = [1];
	fake.viewer = false;
	fake.packCommand = false;
	fake.version = "0.52.1";
	expect(await way.ask(["one"])).toEqual(NOTHING);
	expect(fake.runs("pi-hook-inject")).toBe(1);
	fake.knowsTokens = false;
	fake.afterPack = () => {
		fake.viewer = true;
	};
	expect((await way.ask(["one"]))[0]).toContain("memory 1");
});

describe.each(["OpenCode 1, message", "OpenCode 2, message"])("restart: %s", (name) => {
	it.each([
		["this version", true],
		["an older version", false],
	])("drops a part that the coding tool kept, with %s of codemem", async (_label, knowsTokens) => {
		fake.next = [1];
		const kept = await (await open(name)).keep(["one"]);
		await opened.pop().close();
		fake.knowsTokens = knowsTokens;
		fake.next = [2];
		const answers = await (await open(name)).ask(["one", "second"], { kept });
		expect(answers[0]).toBe("");
		expect(answers[1]).toContain("memory 2");
	});
});

describe.each(["OpenCode 2, message", "OpenCode 2, system"])("early ways out: %s", (name) => {
	const lookups = {
		"can't be found": async () => {
			throw new Error("no session");
		},
		"has no location": async ({ sessionID }) => ({ id: sessionID, projectID: "project" }),
	};
	it.each(Object.entries(lookups))(
		"checks kept parts when the session %s",
		async (_label, lookup) => {
			const way = await open(name);
			await twoPrompts(way);
			const kept = await way.keep(["one", "second"]);
			way.lookUp(lookup);
			const before = await way.ask(["one", "second"], { kept });
			if (name.endsWith("message")) expect(before[0]).toContain("memory 1");
			fake.endAccess(1);
			fake.endAccess(2);
			expect(await way.ask(["one", "second"], { kept })).toEqual(["", ""]);
		},
	);

	it("drops kept parts when the plugin stops during the session lookup", async () => {
		const way = await open(name);
		await twoPrompts(way);
		const kept = await way.keep(["one", "second"]);
		way.lookUp(() => new Promise(() => {}));
		const answer = way.ask(["one", "second"], { kept });
		await way.close();
		expect(await answer).toEqual(["", ""]);
	});
});

it.each(["OpenCode 2, message", "OpenCode 2, system"])(
	"drops every part when the plugin stops during the last check: %s",
	async (name) => {
		const way = await open(name);
		await twoPrompts(way);
		const { promise, resolve } = Promise.withResolvers();
		const asked = vi.fn();
		vi.stubGlobal("fetch", async (url, init) => {
			if (!String(url).endsWith("/api/pack/check")) return fake.fetch(url, init);
			asked();
			await promise;
			return fake.fetch(url, init);
		});
		const answer = way.ask(["one", "second"]);
		await vi.waitFor(() => expect(asked).toHaveBeenCalled());
		const closed = way.close();
		resolve();
		expect(await answer).toEqual(["", ""]);
		await closed;
	},
);

it("drops every part of a session that moved to another checkout, known or not", async () => {
	const way = await open("OpenCode 2, message");
	await twoPrompts(way);
	const kept = await way.keep(["one", "second"]);
	way.lookUp(async ({ sessionID }) => ({
		id: sessionID,
		projectID: "project",
		location: { directory: "/other" },
	}));
	const [part] = kept.get("second");
	const unknown = { ...structuredClone(part), text: "[codemem context]\nfrom before a restart" };
	kept.get("second").push(unknown);
	expect(await way.ask(["one", "second"], { kept })).toEqual(["", ""]);
});

it("doesn't wait for the log after the system prompt of OpenCode 1 was checked", async () => {
	const way = await open("OpenCode 1, system");
	fake.next = [1];
	io.appendFile.mockImplementation((_path, line) =>
		line.includes("inject.transform.result") ? new Promise(() => {}) : Promise.resolve(),
	);
	expect((await way.ask(["one"]))[0]).toContain("memory 1");
});

it.each([
	["whole", (stdout) => ({ stdout })],
	["cut off after a token", (stdout) => ({ stdout: stdout.slice(0, -3) })],
	["cut off inside a token", (stdout) => ({ stdout: stdout.slice(0, -20) })],
	["cut off at the start", (stdout) => ({ stdout: stdout.slice(-15) })],
	["on standard error", (stdout) => ({ stdout: "", stderr: `could not use ${stdout}` })],
])("logs no token from a failed pack command, output %s", async (_label, breakOutput) => {
	const way = await open("OpenCode 1, message");
	fake.next = [1];
	fake.viewer = false;
	fake.breakPackOutput = breakOutput;
	expect(await way.ask(["one"])).toEqual(NOTHING);
	const logged = JSON.stringify(io.appendFile.mock.calls);
	expect(logged).toContain("inject.pack");
	const secret = fake.tokens()[0].split(".").at(-1);
	for (const piece of [secret.slice(0, 8), secret.slice(-8)]) expect(logged).not.toContain(piece);
});

it("leaves the same pack text to log and to hash as without tokens", () => {
	const pack = { pack_text: "text", metrics: { total_items: 1 }, items: [{ id: 1 }] };
	const withTokens = { ...pack, source_tokens: ["1.x"] };
	expect(takeSources({ exitCode: 0, stdout: JSON.stringify(withTokens) })).toEqual({
		exitCode: 0,
		stdout: JSON.stringify(pack),
		sources: ["1.x"],
	});
});

it("keeps every token that it can't tell to be of a memory that was cut out", () => {
	expect(sourcesWithout(["1.pack.a", "12.pack.b", "x"], [1])).toEqual(["12.pack.b", "x"]);
	expect(sourcesWithout(["1.pack.a"], [1])).toEqual(["1.pack.a"]);
	expect(sourcesWithout(null, [1])).toBeNull();
	expect(sourcesWithout(false, [1])).toBe(false);
});

const part = (id) => ({ id, text: `text ${id}` });
const answersAll = async (_args, { stdinText }) => ({
	exitCode: 0,
	stdout: JSON.stringify({ held: JSON.parse(stdinText).source_tokens }),
});
describe("createSourceCheck", () => {
	function commandCheck() {
		const running = [];
		const runCli = vi.fn(
			(_args, { stdinText }) =>
				new Promise((resolve) => {
					running.push(() =>
						resolve({
							exitCode: 0,
							stdout: JSON.stringify({ held: JSON.parse(stdinText).source_tokens }),
						}),
					);
				}),
		);
		return { running, runCli, check: createSourceCheck({ viewer: () => null, runCli }) };
	}

	it("runs one command at a time for a conversation", async () => {
		const { running, runCli, check } = commandCheck();
		for (const session of ["a", "b"]) check.remember(session, part("one"), ["1.x"]);
		const answers = ["a", "a", "b"].map((session) => check.unreadable(session, [part("one")]));
		await vi.waitFor(() => expect(running).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(runCli).toHaveBeenCalledTimes(2);
		for (const finish of running.splice(0)) finish();
		await vi.waitFor(() => expect(running).toHaveLength(1));
		running[0]();
		for (const answer of answers) expect((await answer).size).toBe(0);
	});

	it("keeps the tokens of a part for as long as it's in the messages", async () => {
		const check = createSourceCheck({ viewer: () => null, runCli: answersAll });
		check.remember("a", part("first"), ["1.x"]);
		for (let index = 0; index < 150; index += 1) {
			check.remember("a", part(`branch-${index}`), ["2.x"]);
			expect((await check.unreadable("a", [part("first")])).size).toBe(0);
		}
	});
});

describe("createSourceCheck, removed parts", () => {
	/** A command that proves an older version while `older` is set. */
	function versionedCheck() {
		const state = { older: true, held: true };
		const runCli = async (args, options) => {
			if (args.includes("--version")) {
				return { exitCode: 0, stdout: state.older ? "0.52.1" : "0.53.0" };
			}
			return state.held ? answersAll(args, options) : { exitCode: 1, stdout: "" };
		};
		return { state, check: createSourceCheck({ viewer: () => null, runCli }) };
	}
	const [one, two] = [part("one"), part("two")];

	it("doesn't keep a removed or an unknown part on proof of an older version", async () => {
		const { state, check } = versionedCheck();
		state.held = false;
		check.remember("a", one, ["1.x"]);
		expect((await check.unreadable("a", [one], { turn: "t" })).size).toBe(1);
		state.held = true;
		await check.recordCommandPack("a", "t");
		check.remember("a", two, null);
		const unknown = part("unknown");
		expect(await check.unreadable("a", [one, two, unknown], { turn: "t" })).toEqual(
			new Set([one, unknown]),
		);
	});

	it("needs a new proof for each pack of the command, also in the same turn", async () => {
		const { state, check } = versionedCheck();
		await check.recordCommandPack("a", "t");
		check.remember("a", one, null);
		expect((await check.unreadable("a", [one], { turn: "t" })).size).toBe(0);
		state.older = false;
		await check.recordCommandPack("a", "t");
		expect((await check.unreadable("a", [one], { turn: "t" })).size).toBe(1);
	});

	it("removes every part when the check itself fails", async () => {
		const viewer = () => {
			throw new Error("broken");
		};
		const check = createSourceCheck({ viewer, runCli: vi.fn() });
		check.remember("a", part("one"), ["1.x"]);
		const parts = [part("one")];
		expect(await check.unreadable("a", parts)).toEqual(new Set(parts));
	});
});

describe("createSourceCheck, overlapping requests", () => {
	const [one, two] = [part("one"), part("two")];
	/** A Viewer whose answers the test gives, in the order of the questions. */
	function askedViewer() {
		const questions = [];
		vi.stubGlobal("fetch", (url) => {
			const { promise, resolve } = Promise.withResolvers();
			questions.push({ url, answer: (body) => resolve(new Response(JSON.stringify(body))) });
			return promise;
		});
		const viewer = () => ({
			checkUrl: "check",
			profileUrl: "profile",
			isMatchingProfile: () => true,
		});
		return { questions, check: createSourceCheck({ viewer, runCli: vi.fn() }) };
	}

	it("removes a part that another request removed during the check", async () => {
		const { questions, check } = askedViewer();
		check.remember("a", one, ["1.x"]);
		const [earlier, later] = [check.unreadable("a", [one]), check.unreadable("a", [one])];
		questions[1].answer({ held: [] });
		expect(await later).toEqual(new Set([one]));
		questions[0].answer({ held: ["1.x"] });
		expect(await earlier).toEqual(new Set([one]));
	});

	it("removes every part when the conversation was dropped during the check", async () => {
		const { questions, check } = askedViewer();
		check.remember("a", one, ["1.x"]);
		const earlier = check.unreadable("a", [one]);
		for (let index = 0; index < 20; index += 1) check.remember(`other-${index}`, two, ["2.x"]);
		questions[0].answer({ held: ["1.x"] });
		expect(await earlier).toEqual(new Set([one]));
	});

	it("keeps the tokens of a new pack with the same text when an older check fails", async () => {
		const { questions, check } = askedViewer();
		check.remember("a", one, ["1.x"]);
		const earlier = check.unreadable("a", [one]);
		check.remember("a", one, ["2.x"]);
		questions[0].answer({ held: [] });
		expect(await earlier).toEqual(new Set([one]));
		expect(check.knows("a", one)).toBe(true);
	});

	it("asks about the tokens after the proof of an older version", async () => {
		const { questions, check } = askedViewer();
		check.remember("a", one, ["1.x"]);
		check.remember("a", two, null);
		const gone = check.unreadable("a", [one, two]);
		expect(questions.map(({ url }) => url)).toEqual(["profile"]);
		questions[0].answer({});
		await vi.waitFor(() => expect(questions[1]?.url).toBe("check"));
		questions[1].answer({ held: ["1.x"] });
		expect(await gone).toEqual(new Set());
	});
});
