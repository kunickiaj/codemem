import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import {
	commitDeviceIdentityBindings,
	previewDeviceIdentityBindings,
	reactivateEndedBindingInTransaction,
} from "./device-identity-binding.js";
import type { DeviceIdentityInventoryInput } from "./device-identity-inventory.js";
import {
	answerDeviceQuestion,
	type DeviceQuestionKind,
	listDeviceQuestions,
} from "./device-questions.js";
import { assignIdentityDeviceInTransaction } from "./identity-device-assignment.js";
import {
	change,
	type Db,
	idFrom,
	MIA,
	openCheckedStore,
	receive,
	SELF,
	TOM,
	text,
} from "./memory-author-check-test-fixtures.js";
import { confirmOwnDevice } from "./own-device-grants.js";
import { removePeerFromThisDevice } from "./peer-removal.js";
import { MemoryStore } from "./store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";

/*
 * Ada's store. She has two more devices, LAPTOP and PHONE, and confirmed both as her own. The laptop
 * then goes to Mia. Each of the two sent one memory for every person a sender can name.
 */

export const LAPTOP = MIA;
export const PHONE = TOM;
const PHONE_KEY = "ssh-ed25519 key-of-the-phone";

/** Whom the senders named. Metadata alone counts too, as long as the memory's own field is empty. */
export const NAMED: Array<Record<string, unknown>> = [
	{ actor_id: "ada" },
	{ actor_id: "ada", metadata_json: { actor_id: "ada" } },
	{ actor_id: "ada", metadata_json: { actor_id: "mia" } },
	{ actor_id: null, metadata_json: { actor_id: "ada" } },
	{ actor_id: "mia" },
	{ actor_id: "someone" },
	{ actor_id: null },
];

/** Which of NAMED count as Ada's on the laptop once it is Mia's. */
export const NAMED_ADA = [true, true, true, true, false, false, false];

/** Assigns the device as a person does in Devices, and answers "Is this device yours?" for Ada. */
export function assignInDevices(db: Db, deviceId: string, person: string) {
	const chosen = { deviceId, targetIdentityId: person, confirmed: true, allowRebind: true };
	const request = { bindings: [chosen] };
	const input: DeviceIdentityInventoryInput = {
		localDeviceId: SELF,
		coordinator: { availability: "available", safeErrorCode: null, enrollments: [] },
	};
	const { reviewedInventoryDigest } = previewDeviceIdentityBindings(db, input, request);
	const context = { localActorId: "ada", localDeviceId: SELF };
	const commit = { ...request, reviewedInventoryDigest };
	const outcome = commitDeviceIdentityBindings(db, context, input, commit);
	if (person === "ada") confirmAsAdas(db, deviceId);
	return outcome;
}

function confirmAsAdas(db: Db, deviceId: string): boolean {
	const key = db.prepare("SELECT pinned_fingerprint FROM sync_peers WHERE peer_device_id = ?");
	const shownFingerprint = String(key.pluck().get(deviceId));
	return confirmOwnDevice(db, { deviceId, localActorId: "ada", shownFingerprint });
}

/** Ada answers a question about a device with yes, as the Viewer and the CLI do. */
export function answerAsAda(db: Db, deviceId: string, asked: DeviceQuestionKind): boolean {
	const question = listDeviceQuestions(db, "ada").find(
		(open) => open.kind === asked && open.deviceId === deviceId,
	);
	if (!question) throw new Error(`no question to ${asked}`);
	return answerDeviceQuestion(db, question.revision, "ada");
}

/** Ada's store, with these devices assigned to her by a coordinator and not confirmed. */
export async function openUnconfirmedStore(devices: string[] = [LAPTOP]): Promise<Db> {
	const db = await openCheckedStore();
	addPeople(db);
	givePhone(db, PHONE_KEY);
	for (const device of devices) {
		const { status } = assignInDevices(db, device, "ada");
		if (status !== "applied") throw new Error(`assignment ${status}`);
	}
	// As a coordinator's answer leaves it. An assignment made in Devices counts without a person.
	db.exec("UPDATE identity_devices SET provenance = 'coordinator_enrollment'");
	db.exec("DELETE FROM own_device_grants");
	return db;
}

