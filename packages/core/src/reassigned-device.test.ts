import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	canRemoveLocalCopy,
	prepareLocalCopyRemoval,
	removeLocalCopy,
} from "./local-copy-removal.js";
import { BOUNDARY, type Db, SELF } from "./memory-author-check-test-fixtures.js";
import { recordCopyCreatedHere } from "./memory-copy-provenance.js";
import {
	assignInDevices,
	endAssignment,
	LAPTOP,
	NAMED,
	NAMED_ADA,
	NOT_COUNTED_AS_HERS,
	OUTSIDE_MOVES,
	openAdasStore,
	PHONE,
	unpairLaptop,
} from "./reassigned-device-test-fixtures.js";
import { LEGACY_SHARED_REVIEW_SCOPE_ID } from "./reserved-space-ids.js";
import { takeBackConfirmedPerson } from "./sent-memory-person.js";
import { keptPersonNow } from "./sent-memory-person-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { updatePeerAddresses } from "./sync-peer-addresses.js";

const check = vi.hoisted(() => ({ on: true }));
vi.mock("./memory-author-switch.js", () => ({
	get MEMORY_AUTHOR_CHECK_ENABLED() {
		return check.on;
	},
}));

let opened: Awaited<ReturnType<typeof openAdasStore>>[] = [];
beforeEach(() => {
	opened = [];
});
afterEach(() => {
	for (const { close } of opened) close();
	check.on = true;
});

async function open(on: boolean): Promise<MemoryStore> {
	check.on = on;
	const fixture = await openAdasStore();
	opened.push(fixture);
	return fixture.store;
}

interface Row extends Record<string, unknown> {
	id: number;
	actor_id: string | null;
	origin_device_id: string;
}
const rowsOf = (store: MemoryStore) =>
	store.db.prepare("SELECT * FROM memory_items ORDER BY id").all() as Row[];
const people = (store: MemoryStore) => rowsOf(store).map(({ actor_id }) => actor_id);

/** Which memories count as Ada's: by one row, and by the filter of lists. */
function adas(store: MemoryStore) {
	const mine = store.recent(100, { ownership_scope: "mine" }).map(({ id }) => id);
	return rowsOf(store).map((row) => {
		const own = store.memoryOwnedBySelf(row);
		expect(mine.includes(row.id)).toBe(own);
		return own;
	});
}

/** Moves every memory to another Space and then forgets it, as far as Ada may. */
function changeAll(store: MemoryStore) {
	return rowsOf(store).map(({ id }) => {
		const may = store.mayChangeForOthers(id);
		const moved = attempt(() => store.reassignMemoryScope(id, BOUNDARY));
		return { may, moved, forgotten: canForget(store, id) };
	});
}
function canForget(store: MemoryStore, id: number): boolean {
	try {
		return store.forgetForUser(id);
	} catch (error) {
		expect(error).toMatchObject({ code: "forget_device_not_yours" });
		return false;
	}
}
function attempt(run: () => unknown): string {
	try {
		run();
		return "done";
	} catch (error) {
		return (error as Error).message;
	}
}

/** The same steps with the check off, as before the check, and on. */
async function compare<T>(steps: (store: MemoryStore) => T): Promise<{ off: T; on: T }> {
	const off = steps(await open(false));
	return { off, on: steps(await open(true)) };
}

const assign = (store: MemoryStore, person: string, device = LAPTOP) =>
	expect(assignInDevices(store.db as Db, device, person)).toMatchObject({ status: "applied" });

const COUNT = NAMED.length * 4;
/** Every memory of the laptop, each once as it arrived and once changed here, then the phone's. */
const laptopsThenPhones = (ofLaptop: boolean[]) => [
	...ofLaptop,
	...ofLaptop,
	...Array<boolean>(NAMED.length * 2).fill(true),
];

