import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coordinatorFreeEligibility } from "@codemem/core";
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

	it("leave a waiting snapshot page as it was, with its deletions", async () => {
		const d = pairedDevices();
		d.server.store.forget(laneRemember(d.server, "forgotten"));
		laneRemember(d.server, "waiting");

		const { pages, rechecks } = await readWhile(d, "/v1/snapshot", () =>
			CHANGES["the person takes back the pairing"](d.server),
		);

		expect(pages[0]).toContain('"op_type":"delete"');
		expect(rechecks).toEqual([undefined]);
	});
});
