import { afterEach, expect, it, vi } from "vitest";
import {
	BOUNDARY,
	change,
	type Db,
	FINGERPRINT,
	idFrom,
	pairingOf,
	receive,
	SELF,
	SPACE,
	text,
} from "./memory-author-check-test-fixtures.js";
import { endAssignment, LAPTOP, openAdasStore } from "./reassigned-device-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { applyBootstrapSnapshot, mergeBootstrapSnapshot } from "./sync-bootstrap.js";

/*
 * Ada's own laptop sends memories that it created, as their IDs show, but whose device field doesn't
 * name it. With the check the laptop is stored, so they count as Ada's for as long as it does.
 */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

let opened: Awaited<ReturnType<typeof openAdasStore>> | undefined;
afterEach(() => {
	opened?.close();
	opened = undefined;
	check.on = true;
});

const FIELDS = { missing: null, blank: "", local: "local", foreign: "a-device-unknown-here" };
const SENT = Object.entries(FIELDS).flatMap(([field, origin]) =>
	["mia", null].map((person) => ({ field, origin, person })),
);
const memories = SENT.map(({ origin, person }, index) =>
	change(LAPTOP, idFrom(LAPTOP, index + 2), {
		payload: text(LAPTOP, { actor_id: person, origin_device_id: origin, metadata_json: {} }),
	}),
);

type Snapshot = typeof applyBootstrapSnapshot | typeof mergeBootstrapSnapshot;
const bySnapshot = (apply: Snapshot) => (db: Db) => {
	const reset = {
		...{ reset_required: true as const, reason: "initial_bootstrap" as const, generation: 1 },
		...{ snapshot_id: "snapshot-1", baseline_cursor: null, retained_floor_cursor: null },
		scope_id: SPACE,
	};
	const sender = {
		...{ deviceId: LAPTOP, fingerprint: FINGERPRINT },
		pairingInstanceId: pairingOf(db, LAPTOP),
	};
	const options = { authorCheck: { localDeviceId: SELF, sender } };
	return apply(db, LAPTOP, memories, reset, undefined, options).applied;
};
const PATHS: Record<string, (db: Db) => number> = {
	"a change": (db) => receive(db, LAPTOP, memories).applied,
	"a first snapshot": bySnapshot(applyBootstrapSnapshot),
	"a merged snapshot": bySnapshot(mergeBootstrapSnapshot),
};

/** The fixture's Spaces have no coordinator, and a receive needs one. */
function asCoordinatorSpaces(db: Db, run: () => number): number {
	const set = (type: string, coordinator: string | null, group: string | null) => {
		db.prepare(
			"UPDATE replication_scopes SET authority_type = ?, coordinator_id = ?, group_id = ?",
		).run(type, coordinator, group);
		db.prepare("UPDATE scope_memberships SET coordinator_id = ?, group_id = ?").run(
			coordinator,
			group,
		);
	};
	set("coordinator", "coordinator-1", "group-1");
	try {
		return run();
	} finally {
		set("local", null, null);
	}
}

const succeeds = (run: () => unknown): boolean => {
	try {
		return run() !== false;
	} catch {
		return false;
	}
};

/** Whether Ada can move and then forget each memory, and what that records for other devices. */
async function changes(on: boolean, path: string, prepare: (store: MemoryStore) => unknown) {
	opened?.close();
	check.on = on;
	opened = await openAdasStore();
	const { store } = opened;
	const db = store.db as Db;
	expect(asCoordinatorSpaces(db, () => PATHS[path]?.(db) ?? 0)).toBe(memories.length);
	prepare(store);
	return memories.map(({ entity_id }, index) => {
		const id = Number(
			db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(entity_id),
		);
		const recorded = db
			.prepare("SELECT COUNT(*) FROM replication_ops WHERE entity_id = ? AND device_id = ?")
			.pluck();
		const before = Number(recorded.get(entity_id, SELF));
		const moved = succeeds(() => store.reassignMemoryScope(id, BOUNDARY));
		const forgotten = succeeds(() => store.forgetForUser(id));
		const records = Number(recorded.get(entity_id, SELF)) > before;
		return { field: SENT[index]?.field, moved, forgotten, records };
	});
}
const answers = (allowed: (field: string) => boolean) =>
	SENT.map(({ field }) => ({
		field,
		...{ moved: allowed(field), forgotten: allowed(field), records: allowed(field) },
	}));

it.each(Object.keys(PATHS))(
	"lets Ada move and forget them after %s while the laptop is hers",
	async (path) => {
		expect(await changes(true, path, () => {})).toEqual(answers(() => true));
		// Without the check, only a snapshot fills in a missing field.
		const filledIn = (field: string) => path !== "a change" && field === "missing";
		expect(await changes(false, path, () => {})).toEqual(answers(filledIn));
	},
);

it.each(Object.keys(PATHS))(
	"refuses both after %s once the laptop's assignment ended, as without the check",
	async (path) => {
		expect(await changes(true, path, endAssignment)).toEqual(answers(() => false));
		expect(await changes(false, path, endAssignment)).toEqual(answers(() => false));
	},
);
