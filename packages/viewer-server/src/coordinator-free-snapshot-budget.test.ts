import { afterEach, beforeEach, expect, it } from "vitest";
import {
	type LaneDevice,
	laneActiveTitles,
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";
import type { SyncChannelRequest } from "./sync-channel-dispatch.js";

/*
 * A snapshot larger than one pass's share of the peer's request limits finishes over several
 * passes, and no pass is refused. The peer's sync app allows each device 120 reads and 30
 * writes a minute. Each exchange here gets a new dispatcher and so a full allowance, as a pass a
 * minute after the last would. One item a page makes a small store take many requests.
 */

/** Each test makes 50 to 130 encrypted requests, which can take several seconds on CI. */
const MANY_REQUESTS_MS = 30_000;

beforeEach(() => laneSetup());
afterEach(() => laneTeardown());

function pairedDevices(pair = "") {
	const server = laneDevice(`server${pair}`);
	const client = laneDevice(`client${pair}`);
	lanePair(server, client);
	return { server, client };
}

function rememberMany(d: LaneDevice, count: number): string[] {
	const titles = Array.from({ length: count }, (_, index) => `memory ${1000 + index}`);
	for (const title of titles) laneRemember(d, title);
	return titles;
}

const isSnapshot = (request: SyncChannelRequest) => request.target.startsWith("/v1/snapshot");

it(
	"takes a snapshot of more pages than the peer serves a device in a minute over several passes",
	async () => {
		const { server, client } = pairedDevices();
		const titles = rememberMany(server, 130);
		const pagesPerPass: number[] = [];
		const results = [];
		for (let pass = 0; pass < 3; pass += 1) {
			let pages = 0;
			const intercept = (request: SyncChannelRequest) => {
				if (request.method === "GET" && isSnapshot(request)) pages += 1;
				return null;
			};
			results.push(await laneExchange(server, client, { intercept, limit: 1 }));
			pagesPerPass.push(pages);
		}

		expect(results).toEqual(Array(3).fill(expect.objectContaining({ ok: true })));
		expect(pagesPerPass).toEqual([60, 60, 10]);
		expect(laneActiveTitles(client)).toEqual(titles);
	},
	MANY_REQUESTS_MS,
);

it(
	"gives a snapshot of more requests than the peer accepts from a device in a minute over several passes",
	async () => {
		const { server, client } = pairedDevices();
		const titles = rememberMany(client, 45);
		const postsPerPass: number[] = [];
		const results = [];
		for (let pass = 0; pass < 3; pass += 1) {
			let posts = 0;
			const intercept = (request: SyncChannelRequest) => {
				if (request.method === "POST" && isSnapshot(request)) posts += 1;
				return null;
			};
			results.push(await laneExchange(server, client, { intercept, limit: 1 }));
			postsPerPass.push(posts);
		}

		expect(results).toEqual(Array(3).fill(expect.objectContaining({ ok: true })));
		expect(postsPerPass).toEqual([20, 20, 5]);
		expect(laneActiveTitles(server)).toEqual(titles);
	},
	MANY_REQUESTS_MS,
);

const MAX_REQUEST_BYTES = 1_048_576;

/** The bodies of the snapshot POSTs that send two memories with bodies of this length. */
async function snapshotPosts(pair: string, bodyLength: number): Promise<number[]> {
	const { server, client } = pairedDevices(pair);
	const session = client.store.startSession({ project: "alpha" });
	for (const title of ["first", "second"])
		client.store.remember(session, "discovery", title, "a".repeat(bodyLength), 0.5, [], {
			visibility: "shared",
		});
	const sizes: number[] = [];
	const intercept = (request: SyncChannelRequest) => {
		if (request.method === "POST" && isSnapshot(request)) sizes.push(request.bodyBytes.byteLength);
		return null;
	};
	await laneExchange(server, client, { intercept });
	return sizes;
}

it(
	"counts each item's statement when it splits a snapshot into requests",
	async () => {
		const [small = 0] = await snapshotPosts("-a", 1_000);
		// The two items still share a page, and their request is just over the limit.
		const sizes = await snapshotPosts(
			"-b",
			1_000 + Math.ceil((MAX_REQUEST_BYTES + 30 - small) / 2),
		);

		expect(sizes).toHaveLength(2);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
	},
	MANY_REQUESTS_MS,
);
