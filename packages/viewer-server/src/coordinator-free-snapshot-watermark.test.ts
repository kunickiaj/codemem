import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeMemoryRevision } from "../../core/src/memory-revision-writes.js";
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

/*
 * A write that lands while the server reads its first snapshot page must reach the client
 * either in that page or in the ops after the page's watermark. The serving route reads the
 * watermark through @codemem/core, so the test makes that read the moment another write lands.
 */

const concurrent = vi.hoisted(() => ({ write: null as (() => void) | null }));

vi.mock("@codemem/core", async (importOriginal) => {
	const core = await importOriginal<typeof import("@codemem/core")>();
	return {
		...core,
		snapshotResumeCursor: (...args: Parameters<typeof core.snapshotResumeCursor>) => {
			const write = concurrent.write;
			concurrent.write = null;
			write?.();
			return core.snapshotResumeCursor(...args);
		},
	};
});

beforeEach(() => laneSetup());
afterEach(async () => {
	concurrent.write = null;
	await laneTeardown();
});

function titles(d: LaneDevice) {
	return laneActiveTitles(d);
}

it("carries an edit that lands while the first page is read, in the page or in the ops after it", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	const id = laneRemember(server, "before the edit");
	concurrent.write = () => {
		writeMemoryRevision(server.store.db, { memoryId: id, changes: { title: "after the edit" } });
	};

	const result = await laneExchange(server, client);

	expect(concurrent.write).toBeNull();
	expect(result).toMatchObject({ ok: true });
	expect(titles(client)).toEqual(["after the edit"]);
});
