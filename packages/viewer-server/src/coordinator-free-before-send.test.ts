import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coordinatorFreeEligibility } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

beforeEach(laneSetup);
afterEach(laneTeardown);

const run = (sql: string) => (d: LaneDevice) => d.store.db.prepare(sql).run();

/** What can happen on the sending device while a page for its pair waits to go out. */
const CHANGES = {
	"the memory turns private": run("UPDATE memory_items SET visibility = 'private'"),
	"the person takes back the pairing": run(
		"UPDATE sync_peers SET pair_accepted_fingerprint = NULL, pair_accepted_instance_id = NULL",
	),
	"the two pair again": (d: LaneDevice) => {
		run("UPDATE sync_peers SET pairing_instance_id = 'again'")(d);
		run(`UPDATE sync_peers SET pair_accepted_instance_id = pairing_instance_id,
			pair_accepted_fingerprint = pinned_fingerprint`)(d);
	},
	"the device gets a coordinator": () =>
		writeFileSync(
			process.env.CODEMEM_CONFIG ?? "",
			JSON.stringify({ sync_coordinator_url: "https://coordinator.example.test" }),
		),
};
const eligibility = (d: LaneDevice, peer: LaneDevice) =>
	coordinatorFreeEligibility(d.store.db, {
		peerDeviceId: peer.deviceId,
		channelAuthenticated: true,
		keysDir: d.keysDir,
	});

function pairedDevices() {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	return { server, client };
}

/** Reads from the server, and runs `change` once its page is ready. Returns the ready pages. */
async function readWhile(
	d: ReturnType<typeof pairedDevices>,
	path: "/v1/ops" | "/v1/snapshot",
	change: () => unknown,
) {
	const pages: string[] = [];
	const statuses: number[] = [];
	const rechecks: unknown[] = [];
	const result = await laneExchange(d.server, d.client, {
		prepared: (request, reply) => {
			if (request.method !== "GET" || !request.target.startsWith(path)) return;
			pages.push(Buffer.from(reply.bodyBytes).toString());
			change();
			// The client has the same settings here, so its result alone can't show what the server sent.
			rechecks.push(reply.recheck);
			statuses.push((reply.recheck?.() ?? reply).status);
		},
	});
	return { pages, statuses, rechecks, result };
}

describe("prepared changes for a pair without a coordinator", () => {
	it.each(Object.keys(CHANGES) as (keyof typeof CHANGES)[])(
		"do not go out once %s",
		async (change) => {
			const d = pairedDevices();
			// The first exchange reads the snapshot, and later ones read changes.
			expect(await laneExchange(d.server, d.client)).toMatchObject({ ok: true });
			laneRemember(d.server, "waiting");

			const { pages, statuses, result } = await readWhile(d, "/v1/ops", () =>
				CHANGES[change](d.server),
			);

			expect(pages[0]).toContain("waiting body");
			expect(statuses).toEqual([change === "the memory turns private" ? 503 : 403]);
			expect(result.ok).toBe(false);
			expect(laneActiveTitles(d.client)).toEqual([]);
		},
	);

	it("go out when nothing about them changed", async () => {
		const d = pairedDevices();
		expect(await laneExchange(d.server, d.client)).toMatchObject({ ok: true });
		laneRemember(d.server, "waiting");

		const { result } = await readWhile(d, "/v1/ops", () =>
			laneRemember(d.client, "written meanwhile", { visibility: "private" }),
		);

		expect(result).toMatchObject({ ok: true });
		expect(laneActiveTitles(d.client)).toContain("waiting");
	});

	it.each([
		["its Project is excluded", run(`UPDATE sync_peers SET projects_exclude_json = '["lane"]'`)],
		["the person takes back the pairing", CHANGES["the person takes back the pairing"]],
	])("still bring a deletion once %s", async (_name, change) => {
		const d = pairedDevices();
		const id = laneRemember(d.server, "forgotten");
		expect(await laneExchange(d.server, d.client)).toMatchObject({ ok: true });
		expect(laneActiveTitles(d.client)).toEqual(["forgotten"]);
		d.server.store.forget(id);
		laneRemember(d.server, "waiting");

		const { pages } = await readWhile(d, "/v1/ops", () => change(d.server));

		expect(pages[0]).toContain("waiting body");
		expect(laneActiveTitles(d.client)).toEqual([]);
		const titles = d.client.store.db.prepare("SELECT title FROM memory_items").pluck().all();
		expect(titles).not.toContain("waiting");
	});

	it("bring only the deletions when this device can't check whether it has a coordinator", async () => {
		const d = pairedDevices();
		const id = laneRemember(d.server, "forgotten");
		expect(await laneExchange(d.server, d.client)).toMatchObject({ ok: true });
		d.server.store.forget(id);
		laneRemember(d.server, "waiting");

		const { pages, statuses } = await readWhile(d, "/v1/ops", () => {
			for (const record of readdirSync(d.server.keysDir, { recursive: true, encoding: "utf8" }))
				if (record.endsWith(".json")) {
					rmSync(join(d.server.keysDir, record));
					mkdirSync(join(d.server.keysDir, record));
				}
			expect(() => eligibility(d.server, d.client)).toThrow("EISDIR");
		});

		expect(pages[0]).toContain("waiting body");
		expect(statuses).toEqual([200]);
		expect(laneActiveTitles(d.client)).toEqual([]);
		const titles = d.client.store.db.prepare("SELECT title FROM memory_items").pluck().all();
		expect(titles).not.toContain("waiting");
	});

	it("look nothing up for a page of only deletions", async () => {
		const d = pairedDevices();
		const id = laneRemember(d.server, "forgotten");
		expect(await laneExchange(d.server, d.client)).toMatchObject({ ok: true });
		d.server.store.forget(id);
		const checks: unknown[] = [];

		await laneExchange(d.server, d.client, {
			prepared: (request, reply) => {
				if (request.method !== "GET" || !request.target.startsWith("/v1/ops")) return;
				const prepare = vi.spyOn(d.server.store.db, "prepare");
				checks.push({ changed: reply.recheck?.(), lookups: prepare.mock.calls.length });
				prepare.mockRestore();
			},
		});

		expect(checks).toEqual([{ changed: null, lookups: 0 }]);
		expect(laneActiveTitles(d.client)).toEqual([]);
	});
});

