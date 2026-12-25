import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { listMemoryCopies } from "./memory-copies.js";
import { duplicatedCopyKeys } from "./memory-copy-lookups.js";
import { recordCopyRemovedHere } from "./memory-copy-provenance.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { insertTestSession } from "./test-utils.js";

const NOW = "2026-12-25T10:00:00.000Z";
const EARLIER = "2026-12-24T10:00:00.000Z";
const LOCAL = "device-local";
const AUTHOR = "device-author";
const KEY = "memory:key";

let directory: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-memory-copies-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	const options = { runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY } };
	store = new MemoryStore(join(directory, "mem.sqlite"), options);
	recordTestLocalIdentity(store.db, LOCAL);
	store.close();
	store = new MemoryStore(join(directory, "mem.sqlite"), options);
	addSpace("space-home", "Home");
	addSpace("space-work", "Work");
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

/** A Space this device is a member of, until `leave` ends that. */
function addSpace(scopeId: string, label: string): void {
	store.db
		.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type,
				membership_epoch, status, created_at, updated_at)
			VALUES (?, ?, 'user', 'manual', 1, 'active', ?, ?)`)
		.run(scopeId, label, NOW, NOW);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
				updated_at) VALUES (?, ?, 'member', 'active', 1, ?)`)
		.run(scopeId, store.deviceId, NOW);
}

function leave(scopeId: string): void {
	store.db
		.prepare("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ?")
		.run(scopeId);
}

interface Copy {
	key: string;
	title: string;
	origin: string;
	visibility: string;
	active: number;
	deleted_at: string | null;
	updated_at: string;
	metadata: Record<string, unknown>;
}

