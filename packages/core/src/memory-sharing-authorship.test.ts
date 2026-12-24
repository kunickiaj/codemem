import { renameSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { exportMemories, importMemories } from "./export-import.js";
import { enrollFixtureSigningKey } from "./managed-scope-test-fixtures.js";
import { useLocalCaptureFixture } from "./memory-local-capture-test-fixtures.js";
import {
	METHODS,
	perMethod,
	SHARING_REFUSAL,
	storedState,
} from "./memory-sharing-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { setSyncDaemonPhase } from "./sync-daemon.js";

const { fixture, remember, restrict, row, binding, enroll } = useLocalCaptureFixture();

type Visibility = "private" | "shared";

function set(id: number, columns: Record<string, unknown>): void {
	const assignments = Object.keys(columns).map((column) => `${column} = ?`);
	fixture.store.db
		.prepare(`UPDATE memory_items SET ${assignments.join(", ")} WHERE id = ?`)
		.run(...Object.values(columns), id);
}

/** A memory captured here whose record of that is gone, as before copies had one. */
function legacy(visibility: Visibility, columns: Record<string, unknown> = {}): number {
	const id = remember("Older memory", { visibility });
	fixture.store.db.prepare("DELETE FROM memory_copy_creations").run();
	if (Object.keys(columns).length > 0) set(id, columns);
	return id;
}

/** Takes this device's signing key away and returns how to put it back. */
function hideKey(): () => void {
	const key = join(fixture.keysDir, "device.key");
	renameSync(key, `${key}.missing`);
	return () => renameSync(`${key}.missing`, key);
}

function reopen(keysDir = fixture.keysDir): void {
	fixture.store.close();
	fixture.store = new MemoryStore(join(fixture.dir, "memory.sqlite"), { keysDir });
}

function imported(visibility: Visibility): number {
	const { db, dbPath } = fixture.store;
	const original = remember("Imported memory", { visibility });
	const file = exportMemories({ dbPath, keysDir: fixture.keysDir, allProjects: true });
	db.prepare("DELETE FROM memory_items WHERE id = ?").run(original);
	importMemories(file, { dbPath });
	return db.prepare("SELECT id FROM memory_items").pluck().get() as number;
}

const unproven: Record<string, (visibility: Visibility) => number> = {
	"an older memory": (visibility) => legacy(visibility),
	"an older memory with a blank origin": (visibility) =>
		legacy(visibility, { origin_device_id: "" }),
	"an older memory with a local origin": (visibility) =>
		legacy(visibility, { origin_device_id: "local" }),
	"a memory under an older import key": (visibility) =>
		remember("Older key", { visibility, import_key: "historical-uuid" }),
	"an import of this device's own export": imported,
};

describe("a copy this device can't show it created", () => {
	it.each(perMethod(unproven))("$method can't share $name", ({ value: create, method }) => {
		enroll();
		const id = create("private");
		const before = storedState(fixture.store);

		expect(() => fixture.store[method](id, "shared")).toThrow(SHARING_REFUSAL);

		expect(storedState(fixture.store)).toEqual(before);
	});

	it.each(perMethod(unproven))("$method leaves $name shared, then private", (example) => {
		const { value: create, method } = example;
		enroll();
		const id = create("shared");
		const before = storedState(fixture.store);

		expect(fixture.store[method](id, "shared")).toEqual(fixture.store.get(id));
		expect(storedState(fixture.store)).toEqual(before);

		expect(fixture.store[method](id, "private").visibility).toBe("private");
		expect(() => fixture.store[method](id, "shared")).toThrow(SHARING_REFUSAL);
		expect(fixture.store.forgetForUser(id)).toBe(true);
	});

	it.each([
		["workspace kind", { workspace_kind: "personal" }],
		["workspace id", { workspace_kind: null, workspace_id: "personal:someone" }],
		["metadata", { workspace_kind: null, metadata_json: '{"workspace_kind":"personal"}' }],
	])("can't leave a personal workspace named in its %s", (_field, columns) => {
		enroll();
		const id = legacy("shared", columns);
		const before = storedState(fixture.store);

		expect(() => fixture.store.updateMemoryVisibilityForUser(id, "shared")).toThrow(
			SHARING_REFUSAL,
		);

		expect(storedState(fixture.store)).toEqual(before);
		// Its visibility still says shared, so Only me has something to change.
		expect(fixture.store.updateMemoryVisibilityForUser(id, "private").visibility).toBe("private");
	});

	it("keeps a legacy copy without a visibility as it is", () => {
		enroll();
		const id = legacy("shared", { visibility: null, workspace_kind: null, metadata_json: "{}" });
		const before = storedState(fixture.store);

		expect(fixture.store.updateMemoryVisibilityForUser(id, "shared").visibility).toBeNull();

		expect(storedState(fixture.store)).toEqual(before);
	});

	it.each([
		["shared", "private"],
		["shared", "shared"],
	] as const)("does not stamp a pending Space when asked for %s on a %s copy", (asked, stored) => {
		enroll();
		const id = legacy(stored, { scope_id: null });
		const before = storedState(fixture.store);
		let error: unknown;

		try {
			fixture.store.updateMemoryVisibilityForUser(id, asked);
		} catch (caught) {
			error = caught;
		}

		expect(error instanceof Error).toBe(stored === "private");
		expect(storedState(fixture.store)).toEqual(before);
	});

	it.each(METHODS)("%s gives the earlier refusals first", (method) => {
		enroll();
		const { store } = fixture;
		const id = legacy("private");
		const share = () => store[method](id, "shared");

		setSyncDaemonPhase(store.db, "needs_attention");
		expect(share).toThrow("sync_rebootstrap_in_progress");
		setSyncDaemonPhase(store.db, null);
		set(id, { actor_id: "someone", origin_device_id: "their-device" });
		expect(share).toThrow("memory not owned by this device");
		set(id, { active: 0 });
		expect(share).toThrow("memory not found");
	});

	it("says nothing about a copy in a Space this device can't write", () => {
		enroll();
		const id = legacy("private");
		restrict(id);

		expect(() => fixture.store.updateMemoryVisibilityForUser(id, "shared")).toThrow(
			/^memory not found$/u,
		);
	});
});

it.each(METHODS)("%s can't share a memory saved while the signing key was missing", (method) => {
	enroll();
	const { store } = fixture;
	const withKey = remember("Saved with the key");
	const restoreKey = hideKey();
	let withoutKey = 0;
	try {
		withoutKey = remember("Saved without the key");
	} finally {
		restoreKey();
	}
	expect(binding(withKey)).toMatchObject({
		evidence: "local_creation",
		sourceDeviceId: store.deviceId,
	});
	expect(binding(withoutKey)).toBeNull();
	expect(store[method](withKey, "private").visibility).toBe("private");
	expect(store[method](withoutKey, "private").visibility).toBe("private");
	const before = storedState(store);

	expect(() => store[method](withoutKey, "shared")).toThrow(
		expect.objectContaining({ code: "memory_sharing_unavailable", message: SHARING_REFUSAL }),
	);

	expect(storedState(store)).toEqual(before);
	expect(store[method](withKey, "shared").visibility).toBe("shared");
});

/** Ways this process stops being the device that saved a memory. Some return a step to undo it. */
const identityChanges: Record<string, () => unknown> = {
	"the signing key is missing": hideKey,
	"the store runs as another device": () => {
		vi.stubEnv("CODEMEM_ACTOR_ID", fixture.store.actorId);
		vi.stubEnv("CODEMEM_DEVICE_ID", "other-device");
		reopen();
	},
	"the environment now names another device": () => vi.stubEnv("CODEMEM_DEVICE_ID", "other-device"),
	"the device has another key under the same name": () => {
		const { db, deviceId } = fixture.store;
		const oldKey = db.prepare("SELECT public_key, fingerprint FROM sync_device").raw().get();
		db.prepare("DELETE FROM sync_device").run();
		const newKeys = join(fixture.dir, "new-keys");
		enrollFixtureSigningKey(db, newKeys, deviceId);
		reopen(newKeys);
		const restore = "UPDATE sync_device SET public_key = ?, fingerprint = ?";
		return () => fixture.store.db.prepare(restore).run(oldKey);
	},
};

const identityCases = perMethod(identityChanges);
it.each(identityCases)("$method can't share its own memories while $name", ({ value, method }) => {
	const adopted = remember("Saved before enrollment");
	enroll();
	const ids = [adopted, remember("Saved after enrollment")];
	for (const id of ids) fixture.store[method](id, "private");
	const undo = value();
	try {
		const { store } = fixture;
		const before = storedState(store);
		for (const id of ids) expect(() => store[method](id, "shared")).toThrow(SHARING_REFUSAL);
		expect(storedState(store)).toEqual(before);
	} finally {
		if (typeof undo === "function") undo();
		vi.stubEnv("CODEMEM_DEVICE_ID", "");
		reopen();
	}

	for (const id of ids) expect(fixture.store[method](id, "shared").visibility).toBe("shared");
});

it.each(["memory_foreign_revisions", "memory_local_creation_snapshots"])(
	"can't share when %s is missing",
	(table) => {
		enroll();
		const id = remember("Its history can't be read", { visibility: "private" });
		fixture.store.db.exec(`DROP TABLE ${table}`);
		const before = storedState(fixture.store);
		expect(() => fixture.store.updateMemoryVisibility(id, "shared")).toThrow(SHARING_REFUSAL);
		expect(storedState(fixture.store)).toEqual(before);
	},
);

const proven: Record<string, () => number> = {
	"before enrollment": () => remember(),
	"before enrollment, then adopted": () => {
		const id = remember();
		enroll();
		return id;
	},
	"after enrollment": () => {
		enroll();
		return remember();
	},
};

describe("a memory this device created", () => {
	it.each(perMethod(proven))(
		"$method can share one captured $name again",
		({ value: create, method }) => {
			const { store } = fixture;
			const id = create();
			const rev = Number(row(id).rev);
			store[method](id, "private");

			const result = store[method](id, "shared");

			expect(result).toMatchObject({
				visibility: "shared",
				workspace_kind: "shared",
				workspace_id: "shared:default",
				rev: rev + 2,
			});
			const ops = store.db.prepare(`SELECT op_type, clock_rev, clock_device_id
				FROM replication_ops WHERE entity_id = ? ORDER BY clock_rev DESC`);
			expect(ops.get(row(id).import_key)).toEqual({
				op_type: "upsert",
				clock_rev: rev + 2,
				clock_device_id: store.deviceId,
			});
		},
	);

	it.each(METHODS)("%s writes nothing when it is already private or shared", (method) => {
		enroll();
		for (const visibility of ["private", "shared"] as const) {
			const id = remember(`Already ${visibility}`, { visibility });
			const before = storedState(fixture.store);

			expect(fixture.store[method](id, visibility)).toEqual(fixture.store.get(id));
			expect(storedState(fixture.store)).toEqual(before);
		}
	});

	it("can leave a personal workspace whose visibility says shared", () => {
		enroll();
		const id = remember();
		set(id, { workspace_kind: "personal", workspace_id: "personal:someone" });

		const result = fixture.store.updateMemoryVisibilityForUser(id, "shared");

		expect(result).toMatchObject({ workspace_kind: "shared", workspace_id: "shared:default" });
	});

	it("still can't take a shared request while sync needs attention", () => {
		enroll();
		const id = remember();
		setSyncDaemonPhase(fixture.store.db, "needs_attention");

		expect(() => fixture.store.updateMemoryVisibilityForUser(id, "shared")).toThrow(
			"sync_rebootstrap_in_progress",
		);
	});
});

it.each(METHODS)("%s checks who created the copy under the write lock", (method) => {
	enroll();
	const { store } = fixture;
	const id = legacy("private");
	const competing = new Database(store.dbPath);
	competing.pragma("busy_timeout = 0");
	const owned = store.memoryOwnedBySelf.bind(store);
	let competingError: unknown;
	vi.spyOn(store, "memoryOwnedBySelf").mockImplementationOnce((memory) => {
		try {
			competing.prepare("UPDATE memory_items SET visibility = 'shared' WHERE id = ?").run(id);
		} catch (error) {
			competingError = error;
		}
		return owned(memory);
	});

	try {
		expect(() => store[method](id, "shared")).toThrow(SHARING_REFUSAL);
		expect(competingError).toMatchObject({ code: "SQLITE_BUSY" });
	} finally {
		competing.close();
	}
});