function addPeople(db: Db): void {
	const add = db.prepare(`INSERT INTO actors(actor_id, display_name, is_local, status, created_at,
		updated_at) VALUES (?, ?, ?, 'active', '2026-01-01', '2026-01-01')`);
	for (const person of ["ada", "mia", "someone"]) add.run(person, person, Number(person === "ada"));
}

/** The fixture gives both devices one key, and Devices doesn't take such devices for one person's. */
export function givePhone(db: Db, key: string): void {
	db.prepare(
		"UPDATE sync_peers SET public_key = ?, pinned_fingerprint = ? WHERE peer_device_id = ?",
	).run(key, fingerprintPublicKey(key), PHONE);
}

/** Opens the store with everything received. Half of the memories were changed here afterwards. */
export async function openAdasStore(): Promise<{ store: MemoryStore; close(): void }> {
	const db = await openCheckedStore();
	addPeople(db);
	givePhone(db, PHONE_KEY);
	for (const device of [LAPTOP, PHONE]) {
		const { status } = assignInDevices(db, device, "ada");
		if (status !== "applied") throw new Error(`assignment ${status}`);
	}
	// The memberships of this fixture were signed for the other key.
	givePhone(db, CANONICAL_PUBLIC_KEY);
	for (const device of [LAPTOP, PHONE]) {
		if (!confirmAsAdas(db, device)) throw new Error("not confirmed");
		const ops = [...NAMED, ...NAMED].map((named, index) =>
			change(device, `${idFrom(device).slice(0, -2)}${index + 10}`, {
				payload: text(device, { project: "shop", metadata_json: {}, ...named }),
			}),
		);
		const { applied } = receive(db, device, ops);
		if (applied !== ops.length) throw new Error(`stored ${applied} of ${ops.length}`);
	}
	givePhone(db, PHONE_KEY);
	confirmAsAdas(db, PHONE);
	db.prepare(
		"UPDATE memory_items SET title = 'Changed here' WHERE CAST(substr(import_key, -2) AS INTEGER) >= ?",
	).run(10 + NAMED.length);
	// A Space of a coordinator could be read only with this device's key.
	db.exec(`UPDATE replication_scopes SET authority_type = 'local', coordinator_id = NULL, group_id = NULL;
		UPDATE scope_memberships SET coordinator_id = NULL, group_id = NULL`);
	return openFromMemory(db);
}

