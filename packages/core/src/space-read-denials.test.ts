import { copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { hiddenMemoryReport } from "./hidden-memories.js";
import { createMemoryReadHandle } from "./memory-reads.js";
import { refreshTestScopeRows } from "./scope-membership-cache-test-fixtures.js";
import { search } from "./search.js";
import { stillReadable } from "./source-tokens.js";
import { MemoryStore } from "./store.js";
import { type MixedScopeFixture, seedMixedScopeFixture } from "./test-utils.js";

/*
 * No code writes a denial yet, so these tests plant one. Two Spaces of one group are readable
 * before that: `authorized`, and `other`, which the fixture seeds without a membership.
 */

let dir: string;
let store: MemoryStore;
let fixture: MixedScopeFixture;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-space-denials-"));
	vi.stubEnv("CODEMEM_CONFIG", join(dir, "config.json"));
	store = await openSeededStore("mem.sqlite");
	fixture = seeded.get(store) as MixedScopeFixture;
});

afterEach(() => {
	for (const opened of seeded.keys()) opened.close();
	seeded.clear();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

const seeded = new Map<MemoryStore, MixedScopeFixture | null>();

function openStore(name: string): MemoryStore {
	const opened = new MemoryStore(join(dir, name), { keysDir: join(dir, "keys") });
	vi.spyOn(opened, "scopeResolutionDeviceContext").mockReturnValue({
		expectedPublicKey: CANONICAL_PUBLIC_KEY,
	});
	seeded.set(opened, null);
	return opened;
}

async function openSeededStore(name: string): Promise<MemoryStore> {
	const opened = openStore(name);
	const spaces = seedMixedScopeFixture(opened.db, opened.deviceId);
	opened.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				coordinator_id, group_id, updated_at)
			VALUES (?, ?, 'member', 'active', 0, 'fixture-coordinator', 'fixture-group', '2026-04-01')`)
		.run(spaces.unauthorizedScopeId, opened.deviceId);
	await refreshTestScopeRows(opened.db, { [opened.deviceId]: CANONICAL_PUBLIC_KEY });
	seeded.set(opened, spaces);
	return opened;
}

interface Denial {
	coordinator: string;
	group: string;
	device: string;
	key: string;
	space: string;
	reason: string;
}

function deny(changes: Partial<Denial> = {}, db = store.db) {
	const denial: Denial = {
		coordinator: "fixture-coordinator",
		group: "fixture-group",
		device: store.deviceId,
		key: EXPECTED_KEY_ID,
		space: "",
		reason: "device_removed",
		...changes,
	};
	db.prepare(`INSERT INTO space_read_denials(coordinator_id, group_id, device_id, key_id, scope_id,
			reason, denied_at) VALUES (@coordinator, @group, @device, @key, @space, @reason, '2026-04-02')`).run(
		denial,
	);
}

/** What each way to read shows: the store, a worker's read handle, search and delivery. */
function shownIds(): number[] {
	const handle = createMemoryReadHandle(store.db, {
		actorId: store.actorId,
		deviceId: store.deviceId,
		expectedPublicKey: CANONICAL_PUBLIC_KEY,
	});
	const ways = [
		fixture.allIds.filter((id) => store.get(id) !== null),
		fixture.allIds.filter((id) => handle.get(id) !== null),
		store.recent(50).map(({ id }) => id),
		search(store, fixture.query, 50).map(({ id }) => id),
		[...store.deliverableMemoryIds(fixture.allIds)],
	].map((ids) => ids.sort((a, b) => a - b));
	for (const ids of ways) expect(ids).toEqual(ways[0]);
	return ways[0] ?? [];
}

describe("a stored denial", () => {
	it("isn't there in a new store, which shows every Space it has access to", () => {
		expect(store.db.prepare("SELECT COUNT(*) FROM space_read_denials").pluck().get()).toBe(0);
		expect(shownIds()).toEqual(fixture.allIds);
		expect(hiddenMemoryReport(store)).toEqual({ hidden: [], unclear: [] });
	});

	it("of the group hides the received copies of all its Spaces", () => {
		deny();
		expect(shownIds()).toEqual([fixture.personalId]);
		expect(store.visibleScopeIds()).not.toContain(fixture.authorizedScopeId);
	});

	it("of one Space leaves the other Spaces of the group readable", () => {
		deny({ space: fixture.authorizedScopeId, reason: "not_member" });
		expect(shownIds()).toEqual([fixture.personalId, fixture.unauthorizedId]);
	});

	it.each([
		["another coordinator", { coordinator: "another-coordinator" }],
		["another group", { group: "another-group" }],
		["another device", { device: "another-device" }],
		["another key", { key: "0".repeat(64) }],
		["a Space that isn't here", { space: "another-space" }],
		["a group in other letter case", { group: "FIXTURE-GROUP" }],
		["a coordinator with a space around it", { coordinator: " fixture-coordinator " }],
		["a blank Space that isn't empty", { space: " " }],
	])("for %s hides nothing", (_case, changes) => {
		deny(changes);
		expect(shownIds()).toEqual(fixture.allIds);
	});

	it("can't exist in a store without the table, which shows what it showed before", () => {
		store.db.exec("DROP TABLE space_read_denials");
		expect(shownIds()).toEqual(fixture.allIds);
	});

	it("leaves memories without a coordinator's Space readable", () => {
		store.db
			.prepare("UPDATE memory_items SET scope_id = NULL WHERE id = ?")
			.run(fixture.personalId);
		store.db
			.prepare("UPDATE replication_scopes SET authority_type = 'manual' WHERE scope_id = ?")
			.run(fixture.unauthorizedScopeId);
		deny();
		expect(shownIds()).toEqual([fixture.personalId, fixture.unauthorizedId]);
	});

	it("leaves the cached memberships and their proofs as they were", () => {
		const cached = () =>
			["scope_memberships", "replication_scopes", "scope_membership_authorization_evidence"].map(
				(table) => store.db.prepare(`SELECT * FROM ${table}`).all(),
			);
		const before = cached();
		deny();
		shownIds();
		expect(cached()).toEqual(before);
	});
});

describe("the report of hidden memories", () => {
	it("counts them by Space with the reason, the group's before the Space's", () => {
		deny({ space: fixture.authorizedScopeId, reason: "not_member" });
		deny({ reason: "device_disabled" });
		expect(hiddenMemoryReport(store)).toEqual({
			hidden: [
				{ space_id: fixture.authorizedScopeId, memories: 1, reason: "device_disabled" },
				{ space_id: fixture.unauthorizedScopeId, memories: 1, reason: "device_disabled" },
			].sort((a, b) => a.space_id.localeCompare(b.space_id)),
			unclear: [],
		});
	});

	it("also counts a Space without access, but no forgotten memory", () => {
		store.db
			.prepare("DELETE FROM scope_membership_authorization_evidence WHERE scope_id = ?")
			.run(fixture.authorizedScopeId);
		const hidden = { space_id: fixture.authorizedScopeId, memories: 1, reason: "no_access" };
		expect(hiddenMemoryReport(store).hidden).toEqual([hidden]);
		store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(fixture.authorizedId);
		expect(hiddenMemoryReport(store).hidden).toEqual([]);
	});

	it("names a Space that a denial of another coordinator may be meant for", () => {
		deny({ coordinator: "another-coordinator", space: fixture.authorizedScopeId });
		expect(hiddenMemoryReport(store)).toEqual({
			hidden: [],
			unclear: [{ space_id: fixture.authorizedScopeId, memories: 1 }],
		});
	});
});

/** Runs `change` right after the store has looked up which Spaces are readable. */
function onceAccessWasRead(change: () => void) {
	const read = store.ownershipFilterContext.bind(store);
	vi.spyOn(store, "ownershipFilterContext").mockImplementationOnce(() => {
		const context = read();
		change();
		return context;
	});
}

describe("the report of hidden memories, while another process writes", () => {
	it("takes counts and reasons from the same moment", () => {
		deny();
		const before = hiddenMemoryReport(store);
		const other = openStore("mem.sqlite");
		onceAccessWasRead(() => other.db.prepare("DELETE FROM space_read_denials").run());
		expect(hiddenMemoryReport(store)).toEqual(before);
		expect(hiddenMemoryReport(store).hidden).toEqual([]);
	});
});

it("reports memories whose Space ID is blank by their count alone", () => {
	store.db.prepare("UPDATE memory_items SET scope_id = '' WHERE id = ?").run(fixture.personalId);
	const [first, second] = [fixture.authorizedId, fixture.unauthorizedId];
	store.db.prepare("UPDATE memory_items SET scope_id = '  ' WHERE id = ?").run(first);
	store.db.prepare("UPDATE memory_items SET scope_id = NULL WHERE id = ?").run(second);
	const readable = new Set(shownIds());
	const { hidden, unclear } = hiddenMemoryReport(store);
	expect(unclear).toEqual([]);
	expect(hidden.every(({ space_id, reason }) => !space_id.trim() && reason === "no_access")).toBe(
		true,
	);
	expect(hidden.reduce((sum, { memories }) => sum + memories, 0)).toBe(
		fixture.allIds.filter((id) => !readable.has(id)).length,
	);
});

const tokenOf = (id: number, from = store) => from.sourceTokens([id]).get(id) as string;

describe("a source token", () => {
	it("holds while its memory is unchanged, and is the same each time", () => {
		const token = tokenOf(fixture.authorizedId);
		expect(tokenOf(fixture.authorizedId)).toBe(token);
		expect(store.stillReadable([token, token])).toEqual(new Set([token]));
	});

	it.each([
		[
			"its text changed without a new revision",
			"UPDATE memory_items SET body_text = 'x' WHERE id = ?",
		],
		["its revision changed", "UPDATE memory_items SET rev = rev + 1 WHERE id = ?"],
		[
			"it moved to another Space",
			"UPDATE memory_items SET scope_id = 'local-default' WHERE id = ?",
		],
		["it was forgotten", "UPDATE memory_items SET active = 0 WHERE id = ?"],
		["it was removed", "DELETE FROM memory_items WHERE id = ?"],
	])("no longer holds after %s", (_case, change) => {
		const token = tokenOf(fixture.authorizedId);
		const other = tokenOf(fixture.personalId);
		store.db.prepare(change).run(fixture.authorizedId);
		expect(store.stillReadable([token, other])).toEqual(new Set([other]));
	});

	it("no longer holds under a denial, and holds again after it is lifted", () => {
		const token = tokenOf(fixture.authorizedId);
		deny();
		expect(store.stillReadable([token])).toEqual(new Set());
		expect(store.sourceTokens([fixture.authorizedId])).toEqual(new Map());
		store.db.prepare("DELETE FROM space_read_denials").run();
		expect(store.stillReadable([token])).toEqual(new Set([token]));
	});
});

describe("a source token, in another store or for another reader", () => {
	it("doesn't hold in another store with the same row", async () => {
		const token = tokenOf(fixture.authorizedId);
		const another = await openSeededStore("another.sqlite");
		expect(another.get(fixture.authorizedId)).toEqual(store.get(fixture.authorizedId));
		expect(another.stillReadable([token])).toEqual(new Set());
		store.db.prepare("UPDATE store_identity SET store_id = 'another-store'").run();
		expect(store.stillReadable([token])).toEqual(new Set());
	});

	it("doesn't hold in a copy of the store's file", () => {
		// Opening a store fills in a missing Project name, which would change the row by itself.
		store.db.prepare("UPDATE memory_items SET project = 'mixed-domain-fixture'").run();
		const token = tokenOf(fixture.authorizedId);
		store.db.pragma("wal_checkpoint(TRUNCATE)");
		copyFileSync(join(dir, "mem.sqlite"), join(dir, "copy.sqlite"));
		const copy = openStore("copy.sqlite");
		expect(copy.get(fixture.authorizedId)).toEqual(store.get(fixture.authorizedId));
		expect(copy.stillReadable([token])).toEqual(new Set());
	});

	it("can't be made or checked once the store's file is gone", () => {
		const token = tokenOf(fixture.authorizedId);
		renameSync(join(dir, "mem.sqlite"), join(dir, "moved.sqlite"));
		expect(store.stillReadable([token])).toEqual(new Set());
		renameSync(join(dir, "moved.sqlite"), join(dir, "mem.sqlite"));
		expect(store.stillReadable([token])).toEqual(new Set([token]));
	});

	it("doesn't hold once another file is at the store's path, in the old and a new connection", () => {
		store.db.prepare("UPDATE memory_items SET project = 'mixed-domain-fixture'").run();
		const token = tokenOf(fixture.authorizedId);
		store.db.pragma("wal_checkpoint(TRUNCATE)");
		copyFileSync(join(dir, "mem.sqlite"), join(dir, "backup.sqlite"));
		renameSync(join(dir, "backup.sqlite"), join(dir, "mem.sqlite"));
		expect(store.get(fixture.authorizedId)).not.toBeNull();
		expect(store.stillReadable([token])).toEqual(new Set());
		rmSync(join(dir, "mem.sqlite-wal"));
		rmSync(join(dir, "mem.sqlite-shm"));
		const reopened = openStore("mem.sqlite");
		expect(reopened.get(fixture.authorizedId)).toEqual(store.get(fixture.authorizedId));
		expect(reopened.stillReadable([token])).toEqual(new Set());
	});

	it("doesn't hold after this device switched to another Identity, also after it switched back", () => {
		const token = tokenOf(fixture.personalId);
		const switchTo = (generation: number, actorId: string) =>
			store.db
				.prepare("INSERT OR REPLACE INTO local_identity_generation VALUES (1, ?, ?)")
				.run(generation, actorId);
		store.db.exec(`CREATE TABLE IF NOT EXISTS local_identity_generation (
			id INTEGER PRIMARY KEY, generation INTEGER, actor_id TEXT)`);
		switchTo(1, "another-person");
		expect(store.stillReadable([token])).toEqual(new Set());
		expect(store.sourceTokens([fixture.personalId])).toEqual(new Map());
		switchTo(2, store.actorId);
		expect(store.stillReadable([token])).toEqual(new Set());
		expect(store.stillReadable([tokenOf(fixture.personalId)]).size).toBe(1);
	});

	it("never stands for a version that was written after access ended", () => {
		const other = openStore("mem.sqlite");
		onceAccessWasRead(() => {
			deny({}, other.db);
			other.db.prepare("UPDATE memory_items SET body_text = 'later'").run();
		});
		const token = tokenOf(fixture.authorizedId);
		other.db.prepare("DELETE FROM space_read_denials").run();
		expect(store.stillReadable([token])).toEqual(new Set());
	});

	it("doesn't hold once the store is closed", () => {
		const token = tokenOf(fixture.authorizedId);
		store.close();
		expect(store.stillReadable([token])).toEqual(new Set());
	});

	it.each(["actorId", "deviceId"])("doesn't hold for a reader with another %s", (field) => {
		const reader = {
			db: store.db,
			actorId: store.actorId,
			deviceId: store.deviceId,
			ownershipFilterContext: () => store.ownershipFilterContext(),
			databaseFile: () => store.databaseFile(),
		};
		const token = tokenOf(fixture.authorizedId);
		expect(stillReadable(reader, [token]).size).toBe(1);
		expect(stillReadable({ ...reader, [field]: "someone-else" }, [token]).size).toBe(0);
	});

	it.each(["", "x", "1", "-1.abc", `1.${"0".repeat(64)}`, `9999999999999999.${"0".repeat(64)}`])(
		"that is malformed or made up doesn't hold: %j",
		(token) => {
			expect(store.stillReadable([token])).toEqual(new Set());
		},
	);
});
