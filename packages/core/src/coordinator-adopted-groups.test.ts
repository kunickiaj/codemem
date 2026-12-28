import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCoordinatorGroupAccess } from "./coordinator-actions.js";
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