/** Opens a store of `openCheckedStore` as Ada's, from a file. */
export function openFromMemory(db: Db): { store: MemoryStore; close(): void } {
	const directory = mkdtempSync(join(tmpdir(), "reassigned-device-"));
	const path = join(directory, "mem.sqlite");
	db.pragma("journal_mode = DELETE");
	writeFileSync(path, db.serialize());
	db.close();
	const file = new Database(path);
	file.pragma("journal_mode = WAL");
	file.close();
	writeFileSync(join(directory, "config.json"), "{}");
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubEnv("CODEMEM_ACTOR_ID", "ada");
	vi.stubEnv("CODEMEM_DEVICE_ID", SELF);
	const store = new MemoryStore(path);
	return {
		store,
		close() {
			store.close();
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

const now = "2026-12-20T00:00:00.000Z";

/** Gives the laptop to somebody with the write that the coordinator's answer and a Team setup use. */
function moveOutside(
	store: MemoryStore,
	{
		from = "ada",
		to = "mia",
		provenance,
	}: { from?: string; to?: string; provenance?: string } = {},
): void {
	const { db } = store;
	const version = db
		.prepare("SELECT assignment_version FROM identity_devices WHERE device_id = ?")
		.pluck()
		.get(LAPTOP) as number;
	const expectation = { kind: "existing", identityId: from, assignmentVersion: version } as const;
	db.transaction(() => {
		const input = { deviceId: LAPTOP, targetIdentityId: to, expectation, now };
		assignIdentityDeviceInTransaction(db, input);
		if (provenance)
			db.prepare("UPDATE identity_devices SET provenance = ? WHERE device_id = ?").run(
				provenance,
				LAPTOP,
			);
	})();
}

export const endAssignment = (store: MemoryStore) =>
	store.db
		.prepare("UPDATE identity_devices SET status = 'removed' WHERE device_id = ?")
		.run(LAPTOP);

function acceptInvitation(store: MemoryStore): void {
	endAssignment(store);
	const binding = {
		...{ deviceId: LAPTOP, targetIdentityId: "mia", displayName: "Laptop", now },
		...{ provenance: "recipient_invite", revision: "2", migrationState: "none" },
		...{ sourceFingerprint: null, idempotencyKey: "invitation-1" },
	};
	store.db.transaction(() => reactivateEndedBindingInTransaction(store.db, binding))();
}

/** Each way in which something other than this user's Devices page gives the laptop to Mia. */
export const OUTSIDE_MOVES = {
	"a coordinator's answer": (store: MemoryStore) =>
		moveOutside(store, { provenance: "coordinator_enrollment" }),
	"an accepted invitation": acceptInvitation,
	"a Team setup": (store: MemoryStore) => moveOutside(store),
};

export const unpairLaptop = ({ db }: MemoryStore) =>
	void removePeerFromThisDevice(db, { localDeviceId: SELF, peerDeviceId: LAPTOP });

/** The laptop doesn't count as Ada's, and isn't somebody else's either. */
export const NOT_COUNTED_AS_HERS = {
	"no assignment": (store: MemoryStore) => void endAssignment(store),
	"no assignment and no pairing": (store: MemoryStore) => {
		endAssignment(store);
		unpairLaptop(store);
	},
	"no assignment since it was Mia's": (store: MemoryStore) => {
		OUTSIDE_MOVES["a coordinator's answer"](store);
		endAssignment(store);
	},
	// Devices shows it as hers, but a coordinator's answer alone never makes a device count.
	"only a coordinator's answer that it is hers": (store: MemoryStore) => {
		OUTSIDE_MOVES["a coordinator's answer"](store);
		moveOutside(store, { from: "mia", to: "ada", provenance: "coordinator_enrollment" });
	},
};

/**
 * Which of the laptop's memories Ada can forget with the given command, one for each of NAMED: while
 * the laptop is hers, paired or not, after each move to Mia, once it is hers again, and while it
 * doesn't count as anybody's. Every point has its own store.
 */
export async function forgettableAtEachPoint(
	forget: (store: MemoryStore, id: number) => Promise<boolean>,
): Promise<Record<string, boolean[]>> {
	const points: Record<string, (store: MemoryStore) => void> = {
		hers: () => {},
		"hers and unpaired": unpairLaptop,
		...NOT_COUNTED_AS_HERS,
	};
	for (const [name, move] of Object.entries(OUTSIDE_MOVES)) {
		points[name] = move;
		points[`${name}, then hers again`] = (store) => {
			move(store);
			const { status } = assignInDevices(store.db as Db, LAPTOP, "ada");
			if (status !== "applied") throw new Error(`assignment ${status}`);
		};
	}
	const answers: Record<string, boolean[]> = {};
	for (const [point, reach] of Object.entries(points)) {
		const { store, close } = await openAdasStore();
		try {
			reach(store);
			const ids = store.db
				.prepare("SELECT id FROM memory_items WHERE origin_device_id = ? ORDER BY id LIMIT ?")
				.pluck()
				.all(LAPTOP, NAMED.length) as number[];
			const active = store.db.prepare("SELECT active FROM memory_items WHERE id = ?").pluck();
			const results: boolean[] = [];
			for (const id of ids) {
				const forgotten = await forget(store, id);
				if (forgotten !== (active.get(id) === 0)) throw new Error("the answer isn't what happened");
				results.push(forgotten);
			}
			answers[point] = results;
		} finally {
			close();
		}
	}
	return answers;
}

/** What `forgettableAtEachPoint` has to answer, with the check on or off. */
export const FORGETTABLE = Object.fromEntries([
	["hers", NAMED.map(() => true)],
	["hers and unpaired", NAMED.map(() => true)],
	...Object.keys(NOT_COUNTED_AS_HERS).map((name) => [name, NAMED_ADA]),
	...Object.keys(OUTSIDE_MOVES).flatMap((name) => [
		[name, NAMED_ADA],
		[`${name}, then hers again`, NAMED.map(() => true)],
	]),
]);

/** What every command says when it refuses because the laptop isn't Ada's now. */
export const NOT_YOURS_REFUSAL = {
	code: "forget_device_not_yours",
	message:
		"You can't forget this memory here, because codemem can't confirm that the device it came from is yours. Confirming the device isn't enough for this. Nothing changed. If the device is yours, forget the memory on it.",
};
