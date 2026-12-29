import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { installProblem, isListed, waitForRegistry } from "./release-registry-wait.mjs";

const TARBALL = "https://registry.npmjs.org/pkg/-/pkg-1.2.3.tgz";

/** A registry where each package becomes listed, then downloadable, at a given time. */
function registry(packages) {
	const clock = { ms: 0 };
	const requests = [];
	const fetch = async (url) => {
		requests.push(url);
		const tarballName = url.match(/\/([^/]+)\.tgz$/)?.[1];
		if (tarballName) {
			const ready = clock.ms >= packages[tarballName].tarballAt;
			return { ok: ready, status: ready ? 200 : 404, arrayBuffer: async () => new ArrayBuffer(1) };
		}
		const name = url.split("/").at(-1);
		const listed = clock.ms >= packages[name].listedAt;
		const versions = listed ? { "1.2.3": { dist: { tarball: `${url}/-/${name}.tgz` } } } : {};
		return { ok: true, status: 200, json: async () => ({ versions }) };
	};
	const options = {
		fetch,
		timeoutMs: 60_000,
		intervalMs: 10_000,
		now: () => clock.ms,
		sleep: async (ms) => {
			clock.ms += ms;
		},
		log: () => {},
	};
	return { clock, requests, options };
}

describe("installProblem", () => {
	const download = { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(1) };
	const metadata = { ok: true, json: async () => ({ versions: { "1.2.3": { dist: { tarball: TARBALL } } } }) };

	it("asks for the install metadata of a scoped package and downloads the tarball", async () => {
		const requests = [];
		const fetch = async (url, init) => {
			requests.push([url, init.method ?? "GET", init.headers?.accept]);
			return url === TARBALL ? download : metadata;
		};
		assert.equal(await installProblem("@codemem/core", "1.2.3", { fetch }), null);
		assert.deepEqual(requests, [
			["https://registry.npmjs.org/@codemem%2fcore", "GET", "application/vnd.npm.install-v1+json"],
			[TARBALL, "GET", undefined],
		]);
	});

	it("reports a problem when the download breaks off", async () => {
		const broken = { ok: true, status: 200, arrayBuffer: async () => Promise.reject(new Error("terminated")) };
		const fetch = async (url) => (url === TARBALL ? broken : metadata);
		assert.equal(await installProblem("pkg", "1.2.3", { fetch }), "terminated");
	});

	for (const [label, fetch, problem] of [
		["a new package is unknown", async () => ({ ok: false, status: 404 }), "package metadata answered 404"],
		["the version is not listed", async () => ({ ok: true, json: async () => ({ versions: {} }) }), "version is not listed"],
		["the tarball is missing", async (url) => (url === TARBALL ? { ok: false, status: 404 } : metadata), "tarball answered 404"],
		["the request fails", async () => Promise.reject(new Error("fetch failed")), "fetch failed"],
	]) {
		it(`reports a problem when ${label}`, async () => {
			assert.equal(await installProblem("pkg", "1.2.3", { fetch }), problem);
		});
	}
});

describe("isListed", () => {
	const answer = (status, versions = {}) => async () => ({
		ok: status === 200,
		status,
		json: async () => ({ versions }),
	});

	it("tells a listed version from a missing one", async () => {
		assert.equal(await isListed("pkg", "1.2.3", { fetch: answer(200, { "1.2.3": {} }) }), true);
		assert.equal(await isListed("pkg", "1.2.3", { fetch: answer(200) }), false);
		assert.equal(await isListed("pkg", "1.2.3", { fetch: answer(404) }), false);
	});

	it("throws when the registry doesn't say", async () => {
		await assert.rejects(isListed("pkg", "1.2.3", { fetch: answer(503) }), /answered 503/);
	});
});

describe("waitForRegistry", () => {
	it("returns once every version and tarball resolve, rechecking only the missing ones", async () => {
		const { clock, requests, options } = registry({
			fast: { listedAt: 0, tarballAt: 0 },
			slow: { listedAt: 20_000, tarballAt: 40_000 },
		});
		await waitForRegistry(["fast", "slow"], "1.2.3", options);
		assert.equal(clock.ms, 40_000);
		assert.equal(requests.filter((url) => url.endsWith("/fast")).length, 1);
	});

	for (const [label, slow] of [
		["is never listed", { listedAt: Infinity, tarballAt: Infinity }],
		["is listed without a tarball", { listedAt: 0, tarballAt: Infinity }],
	]) {
		it(`fails at the time limit when a package ${label}`, async () => {
			const { clock, options } = registry({ fast: { listedAt: 0, tarballAt: 0 }, slow });
			await assert.rejects(waitForRegistry(["fast", "slow"], "1.2.3", options), (error) => {
				assert.match(error.message, /^Not installable after 1 minutes: slow@1\.2\.3 \(/);
				assert.doesNotMatch(error.message, /fast@/);
				assert.match(error.message, /status on npmjs\.com, then rerun the failed job/);
				return true;
			});
			assert.equal(clock.ms, 60_000);
		});
	}
});
