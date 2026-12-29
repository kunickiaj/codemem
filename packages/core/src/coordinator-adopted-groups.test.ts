import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	readCoordinatorGroupAccess,
	readCoordinatorRefusesJobEndings,
	readGroupAccessForInvitations,
} from "./coordinator-actions.js";
import {
	isAdoptedCoordinatorGroup,
	rememberAdoptedCoordinatorGroup,
} from "./coordinator-adopted-groups.js";
import { SCHEMA_MIGRATIONS } from "./schema-migrations.js";

const url = "https://coordinator.example";
const group = { coordinatorUrl: url, groupId: "group" };
const ask = { ...group, adminSecret: "secret" };
let db: Database.Database;

beforeEach(() => {
	db = new Database(":memory:");
	SCHEMA_MIGRATIONS.find((step) => step.name === "adopted_coordinator_groups")?.up(db);
});
afterEach(() => {
	db.close();
	vi.unstubAllGlobals();
});

const answers = (body: object, status = 200) => {
	const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
	vi.stubGlobal("fetch", fetch);
	return fetch;
};

const NOTHING_TO_GO_BY = [
	["no state", () => answers({ items: [] })],
	["a state it doesn't know", () => answers({ items: [], group_access: "closed" })],
	["an error", () => answers({ error: "unauthorized", group_access: "adopted" }, 401)],
	["no answer", () => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unreachable")))],
] as const;

describe("readCoordinatorGroupAccess", () => {
	it.each(["open", "frozen"] as const)("returns %s and keeps no record", async (state) => {
		const fetch = answers({ items: [], group_access: state });

		expect(await readCoordinatorGroupAccess(db, ask)).toBe(state);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			`${url}/v1/admin/groups/group/scopes`,
			expect.objectContaining({ method: "GET" }),
		);
		expect(isAdoptedCoordinatorGroup(db, group)).toBe(false);
	});

	it.each(NOTHING_TO_GO_BY)("returns null for %s", async (_name, coordinator) => {
		coordinator();

		expect(await readCoordinatorGroupAccess(db, ask)).toBeNull();
		expect(isAdoptedCoordinatorGroup(db, group)).toBe(false);
	});

	it.each([
		["open", () => answers({ items: [], group_access: "open" })],
		["frozen", () => answers({ items: [], group_access: "frozen" })],
		...NOTHING_TO_GO_BY,
	] as const)("stays adopted after seeing it, whatever comes next: %s", async (_name, later) => {
		answers({ items: [], group_access: "adopted" });
		expect(await readCoordinatorGroupAccess(db, ask)).toBe("adopted");

		later();

		expect(await readCoordinatorGroupAccess(db, ask)).toBe("adopted");
	});
});

describe("readGroupAccessForInvitations", () => {
	it.each([
		["open", { items: [], group_access: "open" }, 200, "open"],
		["frozen", { items: [], group_access: "frozen" }, 200, "frozen"],
		["adopted", { items: [], group_access: "adopted" }, 200, "adopted"],
		["an older coordinator, without a state", { items: [] }, 200, "open"],
		["an older coordinator with a Space", { items: [{ scope_id: "space" }] }, 200, "open"],
		["a state it doesn't know", { items: [], group_access: "closed" }, 200, null],
		[
			"a coordinator that couldn't read the state",
			{ items: [], refuses_job_endings: true },
			200,
			null,
		],
		["an empty state", { items: [], group_access: null }, 200, null],
		["an answer without the list", {}, 200, null],
		["a list with an entry that isn't a Space", { items: [null] }, 200, null],
		["a list with a Space without an ID", { items: [{ label: "Space" }] }, 200, null],
		["an error", { items: [] }, 500, null],
	] as const)("reads %s", async (_name, body, status, state) => {
		answers(body, status);

		expect(await readGroupAccessForInvitations(db, ask)).toBe(state);
		expect(isAdoptedCoordinatorGroup(db, group)).toBe(state === "adopted");
	});

	it("stays adopted when an older coordinator answers later", async () => {
		rememberAdoptedCoordinatorGroup(db, group);
		answers({ items: [] });

		expect(await readGroupAccessForInvitations(db, ask)).toBe("adopted");
	});
});

describe("reads that overlap", () => {
	it.each([
		["an older open answer", { items: [], group_access: "open" }],
		["no answer", null],
	])("says adopted for a read that ends with %s after another saw it", async (_name, late) => {
		let finish = () => {};
		const waiting = new Promise<void>((resolve) => {
			finish = resolve;
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				await waiting;
				if (!late) throw new Error("unreachable");
				return new Response(JSON.stringify(late));
			}),
		);
		const slow = readCoordinatorGroupAccess(db, ask);
		answers({ items: [], group_access: "adopted" });
		expect(await readCoordinatorGroupAccess(db, ask)).toBe("adopted");

		finish();

		expect(await slow).toBe("adopted");
	});
});

describe("the coordinator address", () => {
	it.each([
		`${url}?tenant=a`,
		`${url}#part`,
		`${url}/?`,
		"ftp://coordinator.example",
		"https://user:secret@coordinator.example",
		"",
	])("asks nothing and records nothing for %s", async (coordinatorUrl) => {
		const fetch = answers({ items: [], group_access: "adopted" });

		expect(await readCoordinatorGroupAccess(db, { ...ask, coordinatorUrl })).toBeNull();
		expect(fetch).not.toHaveBeenCalled();
		expect(db.prepare("SELECT COUNT(*) FROM adopted_coordinator_groups").pluck().get()).toBe(0);
	});

	it("keeps a path in front of the route", async () => {
		const fetch = answers({ items: [], group_access: "open" });

		await readCoordinatorGroupAccess(db, { ...ask, coordinatorUrl: `${url}/codemem/` });

		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			`${url}/codemem/v1/admin/groups/group/scopes`,
			expect.anything(),
		);
	});
});

describe("the record of adopted groups", () => {
	it("is one per coordinator and group, however the address is written", () => {
		rememberAdoptedCoordinatorGroup(db, group);
		rememberAdoptedCoordinatorGroup(db, {
			coordinatorUrl: "HTTPS://Coordinator.Example/",
			groupId: " group ",
		});

		expect(db.prepare("SELECT COUNT(*) FROM adopted_coordinator_groups").pluck().get()).toBe(1);
		expect(isAdoptedCoordinatorGroup(db, { ...group, groupId: "other" })).toBe(false);
		expect(
			isAdoptedCoordinatorGroup(db, { ...group, coordinatorUrl: "https://other.example" }),
		).toBe(false);
	});
});

describe("whether a coordinator refuses the job's endings", () => {
	const read = (coordinatorUrl = group.coordinatorUrl) =>
		readCoordinatorRefusesJobEndings({
			coordinatorUrl,
			adminSecret: "secret",
			groupId: group.groupId,
		});

	it("says yes for a coordinator that reports it", async () => {
		answers({ items: [], group_access: "open", refuses_job_endings: true });

		expect(await read()).toBe(true);
	});

	it.each([
		["a coordinator that doesn't report it", () => answers({ items: [], group_access: "open" })],
		["a value of another type", () => answers({ items: [], refuses_job_endings: "true" })],
		["a refused request", () => answers({ error: "no", refuses_job_endings: true }, 401)],
	])("says no for %s", async (_name, respond) => {
		respond();

		expect(await read()).toBe(false);
	});

	it("sends nothing to an address with a query", async () => {
		const fetch = answers({ items: [], refuses_job_endings: true });

		expect(await read(`${group.coordinatorUrl}?a=1`)).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});
});