describe("Devices", () => {
	it("leaves Ada what she had without the check, at every step", async () => {
		const { off, on } = await compare((store) => {
			const confirmed = adas(store);
			assign(store, "mia");
			const reassigned = adas(store);
			assign(store, "ada");
			return { confirmed, reassigned, back: adas(store) };
		});
		expect(on).toEqual(off);
		expect(on.confirmed).toEqual(Array(COUNT).fill(true));
		expect(on.reassigned).toEqual(laptopsThenPhones(NAMED_ADA));
		expect(on.back).toEqual(Array(COUNT).fill(true));
	});

	it("leaves her the same changes that other devices receive", async () => {
		const { off, on } = await compare((store) => {
			assign(store, "mia");
			return changeAll(store);
		});
		expect(on).toEqual(off);
		expect(on.map(({ forgotten }) => forgotten)).toEqual(laptopsThenPhones(NAMED_ADA));
	});

	it("takes back a person that isn't this user, and keeps the hold", async () => {
		const store = await open(true);
		assign(store, "mia");
		store.db.exec("UPDATE memory_items SET actor_id = 'mia', actor_display_name = 'mia'");
		assign(store, "someone");
		const laptops = rowsOf(store).filter((row) => row.origin_device_id === LAPTOP);
		// Nothing had to be kept for the first one, so nothing shows that its sender hadn't named Mia.
		const left = ["mia", null, null, null, "mia", null, null];
		expect(laptops.map(({ actor_id }) => actor_id)).toEqual([...left, ...left]);
		const last = laptops.at(-2)?.id ?? 0;
		expect(keptPersonNow(store.db as Db, last)).toMatchObject({ actorId: "someone" });
	});

	it("keeps the person when nothing says whom the sender named", async () => {
		const store = await open(true);
		store.db.exec("UPDATE sent_memory_persons SET unknown = 1, actor_id = NULL");
		const before = people(store);
		assign(store, "mia");
		expect(people(store)).toEqual(before);
		// The first of them named exactly Ada, so nothing had to be kept for it.
		const onlyExact = [true, ...Array<boolean>(NAMED.length - 1).fill(false)];
		expect(changeAll(store).map(({ may }) => may)).toEqual(laptopsThenPhones(onlyExact));
	});

	it("changes no memory of her other device", async () => {
		const store = await open(true);
		assign(store, "mia");
		const phones = rowsOf(store).filter((row) => row.origin_device_id === PHONE);
		expect(new Set(phones.map(({ actor_id }) => actor_id))).toEqual(new Set(["ada"]));
	});

	it("changes nothing when the new person is who the earlier one was merged into", async () => {
		const store = await open(true);
		const before = people(store);
		store.db.exec(`UPDATE actors SET is_local = 0, status = 'merged', merged_into_actor_id = 'mia'
			WHERE actor_id = 'ada'; UPDATE actors SET is_local = 1 WHERE actor_id = 'mia'`);
		takeBackConfirmedPerson(store.db, { deviceId: LAPTOP, identityId: "mia" });
		expect(people(store)).toEqual(before);
	});

	it("keeps the person of a copy that was created here", async () => {
		const store = await open(true);
		const { id } = rowsOf(store).find((row) => row.origin_device_id === LAPTOP) as Row;
		const last = id + NAMED.length - 1;
		store.db.transaction(() => recordCopyCreatedHere(store.db, last))();
		assign(store, "mia");
		expect(people(store)[last - id]).toBe("ada");
		expect(people(store)[last - id - 1]).toBeNull();
	});

	it("assigns nothing when a memory can't be changed", async () => {
		const store = await open(true);
		const before = people(store);
		store.db.exec(`CREATE TRIGGER full BEFORE UPDATE OF actor_id ON memory_items
			BEGIN SELECT RAISE(ABORT, 'no space left'); END`);
		expect(assignInDevices(store.db as Db, LAPTOP, "mia").status).toBe("conflict");
		const holder = store.db.prepare("SELECT identity_id FROM identity_devices WHERE device_id = ?");
		expect(holder.pluck().get(LAPTOP)).toBe("ada");
		expect(people(store)).toEqual(before);
	});
});

/*
 * No other system changes whose memory this device says it is. So with the check on, what a
 * confirmation gave Ada still shows as hers here. She can't change it on other devices.
 */
describe.each(Object.entries(OUTSIDE_MOVES))("%s that gives the laptop to Mia", (_, move) => {
	it("changes no stored person, and lets Ada change what she could without the check", async () => {
		const { off, on } = await compare((store) => {
			const before = people(store);
			move(store);
			expect(people(store)).toEqual(before);
			return { mine: adas(store), changes: changeAll(store) };
		});
		expect(on.changes).toEqual(off.changes);
		expect(on.changes.map(({ may }) => may)).toEqual(laptopsThenPhones(NAMED_ADA));
		expect(off.mine).toEqual(laptopsThenPhones(NAMED_ADA));
		expect(on.mine).toEqual(Array(COUNT).fill(true));
	});

	it("can be followed by Devices, also after the laptop was paired again", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			endAssignment(store);
			assign(store, "mia");
			return { mine: adas(store), changes: changeAll(store) };
		});
		expect(on).toEqual(off);
		expect(on.mine).toEqual(laptopsThenPhones(NAMED_ADA));
	});

	it("can be confirmed in Devices as it is", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			assign(store, "mia");
			return adas(store);
		});
		expect(on).toEqual(off);
	});

	it("still counts after the laptop is unpaired, as without the check", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			unpairLaptop(store);
			return changeAll(store);
		});
		expect(on).toEqual(off);
		expect(on.map(({ may }) => may)).toEqual(laptopsThenPhones(NAMED_ADA));
	});

	it("still counts once that assignment ends, as without the check", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			endAssignment(store);
			return changeAll(store);
		});
		expect(on).toEqual(off);
		expect(on.map(({ may }) => may)).toEqual(laptopsThenPhones(NAMED_ADA));
	});
});

