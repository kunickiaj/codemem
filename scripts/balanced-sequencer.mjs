// Splits the test suite between CI shards by how long files take, not by how many there are.
//
// Vitest's own `--shard` gives each shard the same number of files, picked by a hash of the
// path. One of three shards then held 40% of the test time on every run, and the required
// check waits for the slowest shard.
//
// The timings are a committed file on purpose. Every shard runner works out the whole split
// for itself, so all of them must read the same numbers. With timings from a cache, two
// runners could restore different ones, and a file could end up in no shard at all.
// Old timings only make the split less even: each file is still in exactly one shard.
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { BaseSequencer } from "vitest/node";

const DURATIONS = new URL("./test-durations.json", import.meta.url);
// Seconds a worker spends starting up and importing for one file, on top of its tests.
const STARTUP = 1;
// Seconds of tests in a file that is not listed: the average of all the short ones.
const UNLISTED = 1;

/**
 * The shard, from 0, for each path: longest file first, each to the shard with the least
 * work so far. The result does not depend on the order of `paths`.
 */
export function assignShards(paths, count, durations) {
	const cost = (path) => STARTUP + (durations[path] ?? UNLISTED);
	const ordered = [...new Set(paths)].sort(
		(a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0),
	);
	const loads = Array.from({ length: count }, () => 0);
	const shards = new Map();
	for (const path of ordered) {
		const shard = loads.indexOf(Math.min(...loads));
		loads[shard] += cost(path);
		shards.set(path, shard);
	}
	return shards;
}

export default class BalancedSequencer extends BaseSequencer {
	async shard(files) {
		const { root, shard } = this.ctx.config;
		const pathOf = (spec) => relative(root, spec.moduleId).split(sep).join("/");
		const durations = JSON.parse(readFileSync(DURATIONS, "utf8"));
		const shards = assignShards(files.map(pathOf), shard.count, durations);
		return files.filter((spec) => shards.get(pathOf(spec)) === shard.index - 1);
	}
}
