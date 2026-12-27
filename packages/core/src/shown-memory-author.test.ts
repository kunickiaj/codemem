import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	change,
	type Db,
	FINGERPRINT,
	hold,
	idFrom,
	MIA,
	openCheckedStore,
	receive,
	SELF,
	START,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { assign, confirm, recordBinding } from "./memory-author-test-fixtures.js";
import { shownAuthors, uncheckedAuthorCondition, withAuthorChecks } from "./shown-memory-author.js";
import type { MemoryStore } from "./store.js";

/* What a reader is told about who wrote a memory. Ada uses this device. */

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

const MIAS = idFrom(MIA);
const CLAIMS = { actor_id: "ada", actor_display_name: "Ada" };
const UNCHECKED = { check: "unchecked", name: null, actorId: null, self: false };
const UNCONFIRMED = { check: "unconfirmed", name: null, actorId: null, self: false };

let db: Db;

beforeEach(async () => {
	check.on = true;
	db = await openCheckedStore();
	for (const [id, name, local] of [
		["ada", "Ada", 1],
		["mia", "Mia", 0],
	])
		db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at, updated_at)
			VALUES (?, ?, ?, 'active', ?, ?)`).run(id, name, local, START, START);
});

afterEach(() => db.close());

const ada = () => ({ db, actorId: "ada" }) as unknown as MemoryStore;
/** Somebody assigned the device to Mia in Devices. */
function assignToMia(): void {
	assign(ada(), MIA, "mia");
	recordBinding(db, MIA);
}

const deliver = (fields = {}) =>
	receive(db, MIA, [change(MIA, MIAS, { payload: text(MIA, { ...CLAIMS, ...fields }) })]);

function shown(id = MIAS) {
	const memory = db.prepare("SELECT id FROM memory_items WHERE import_key = ?").pluck().get(id);
	return shownAuthors(db, SELF, [Number(memory)]).get(Number(memory));
}

function countUnchecked() {
	const condition = uncheckedAuthorCondition(db, SELF);
	if (!condition) return null;
	return db
		.prepare(`SELECT COUNT(*) FROM memory_items WHERE ${condition.sql}`)
		.pluck()
		.get(...condition.params);
}

describe("a memory that was checked when it arrived", () => {
	it("has no name before somebody confirms whose device it is", () => {
		deliver();
		expect(shown()).toEqual(UNCONFIRMED);
		expect(countUnchecked()).toBe(0);
	});

	it("gets the name when somebody confirms the device later", () => {
		deliver();
		assignToMia();
		expect(shown()).toEqual({ check: "confirmed", name: "Mia", actorId: "mia", self: false });
	});

	it("loses the name when the assignment ends", () => {
		assignToMia();
		deliver();
		db.exec("UPDATE identity_devices SET status = 'removed'");
		expect(shown()).toEqual(UNCONFIRMED);
	});

	it("names this person for a device that they confirmed as theirs", () => {
		assign(ada(), MIA);
		confirm(ada(), MIA, FINGERPRINT);
		deliver();
		expect(shown()).toEqual({ check: "confirmed", name: "Ada", actorId: "ada", self: true });
	});

	it("names the person that the device was given to later", () => {
		assign(ada(), MIA);
		confirm(ada(), MIA, FINGERPRINT);
		deliver();
		expect(db.prepare("SELECT actor_id FROM memory_items").pluck().get()).toBe("ada");
		db.exec("DELETE FROM identity_devices");
		assignToMia();
		expect(shown()).toEqual({ check: "confirmed", name: "Mia", actorId: "mia", self: false });
	});

	it("counts as unchecked once the stored copy changes", () => {
		assignToMia();
		deliver();
		db.exec("UPDATE memory_items SET body_text = 'Changed'");
		expect(shown()).toEqual(UNCHECKED);
		expect(countUnchecked()).toBe(1);
	});
});

describe("a memory that was stored without a check", () => {
	it.each([
		["another device", { origin_device_id: TOM }],
		["no device, in a sync session", { origin_device_id: "local" }],
	])("is unchecked, whoever it names, when it comes from %s", (_, fields) => {
		hold(db, MIAS, { ...CLAIMS, ...fields });
		db.exec("UPDATE sessions SET user = 'sync', tool_version = 'sync_replication'");
		expect(shown()).toEqual(UNCHECKED);
		expect(countUnchecked()).toBe(1);
	});

	it.each([SELF, "local", null])("isn't mentioned when it was made here, with origin %s", (id) => {
		hold(db, MIAS, { ...CLAIMS, origin_device_id: id });
		db.exec("UPDATE sessions SET user = 'ada', tool_version = 'test'");
		expect(shown()).toBeUndefined();
		expect(countUnchecked()).toBe(0);
	});
});

it("says nothing while the check is off", () => {
	check.on = false;
	hold(db, MIAS, { ...CLAIMS, origin_device_id: TOM });
	expect(shown()).toBeUndefined();
	expect(countUnchecked()).toBeNull();
});

describe("an answer that carries a memory, outside the Feed", () => {
	const claimed = { actor_id: "tom", actor_display_name: "Tom", workspace_id: "personal:tom" };
	const answer = () => {
		const id = db.prepare("SELECT id FROM memory_items").pluck().get() as number;
		const import_metadata = JSON.stringify({
			...claimed,
			workspace_id: ` ${claimed.workspace_id} `,
		});
		const metadata_json = { ...claimed, origin_device_id: MIAS, note: "kept", import_metadata };
		return { id, ...claimed, metadata_json, metadata: { ...metadata_json } };
	};
	const given = () => withAuthorChecks(db, SELF, [answer()])[0];
	// An earlier import's metadata loses the same fields, also when it is JSON in text.
	const rest = { origin_device_id: MIAS, note: "kept", import_metadata: {} };
	const nobody = { actor_id: null, actor_display_name: null, workspace_id: null };

	it.each(["unchecked", "unconfirmed"])("holds no person while the author is %s", (state) => {
		if (state === "unchecked") hold(db, MIAS, { origin_device_id: MIA });
		else deliver();
		expect(given()).toStrictEqual({
			id: expect.any(Number),
			...nobody,
			metadata_json: rest,
			metadata: rest,
			author_check: state,
		});
	});

	it("holds only the person that the check confirmed", () => {
		assignToMia();
		deliver();
		const mia = { actor_id: "mia", actor_display_name: "Mia" };
		expect(given()).toStrictEqual({
			id: expect.any(Number),
			...mia,
			workspace_id: null,
			metadata_json: rest,
			metadata: { ...rest, ...mia },
			author_check: "confirmed",
		});
	});

	it("is left as it is for a memory made here, and while the check is off", () => {
		hold(db, idFrom(SELF), { origin_device_id: SELF, metadata_json: "{}" });
		expect(given()).toStrictEqual(answer());
		db.exec("DELETE FROM memory_items");
		check.on = false;
		deliver();
		expect(given()).toStrictEqual(answer());
	});
});
