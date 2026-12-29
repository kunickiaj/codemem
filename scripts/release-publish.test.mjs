import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isAlreadyStaged, PUBLISH_GROUPS, publishRelease } from "./release-publish.mjs";

const VERSION = "1.2.3-rc.1";
const ALL = PUBLISH_GROUPS.flat().map(([name]) => name);
const DEPENDENCIES = PUBLISH_GROUPS[0].map(([name]) => name);
const PLUGINS = PUBLISH_GROUPS.at(-1).map(([name]) => name);

/** What pnpm 12 printed when npm already held a version for review. */
const staged = (name, version = VERSION) =>
	[
		"Error: ERR_PNPM_FAILED_TO_PUBLISH",
		"",
		`  \u001b[31m×\u001b[0m Failed to publish package ${name}@${version} (status 409 Conflict):`,
		'  │ {"success":false,"error":"Cannot publish over previously staged version',
		`  │ \\"${version}\\"."}`,
	].join("\n");

/** A registry and a pnpm where npm lists each version some time after accepting it. */
function release({ listedAfter = () => 0, held = {}, failures = {}, broken = "none" } = {}) {
	const clock = { ms: 0 };
	const published = [];
	const logs = [];
	const listedAt = new Map(Object.entries(held));
	const fetch = async (url) => {
		if (url.endsWith(".tgz")) {
			const status = url.includes(broken) ? 503 : 200;
			return { ok: status === 200, status, arrayBuffer: async () => new ArrayBuffer(1) };
		}
		const name = url.slice("https://registry.npmjs.org/".length).replaceAll("%2f", "/");
		const listed = clock.ms >= (listedAt.get(name) ?? Infinity);
		const versions = listed ? { [VERSION]: { dist: { tarball: `${url}/x.tgz` } } } : {};
		return { ok: true, status: 200, json: async () => ({ versions }) };
	};
	const run = async (args) => {
		const name = args[1];
		if (failures[name]) return { status: 1, output: failures[name] };
		if (listedAt.has(name)) return { status: 1, output: staged(name) };
		published.push({ name, at: clock.ms, args });
		listedAt.set(name, clock.ms + listedAfter(name));
		return { status: 0, output: "" };
	};
	const options = {
		distTag: "rc",
		readVersion: () => VERSION,
		fetch,
		run,
		now: () => clock.ms,
		sleep: async (ms) => {
			clock.ms += ms;
		},
		intervalMs: 60_000,
		timeoutMs: 120 * 60_000,
		log: (line) => logs.push(line),
	};
	return { clock, published, logs, options };
}

