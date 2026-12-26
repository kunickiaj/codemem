import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { idFrom, refusals, TOM } from "../../core/src/memory-author-check-test-fixtures.js";
import {
	laneDevice,
	laneExchange,
	lanePair,
	laneRemember,
	laneSetup,
	laneTeardown,
} from "./coordinator-free-lane-test-fixtures.js";

vi.mock("../../core/src/memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

beforeEach(laneSetup);
afterEach(laneTeardown);

it("goes on past a refused memory in both directions of a sync without a coordinator", async () => {
	const server = laneDevice("server");
	const client = laneDevice("client");
	lanePair(server, client);
	for (const device of [server, client]) {
		laneRemember(device, "from somebody else", {
			importKey: idFrom(TOM, device === server ? 1 : 2),
		});
		laneRemember(device, `from the ${device.name}`);
	}
	for (const _pass of [1, 2])
		expect(await laneExchange(server, client)).toMatchObject({ ok: true });
	const titles = (device: typeof server) =>
		device.store.db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all();
	const both = ["from somebody else", "from the client", "from the server"];
	expect(titles(server)).toEqual(both);
	expect(titles(client)).toEqual(both);
	expect(refusals(server.store.db)).toMatchObject([{ peer: client.deviceId, id: idFrom(TOM, 2) }]);
	expect(refusals(client.store.db)).toMatchObject([{ peer: server.deviceId, id: idFrom(TOM, 1) }]);
});