it.each([
	["is Mia's", OUTSIDE_MOVES["a Team setup"]],
	["is nobody's", NOT_COUNTED_AS_HERS["no assignment and no pairing"]],
])(
	"removes the same copies from this device alone as without the check while the laptop %s, and sends nothing",
	async (_, end) => {
		const { off, on } = await compare((store) => {
			end(store);
			store.db
				.prepare("UPDATE memory_items SET scope_id = ?, workspace_id = 'shared:default'")
				.run(LEGACY_SHARED_REVIEW_SCOPE_ID);
			return rowsOf(store).map(({ id }) => {
				const offered = canRemoveLocalCopy(store, id);
				const prepared = prepareLocalCopyRemoval(store, id);
				const confirmation = prepared.status === "ready" ? prepared.confirmation : "none";
				const { status } = removeLocalCopy(store, id, confirmation);
				return { offered, prepared: prepared.status, removed: status === "removed" };
			});
		});
		expect(on).toEqual(off);
		expect(on).toEqual(
			laptopsThenPhones(NAMED_ADA).map((own) => ({
				...{ offered: !own, prepared: own ? "not_eligible" : "ready", removed: !own },
			})),
		);
		const sent = opened.map(({ store }) =>
			store.db
				.prepare("SELECT COUNT(*) FROM replication_ops WHERE device_id = ?")
				.pluck()
				.get(SELF),
		);
		expect(sent).toEqual([0, 0]);
	},
);

it("refuses a change when nothing says whom the sender named", async () => {
	const store = await open(true);
	store.db.exec("UPDATE sent_memory_persons SET unknown = 1, actor_id = NULL");
	expect(changeAll(store).every(({ may }) => may)).toBe(true);
	const later = await open(true);
	OUTSIDE_MOVES["a Team setup"](later);
	later.db.exec("UPDATE sent_memory_persons SET unknown = 1, actor_id = NULL");
	// The first of them named exactly Ada and nobody else, so nothing had to be kept for it.
	const onlyExact = [true, ...Array<boolean>(NAMED.length - 1).fill(false)];
	expect(changeAll(later).map(({ may }) => may)).toEqual(laptopsThenPhones(onlyExact));
	const lost = await open(true);
	OUTSIDE_MOVES["a Team setup"](lost);
	lost.db.exec("DROP TABLE sent_memory_persons");
	const nothing = Array<boolean>(NAMED.length).fill(false);
	expect(rowsOf(lost).map(({ id }) => lost.mayChangeForOthers(id))).toEqual(
		laptopsThenPhones(nothing),
	);
});

describe.each(Object.entries(NOT_COUNTED_AS_HERS))("a laptop with %s", (_, end) => {
	it("leaves Ada its memories here, and the changes she could make without the check", async () => {
		const { off, on } = await compare((store) => {
			end(store);
			return { mine: adas(store), changes: changeAll(store) };
		});
		expect(on.changes).toEqual(off.changes);
		expect(on.changes.map(({ forgotten }) => forgotten)).toEqual(laptopsThenPhones(NAMED_ADA));
		expect(on.mine).toEqual(Array(COUNT).fill(true));
	});

	it("refuses a change when nothing says whom the sender named", async () => {
		const store = await open(true);
		end(store);
		store.db.exec("UPDATE sent_memory_persons SET unknown = 1, actor_id = NULL");
		const onlyExact = [true, ...Array<boolean>(NAMED.length - 1).fill(false)];
		expect(changeAll(store).map(({ may }) => may)).toEqual(laptopsThenPhones(onlyExact));
	});
});

it("lets Ada change everything while the laptop is unpaired and still hers, as without the check", async () => {
	const { off, on } = await compare((store) => {
		unpairLaptop(store);
		return { mine: adas(store), changes: changeAll(store) };
	});
	expect(on).toEqual(off);
	expect(on.changes.every(({ may, forgotten }) => may && forgotten)).toBe(true);
});

it("answers as without the check when the laptop comes back with another key", async () => {
	const publicKey = "ssh-ed25519 another-key";
	const { off, on } = await compare((store) => {
		updatePeerAddresses(store.db, LAPTOP, ["127.0.0.1:7337"], {
			...{ pinnedFingerprint: fingerprintPublicKey(publicKey), publicKey, replaceTrust: true },
		});
		return { mine: adas(store), changes: changeAll(store) };
	});
	expect(on).toEqual(off);
});
