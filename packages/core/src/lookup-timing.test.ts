import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	addLookupTimes,
	collectLookupTimes,
	currentLookupTimes,
	logSlowLookup,
	startLookupPart,
	timeLookupPart,
} from "./lookup-timing.js";
import { completeMaintenanceJob, startMaintenanceJob } from "./maintenance-jobs.js";
import { initTestSchema } from "./test-utils.js";

let db: InstanceType<typeof Database>;
let clock: number;
const lines: string[] = [];
const options = { getDb: () => db, log: (line: string) => void lines.push(line) };
const pass = (ms: number) => {
	clock += ms;
};
const fields = () =>
	Object.fromEntries((lines[0] ?? "").split(" ").map((field) => field.split("=")));

beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	clock = 1_000;
	lines.length = 0;
	vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

it("logs nothing for a lookup under 5 seconds", async () => {
	expect(await logSlowLookup(async () => pass(4_999), options)).toBeUndefined();
	expect(lines).toEqual([]);
});

it("counts each part without the parts inside it, and names the rest", async () => {
	const answer = await logSlowLookup(async () => {
		pass(100);
		await timeLookupPart("pack_wait", async () => {
			pass(1_000);
			await Promise.resolve();
			timeLookupPart("pack_build", () => {
				pass(2_000);
				timeLookupPart("keyword_search", () => pass(3_000));
				timeLookupPart("keyword_search", () => pass(500));
			});
		});
		return "pack";
	}, options);

	expect(answer).toBe("pack");
	expect(lines).toHaveLength(1);
	expect(fields()).toMatchObject({
		total_ms: "6600",
		pack_wait_ms: "1000",
		pack_build_ms: "2000",
		keyword_search_ms: "3500",
		other_ms: "100",
		maintenance: "none",
	});
});

it("logs a failed lookup and passes its error on, and keeps it out of the line", async () => {
	const failed = logSlowLookup(async () => {
		timeLookupPart("save", () => {
			pass(6_000);
			throw new Error("private words");
		});
	}, options);
	await expect(failed).rejects.toThrow("private words");
	expect(fields()).toMatchObject({ save_ms: "6000", other_ms: "0" });
	expect(lines[0]).not.toContain("private");
});

it("names the maintenance jobs that ran during the lookup", async () => {
	const job = (kind: string) => startMaintenanceJob(db, { kind, title: "Private title" });
	job("finished_before");
	completeMaintenanceJob(db, "finished_before");
	await sleep(5);
	job("still_running");
	job("finished_meanwhile");
	await logSlowLookup(async () => {
		pass(5_000);
		completeMaintenanceJob(db, "finished_meanwhile");
	}, options);
	expect(fields().maintenance).toBe("finished_meanwhile,still_running");
});

it("still logs the durations when the store is closed", async () => {
	const getDb = () => {
		throw new Error("closed");
	};
	await logSlowLookup(async () => pass(5_000), { ...options, getDb });
	expect(fields()).toMatchObject({ total_ms: "5000", maintenance: "unknown" });
});

it("counts parts that callbacks outside the lookup end, each for its own lookup", async () => {
	let outside = () => {};
	const lookup = logSlowLookup(async () => {
		const part = startLookupPart("semantic_wait");
		const times = currentLookupTimes();
		await new Promise<void>((resolve) => {
			outside = () => {
				pass(2_000);
				part.next("semantic_search");
				pass(4_000);
				part.next();
				pass(50);
				part.next("query_vector");
				addLookupTimes({ pack_build: 10 }, times);
				resolve();
			};
		});
	}, options);
	expect(currentLookupTimes()).toBeUndefined();
	outside();
	await lookup;
	expect(fields()).toMatchObject({
		semantic_wait_ms: "2000",
		semantic_search_ms: "4000",
		pack_build_ms: "10",
	});
	expect(fields()).not.toHaveProperty("query_vector_ms");
});

it("returns a worker's times with its result, and does nothing outside a lookup", () => {
	const collected = collectLookupTimes(() => timeLookupPart("keyword_search", () => pass(7)));
	expect(collected.times).toEqual({ keyword_search: 7 });
	expect(timeLookupPart("save", () => "done")).toBe("done");
});
