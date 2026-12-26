import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type AuthorFixture,
	newId,
	OLD_ID,
	openAuthorStore,
} from "./memory-author-test-fixtures.js";
import { type RefusedChange, recordRefusedChanges } from "./refused-memory-text.js";
import type { MemoryStore } from "./store.js";

const SPACE = "shared-space";
const NOW = new Date("2026-12-26T12:00:00.000Z");

let fixture: AuthorFixture;
let store: MemoryStore;

beforeEach(() => {
	vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
	fixture = openAuthorStore();
	store = fixture.store;
	knowSpace(SPACE);
});

afterEach(() => {
	fixture.close();
	vi.useRealTimers();
});

function knowSpace(scopeId: string): void {
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, status,
				created_at, updated_at)
			VALUES (?, ?, 'team', 'coordinator', 'active', '2026-01-01', '2026-01-01')`)
		.run(scopeId, scopeId);
}

const change = (changes: Record<string, unknown> = {}): RefusedChange => ({
	entity_id: newId("laptop"),
	scope_id: SPACE,
	clock_rev: 4,
	clock_updated_at: "2026-12-20T00:00:00.000Z",
	clock_device_id: "mia",
	...changes,
});

function refuse(changes: RefusedChange[], peer = "mia"): number {
	const refusals = changes.map((each) => ({ change: each, reason: "not_from_creator" as const }));
	return store.db.transaction(() => recordRefusedChanges(store.db, peer, refusals))();
}

const rows = () =>
	store.db
		.prepare(`SELECT peer_device_id AS peer, scope_id AS space, entity_id AS id, clock_rev AS rev,
				reason, refusals FROM refused_memory_text WHERE entity_id <> ''
			ORDER BY peer, space, id, rev`)
		.all();

const totals = () =>
	store.db
		.prepare(`SELECT peer_device_id AS peer, scope_id AS space, refusals FROM refused_memory_text
			WHERE entity_id = '' ORDER BY peer, space`)
		.all();

it("keeps one row per version, and counts every refusal", () => {
	refuse([change(), change({ clock_rev: 5 })]);
	refuse([change()]);

	const row = { peer: "mia", space: SPACE, id: newId("laptop"), reason: "not_from_creator" };
	expect(rows()).toEqual([
		{ ...row, rev: 4, refusals: 2 },
		{ ...row, rev: 5, refusals: 1 },
	]);
	expect(totals()).toEqual([{ peer: "mia", space: SPACE, refusals: 3 }]);
});

it("counts each device and each Space apart", () => {
	knowSpace("second-space");
	refuse([change(), change({ scope_id: "second-space" })]);
	refuse([change()], "phone");

	expect(totals()).toEqual([
		{ peer: "mia", space: "second-space", refusals: 1 },
		{ peer: "mia", space: SPACE, refusals: 1 },
		{ peer: "phone", space: SPACE, refusals: 1 },
	]);
});

it("keeps the newest 200 versions, and the total stays exact", () => {
	refuse([change({ clock_rev: 1 })]);
	vi.setSystemTime(NOW.getTime() + 1_000);
	refuse(Array.from({ length: 200 }, (_, index) => change({ clock_rev: index + 2 })));

	expect(rows()).toHaveLength(200);
	expect(rows()).not.toContainEqual(expect.objectContaining({ rev: 1 }));
	expect(totals()).toEqual([{ peer: "mia", space: SPACE, refusals: 201 }]);
});

it("drops versions after 30 days, and the total stays exact", () => {
	refuse([change({ clock_rev: 1 })]);
	vi.setSystemTime(NOW.getTime() + 31 * 86_400_000);
	refuse([change({ clock_rev: 2 })]);

	expect(rows()).toEqual([expect.objectContaining({ rev: 2 })]);
	expect(totals()).toEqual([{ peer: "mia", space: SPACE, refusals: 2 }]);
});

it("drops them for every device and Space, also where nothing was refused since", () => {
	knowSpace("second-space");
	refuse([change({ scope_id: "second-space" })]);
	refuse([change()], "phone");
	vi.setSystemTime(NOW.getTime() + 31 * 86_400_000);
	refuse([change({ clock_rev: 2 })]);

	expect(rows()).toEqual([expect.objectContaining({ peer: "mia", space: SPACE, rev: 2 })]);
	expect(totals()).toHaveLength(3);
});

it("tells how many versions it hadn't recorded yet", () => {
	expect(refuse([change(), change({ clock_rev: 5 }), change()])).toBe(2);
	expect(refuse([change(), change({ clock_rev: 6 })])).toBe(1);
	expect(refuse([change({ entity_id: "" })])).toBe(0);
});

it("files changes for Spaces this device doesn't know under one empty Space", () => {
	const invented = Array.from({ length: 300 }, (_, index) =>
		change({ scope_id: `invented-${index}`, clock_rev: index + 1 }),
	);
	refuse([...invented, change({ scope_id: null }), change({ scope_id: { a: 1 } })]);

	expect(rows()).toHaveLength(200);
	expect(totals()).toEqual([{ peer: "mia", space: "", refusals: 302 }]);
});

it("keeps the Space of this device's local memories", () => {
	refuse([change({ scope_id: "local-default", entity_id: OLD_ID })]);
	expect(totals()).toEqual([{ peer: "mia", space: "local-default", refusals: 1 }]);
});

it.each([
	["an empty ID", { entity_id: "" }],
	["an ID that isn't text", { entity_id: { a: 1 } }],
	["a very long ID", { entity_id: "x".repeat(2_000) }],
	["a version that isn't a whole number", { clock_rev: 1.5 }],
	["a version that isn't a number", { clock_rev: "four" }],
	["a time that isn't text", { clock_updated_at: 7 }],
	["a writer that isn't text", { clock_device_id: ["mia"] }],
])("only counts a change with %s", (_, changes) => {
	refuse([change(changes)]);
	expect(rows()).toEqual([]);
	expect(totals()).toEqual([{ peer: "mia", space: SPACE, refusals: 1 }]);
});

it("writes nothing without a refusal, and nothing outside a transaction", () => {
	refuse([]);
	expect(totals()).toEqual([]);
	expect(() => recordRefusedChanges(store.db, "mia", [])).toThrow(
		"memory_author_transaction_required",
	);
});

it("is undone with the transaction it belongs to", () => {
	const failing = store.db.transaction(() => {
		recordRefusedChanges(store.db, "mia", [{ change: change(), reason: "unreadable" }]);
		throw new Error("apply failed");
	});
	expect(failing).toThrow("apply failed");
	expect(totals()).toEqual([]);
});
