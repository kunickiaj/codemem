import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Db, SELF } from "./memory-author-check-test-fixtures.js";
import { recordCopyCreatedHere } from "./memory-copy-provenance.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import {
	assignInDevices,
	endAssignment,
	LAPTOP,
	NAMED,
	NAMED_ADA,
	OUTSIDE_MOVES,
	openAdasStore,
	PHONE,
} from "./reassigned-device-test-fixtures.js";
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

/** The same steps with the check off, as before the check, and on. */
async function compare<T>(steps: (store: MemoryStore) => T): Promise<{ off: T; on: T }> {
	const off = steps(await open(false));
	return { off, on: steps(await open(true)) };
}

const assign = (store: MemoryStore, person: string, device = LAPTOP) =>
	expect(assignInDevices(store.db as Db, device, person)).toMatchObject({ status: "applied" });

const unpairLaptop = ({ db }: MemoryStore) =>
	void removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: LAPTOP });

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
 * confirmation gave Ada still shows as hers here.
 */
describe.each(Object.entries(OUTSIDE_MOVES))("%s that gives the laptop to Mia", (_, move) => {
	it("changes no stored person", async () => {
		const { off, on } = await compare((store) => {
			const before = people(store);
			move(store);
			expect(people(store)).toEqual(before);
			return adas(store);
		});
		expect(off).toEqual(laptopsThenPhones(NAMED_ADA));
		expect(on).toEqual(Array(COUNT).fill(true));
	});

	it("can be followed by Devices, also after the laptop was paired again", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			endAssignment(store);
			assign(store, "mia");
			return adas(store);
		});
		expect(on).toEqual(off);
		expect(on).toEqual(laptopsThenPhones(NAMED_ADA));
	});

	it("can be confirmed in Devices as it is", async () => {
		const { off, on } = await compare((store) => {
			move(store);
			assign(store, "mia");
			return adas(store);
		});
		expect(on).toEqual(off);
	});
});

/** Unpaired or without an assignment, the laptop is nobody else's, so its memories stay Ada's. */
it.each([
	["is unpaired", unpairLaptop],
	["has no assignment", (store: MemoryStore) => void endAssignment(store)],
])("leaves Ada everything while the laptop %s", async (_, end) => {
	const store = await open(true);
	end(store);
	expect(adas(store)).toEqual(Array(COUNT).fill(true));
});

it("answers as without the check when the laptop comes back with another key", async () => {
	const publicKey = "ssh-ed25519 another-key";
	const { off, on } = await compare((store) => {
		updatePeerAddresses(store.db, LAPTOP, ["127.0.0.1:7337"], {
			...{ pinnedFingerprint: fingerprintPublicKey(publicKey), publicKey, replaceTrust: true },
		});
		return adas(store);
	});
	expect(on).toEqual(off);
});