/** A stored copy, received from another device unless told otherwise. */
function addCopy(scopeId: string | null, copy: Partial<Copy> = {}): number {
	const row = {
		key: KEY,
		title: "Deploy steps",
		origin: AUTHOR,
		visibility: "shared",
		active: 1,
		deleted_at: null,
		updated_at: EARLIER,
		metadata: { clock_device_id: AUTHOR },
		...copy,
	};
	return Number(
		store.db
			.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, active, deleted_at,
					created_at, updated_at, metadata_json, import_key, rev, visibility, scope_id,
					origin_device_id, actor_id)
				VALUES (?, 'discovery', ?, 'Body', ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, 'person-author')`)
			.run(
				insertTestSession(store.db),
				row.title,
				row.active,
				row.deleted_at,
				EARLIER,
				row.updated_at,
				JSON.stringify(row.metadata),
				row.key,
				row.visibility,
				scopeId,
				row.origin,
			).lastInsertRowid,
	);
}

/** Hidden by the latest write, where the other copies are older. */
const inactive = { active: 0, deleted_at: NOW, updated_at: NOW };

/** An op that wrote the copies' current revision. */
function addOp(
	type: string,
	payload: Record<string, unknown> | null,
	scopeId = "space-home",
): void {
	store.db
		.prepare(`INSERT INTO replication_ops(op_id, entity_type, entity_id, op_type, payload_json,
				clock_rev, clock_updated_at, clock_device_id, device_id, created_at, scope_id)
			VALUES (?, 'memory_item', ?, ?, ?, 2, ?, ?, ?, ?, ?)`)
		.run(
			`op-${type}`,
			KEY,
			type,
			payload && JSON.stringify(payload),
			NOW,
			AUTHOR,
			AUTHOR,
			NOW,
			scopeId,
		);
}

const states = () => listMemoryCopies(store).map(({ copies }) => copies.map(({ state }) => state));

describe("the memories stored more than once", () => {
	it("shows each copy with its Space, across Spaces", () => {
		const home = addCopy("space-home");
		const work = addCopy("space-work", { title: "Deploy steps, edited" });
		const unfiled = addCopy("local-default");
		addCopy("space-home", { key: "memory:once" });

		expect(listMemoryCopies(store)).toEqual([
			{
				withheld_from_sending: false,
				copies: [
					{
						id: home,
						title: "Deploy steps",
						state: "live",
						written_here: false,
						space: { id: "space-home", label: "Home" },
					},
					{
						id: work,
						title: "Deploy steps, edited",
						state: "live",
						written_here: false,
						space: { id: "space-work", label: "Work" },
					},
					{
						id: unfiled,
						title: "Deploy steps",
						state: "live",
						written_here: false,
						space: { id: "local-default", label: "Local only" },
					},
				],
			},
		]);
	});

	it("says when sync sends none of the copies because one Space holds two", () => {
		addCopy("space-home");
		addCopy("space-home");

		expect(listMemoryCopies(store).map((memory) => memory.withheld_from_sending)).toEqual([true]);
	});

	it("says it only when sync's own check holds the copies back", () => {
		const unfiled = addCopy(null);
		const filed = addCopy("local-default");
		expect(listMemoryCopies(store)).toMatchObject([
			{ withheld_from_sending: false, copies: [{ id: unfiled }, { id: filed }] },
		]);
		expect(duplicatedCopyKeys(store.db, [{ import_key: KEY }]).size).toBe(0);

		addCopy(null);

		expect(listMemoryCopies(store)).toMatchObject([{ withheld_from_sending: true }]);
		expect(duplicatedCopyKeys(store.db, [{ import_key: KEY }]).size).toBe(1);
	});

	it("tells which copy this device wrote", () => {
		const id = store.remember(insertTestSession(store.db), "discovery", "Mine", "Body");
		const key = String(
			store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck().get(id),
		);
		addCopy("space-home", { key });

		const [memory] = listMemoryCopies(store);

		expect(memory?.copies.map((copy) => [copy.id === id, copy.written_here])).toEqual([
			[true, true],
			[false, false],
		]);
		// Newer keys name the device that created the memory.
		expect(JSON.stringify(memory)).not.toContain(key);
	});

	it("leaves out memories without a key", () => {
		store.db
			.prepare("UPDATE memory_items SET import_key = NULL WHERE id IN (?, ?)")
			.run(addCopy("space-home"), addCopy("space-work"));

		expect(listMemoryCopies(store)).toEqual([]);
	});
});

describe("the state of a copy", () => {
	it("tells an Only me copy from a shared one", () => {
		addCopy("space-home");
		addCopy("local-default", { visibility: "private" });

		expect(states()).toEqual([["live", "only_me"]]);
	});

	it("shows a copy that was forgotten on this device", () => {
		const id = store.remember(insertTestSession(store.db), "discovery", "Mine", "Body");
		const key = store.db.prepare("SELECT import_key FROM memory_items WHERE id = ?").pluck();
		addCopy("space-home", { key: String(key.get(id)) });

		store.forget(id);

		expect(states()).toEqual([["forgotten", "live"]]);
	});

	it("shows a copy its author deleted as forgotten", () => {
		addCopy("space-work");
		addCopy("space-home", inactive);
		addOp("delete", null);

		expect(states()).toEqual([["live", "forgotten"]]);
	});

	it("shows a copy that a move left behind", () => {
		addCopy("space-work");
		addCopy("space-home", inactive);
		addOp("reassign_scope", {
			side: "old",
			old_scope_id: "space-home",
			new_scope_id: "space-secret",
		});

		expect(states()).toEqual([["live", "moved"]]);
		expect(JSON.stringify(listMemoryCopies(store))).not.toContain("space-secret");
	});

	it("shows a copy that was removed from this device only", () => {
		addCopy("space-work");
		const removed = addCopy("legacy-shared-review", inactive);
		store.db.transaction(() => recordCopyRemovedHere(store.db, removed))();

		expect(states()).toEqual([["live", "removed_here"]]);
	});

	it.each([
		["nothing shows why it is inactive", inactive],
		["a cleanup hid it", { active: 0, deleted_at: null, updated_at: NOW }],
	])("claims nothing more than inactive when %s", (_reason, change) => {
		addCopy("space-work");
		addCopy("space-home", change);

		expect(states()).toEqual([["live", "inactive"]]);
	});
});

describe("copies this device may not read", () => {
	it("leaves out a memory with only one readable copy", () => {
		addCopy("space-home");
		addCopy("space-work");
		leave("space-work");

		expect(listMemoryCopies(store)).toEqual([]);
	});

	it.each([
		["in another Space", "space-work"],
		["in a Space this device never knew", "space-unknown"],
	])("answers as if a third copy %s did not exist", (_where, hiddenSpace) => {
		addCopy("space-home");
		addCopy("local-default");
		leave("space-work");
		const before = listMemoryCopies(store);

		addCopy(hiddenSpace);
		addCopy(hiddenSpace);

		expect(before).toHaveLength(1);
		expect(listMemoryCopies(store)).toEqual(before);
	});

	const HISTORIES: Array<[string, string, Record<string, unknown> | null]> = [
		["forgotten", "delete", null],
		["moved", "reassign_scope", { side: "old", new_scope_id: "space-secret" }],
	];

	it.each(HISTORIES)(
		"still shows a copy as %s when a hidden copy changed at the same time",
		(state, type, payload) => {
			addCopy("local-default");
			addCopy("space-home", inactive);
			addOp(type, payload);
			expect(states()).toEqual([["live", state]]);

			addCopy("space-unknown", { updated_at: NOW });

			expect(states()).toEqual([["live", state]]);
		},
	);

	// Reading compares Space IDs exactly, so an ID with a space after it is another Space.
	const hiddenHistories = HISTORIES.flatMap((history) =>
		["space-unknown", "space-home "].map((hiddenSpace) => [...history, hiddenSpace] as const),
	);

	it.each(hiddenHistories)(
		"does not show a copy as %s because a hidden copy was (%s %o in '%s')",
		(_state, type, payload, hiddenSpace) => {
			addCopy("local-default");
			addCopy("space-home", inactive);
			const before = listMemoryCopies(store);
			expect(states()).toEqual([["live", "inactive"]]);

			addCopy(hiddenSpace, inactive);
			addOp(type, payload, hiddenSpace);

			expect(listMemoryCopies(store)).toEqual(before);
		},
	);

	it("does not name the Space of a copy it may read but whose Space it left", () => {
		addCopy("space-home");
		// This device's own memories stay readable in a manual Space it left.
		addCopy("space-work", { origin: store.deviceId });
		addCopy("space-work", { origin: store.deviceId });
		addSpace("space-home ", "Padded");
		addCopy("space-home ", { origin: store.deviceId });
		leave("space-work");
		leave("space-home ");

		const [memory] = listMemoryCopies(store);

		expect(memory?.copies.map((copy) => copy.space)).toEqual([
			{ id: "space-home", label: "Home" },
			null,
			null,
			null,
		]);
		expect(memory?.withheld_from_sending).toBe(false);
		expect(JSON.stringify(memory)).not.toMatch(/space-work|Work|Padded|space-home /);
	});
});