describe("publishRelease", () => {
	it("publishes codemem after its dependencies are installable, and the plugins last", async () => {
		const { published, options } = release({ listedAfter: () => 30 * 60_000 });
		await publishRelease(options);
		assert.deepEqual(
			published.map(({ name, at }) => [name, at / 60_000]),
			[
				...DEPENDENCIES.map((name) => [name, 0]),
				["codemem", 30],
				...PLUGINS.map((name) => [name, 60]),
			],
		);
		assert.deepEqual(published[0].args.slice(2), [
			"publish",
			"--tag",
			"rc",
			"--provenance",
			"--access",
			"public",
			"--no-git-checks",
		]);
	});

	it("publishes only what is missing on a rerun", async () => {
		const held = Object.fromEntries(DEPENDENCIES.map((name) => [name, 0]));
		const { published, options } = release({ held });
		await publishRelease(options);
		assert.deepEqual(
			published.map(({ name }) => name),
			["codemem", ...PLUGINS],
		);
	});

	it("waits for a version that npm holds for review", async () => {
		const { clock, published, logs, options } = release({
			held: { "@codemem/core": 45 * 60_000 },
		});
		await publishRelease(options);
		assert.equal(clock.ms, 45 * 60_000);
		assert.equal(published.find(({ name }) => name === "codemem").at, 45 * 60_000);
		assert.ok(logs.some((line) => line.startsWith(`npm already has @codemem/core@${VERSION}`)));
	});

	it("gives up after two hours in total, without publishing codemem", async () => {
		const { clock, published, options } = release({
			listedAfter: (name) => (name === "@codemem/server" ? Infinity : 0),
		});
		await assert.rejects(publishRelease(options), (error) => {
			assert.match(error.message, /^Not installable after 120 minutes: @codemem\/server@/);
			assert.match(error.message, /npmjs\.com, then rerun the failed job/);
			return true;
		});
		assert.equal(clock.ms, 120 * 60_000);
		assert.ok(!published.some(({ name }) => name === "codemem"));
	});

	it("doesn't publish codemem while a dependency's tarball doesn't download", async () => {
		const { published, options } = release({ broken: "@codemem%2fcore" });
		await assert.rejects(publishRelease(options), /@codemem\/core@.*tarball answered 503/);
		assert.ok(!published.some(({ name }) => name === "codemem"));
	});

	for (const [label, output] of [
		["its own 409 beside another package's staged one", `${staged("@codemem/core").replace("previously staged", "existing")}\n${staged("@codemem/mcp")}`],
		["another conflict", staged("@codemem/core").replace("previously staged", "existing")],
		["the 409 of another package", staged("@codemem/mcp")],
		["the 409 of another version", staged("@codemem/core", "1.2.2")],
		["a permission error", "Failed to publish package (status 403 Forbidden)"],
	]) {
		it(`fails on ${label}, and publishes nothing further`, async () => {
			const { published, options } = release({ failures: { "@codemem/core": output } });
			await assert.rejects(publishRelease(options), /Publishing @codemem\/core@.* failed/);
			assert.deepEqual(
				published.map(({ name }) => name),
				["@codemem/embeddings"],
			);
		});
	}
});

describe("isAlreadyStaged", () => {
	it("reads pnpm's error however it wraps", () => {
		const wrapped = staged("codemem").replaceAll(" ", "\n  │ ");
		assert.equal(isAlreadyStaged(wrapped, "codemem", VERSION), true);
	});
});

describe("release-publish.mjs", () => {
	/** Runs the script with a fake pnpm, and a fetch that lists only what the fake published. */
	function runScript(pnpmScript) {
		const directory = mkdtempSync(join(tmpdir(), "codemem publish "));
		for (const [name, path] of PUBLISH_GROUPS.flat()) {
			mkdirSync(join(directory, path), { recursive: true });
			writeFileSync(join(directory, path, "package.json"), JSON.stringify({ name, version: VERSION }));
		}
		writeFileSync(join(directory, "published"), "");
		writeFileSync(join(directory, "pnpm"), `#!/usr/bin/env bash\n${pnpmScript}\n`);
		chmodSync(join(directory, "pnpm"), 0o755);
		writeFileSync(
			join(directory, "registry.mjs"),
			`import { readFileSync } from "node:fs";
			globalThis.fetch = async (url) => {
				const published = readFileSync("published", "utf8").split("\\n");
				const name = String(url).split("/").at(-1).replaceAll("%2f", "/");
				const versions = published.includes(name)
					? { "${VERSION}": { dist: { tarball: "https://registry.npmjs.org/x.tgz" } } }
					: {};
				return { ok: true, status: 200, json: async () => ({ versions }), arrayBuffer: async () => new ArrayBuffer(1) };
			};`,
		);
		try {
			const script = fileURLToPath(new URL("./release-publish.mjs", import.meta.url));
			const result = spawnSync(process.execPath, ["--import", "./registry.mjs", script], {
				cwd: directory,
				encoding: "utf8",
				env: { PATH: `${directory}${delimiter}${process.env.PATH}`, DIST_TAG: "rc" },
			});
			return { ...result, published: readFileSync(join(directory, "published"), "utf8").trim() };
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}

	it("publishes every package through pnpm", () => {
		const result = runScript('echo "$2" >> published');
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(result.published.split("\n"), ALL);
	});

	it("shows pnpm's error and stops", () => {
		const result = runScript('echo "status 403 Forbidden" >&2; exit 1');
		assert.equal(result.status, 1);
		assert.match(result.stderr, /status 403 Forbidden/);
		assert.match(result.stderr, /Publishing @codemem\/embeddings@.* failed \(exit 1\)/);
		assert.equal(result.published, "");
	});
});