/** Writes to the server's store through a connection of its own, as another process would. */
function fromElsewhere(d: LaneDevice, sql: string) {
	const db = new Database(d.dbPath);
	db.prepare(sql).run();
	db.close();
}

const ELSEWHERE = {
	"the two unpair": "DELETE FROM sync_peers",
	"a memory turns private": "UPDATE memory_items SET visibility = 'private' WHERE title = 'second'",
	"the Project is filtered out": `UPDATE sync_peers SET projects_exclude_json = '["lane"]'`,
};

function pairedWithTwoMemories() {
	const d = pairedDevices();
	laneRemember(d.server, "first", { importKey: "key-1" });
	laneRemember(d.server, "second", { importKey: "key-2" });
	return d;
}

const pageToken = (target: string) => new URL(target, "http://lane").searchParams.get("page_token");

describe("a prepared page of a first read for a pair without a coordinator", () => {
	it.each(Object.keys(ELSEWHERE) as (keyof typeof ELSEWHERE)[])(
		"does not go out once %s",
		async (change) => {
			const d = pairedWithTwoMemories();

			const { pages, statuses } = await readWhile(d, "/v1/snapshot", () =>
				fromElsewhere(d.server, ELSEWHERE[change]),
			);

			expect(pages[0]).toContain("second body");
			expect(statuses).toEqual([change === "the two unpair" ? 403 : 503]);
			expect(laneActiveTitles(d.client)).toEqual([]);
		},
	);

	it("goes out when only something else is written", async () => {
		const d = pairedWithTwoMemories();

		const { statuses, rechecks, result } = await readWhile(d, "/v1/snapshot", () =>
			fromElsewhere(d.server, "UPDATE sessions SET tool_version = 'other'"),
		);

		expect(rechecks[0]).toBeDefined();
		expect(statuses[0]).toBe(200);
		expect(result).toMatchObject({ ok: true });
		expect(laneActiveTitles(d.client)).toEqual(["first", "second"]);
	});

	it("is asked for again by the next exchange, with no failed attempt recorded", async () => {
		const d = pairedWithTwoMemories();
		const asked: (string | null)[] = [];
		const onPage = (change: () => void) => ({
			limit: 1,
			prepared: (request: { target: string }) => {
				if (!request.target.startsWith("/v1/snapshot")) return;
				asked.push(pageToken(request.target));
				if (asked.length === 2) change();
			},
		});

		await laneExchange(
			d.server,
			d.client,
			onPage(() => fromElsewhere(d.server, ELSEWHERE["a memory turns private"])),
		);
		expect(laneActiveTitles(d.client)).toEqual(["first"]);
		const failed = "SELECT COUNT(*) FROM sync_attempts WHERE ok = 0";
		expect(d.client.store.db.prepare(failed).pluck().get()).toBe(0);
		fromElsewhere(d.server, "UPDATE memory_items SET visibility = 'shared' WHERE title = 'second'");

		await laneExchange(
			d.server,
			d.client,
			onPage(() => {}),
		);

		expect(asked[2]).toBe(asked[1]);
		expect(laneActiveTitles(d.client)).toEqual(["first", "second"]);
	});

	it("is held back whole, deletions too, once the person takes back the pairing", async () => {
		const d = pairedWithTwoMemories();
		d.server.store.forget(laneRemember(d.server, "forgotten"));

		const { pages, statuses } = await readWhile(d, "/v1/snapshot", () =>
			CHANGES["the person takes back the pairing"](d.server),
		);

		expect(pages[0]).toContain('"op_type":"delete"');
		expect(statuses).toEqual([403]);
		await laneExchange(d.server, d.client);
		expect(d.client.store.db.prepare("SELECT COUNT(*) FROM memory_items").pluck().get()).toBe(0);
	});

	it("does not go out when this device can't check whether it may", async () => {
		const d = pairedWithTwoMemories();

		const { statuses } = await readWhile(d, "/v1/snapshot", () => {
			for (const record of readdirSync(d.server.keysDir, { recursive: true, encoding: "utf8" }))
				if (record.endsWith(".json")) {
					rmSync(join(d.server.keysDir, record));
					mkdirSync(join(d.server.keysDir, record));
				}
		});

		expect(statuses).toEqual([503]);
		expect(laneActiveTitles(d.client)).toEqual([]);
	});
});
