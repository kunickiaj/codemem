/* A second copy of a memory that sync files beside the creator's own, against an update that
 * lands in the creator's copy. Only the second may stop the creator sharing it again. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	METHODS,
	offeredToGrantee,
	offeredToNewcomer,
	openSamePersonDevices,
	PERSONAL_SPACE,
	perMethod,
	replaceFromSecond,
	returnCopy,
	type SamePersonDevices,
	SHARED_TEXT,
	SHARING_REFUSAL,
	storedState,
} from "./memory-sharing-test-fixtures.js";
import type { MemoryStore } from "./store.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

let devices: SamePersonDevices;

beforeEach(async () => {
	devices = await openSamePersonDevices();
});

afterEach(() => {
	devices.close();
	vi.unstubAllEnvs();
});

const copies = ({ db }: MemoryStore) =>
	db.prepare("SELECT id FROM memory_items ORDER BY id").pluck().all() as number[];

function correct(store: MemoryStore, id: number, replacement: string): void {
	const { body, revision, visibility, audience } = store.memoryCorrectionForUser(id);
	const span = { start: 4, end: body.indexOf("."), replacement };
	const audienceToken = audience?.token;
	store.memoryCorrectionForUser(id, { body, revision, visibility, audienceToken, ...span });
}

/** Ways the two copies stop sharing a Space, and what then reads the creator's. */
const separations: Record<string, { apart(): void; offered(store: MemoryStore): string[] }> = {
	"is gone": {
		apart: () => replaceFromSecond(devices, "nothing"),
		offered: offeredToNewcomer,
	},
	"is in another Space": {
		apart: () => devices.author.reassignMemoryScope(devices.authoredId, PERSONAL_SPACE),
		offered: offeredToGrantee,
	},
};

it.each(perMethod(separations))(
	"$method shares the creator's untouched copy once the synced one $name",
	({ value: { apart, offered }, method }) => {
		const { author, authoredId } = devices;
		author[method](authoredId, "private");
		replaceFromSecond(devices, "copy");
		expect(copies(author)).toHaveLength(2);
		const before = storedState(author);

		// Sync sends neither copy while one Space holds both.
		expect(() => author[method](authoredId, "shared")).toThrow(SHARING_REFUSAL);
		expect(storedState(author)).toEqual(before);

		apart();
		expect(author[method](authoredId, "shared").visibility).toBe("shared");
		expect(offered(author).join()).toContain(SHARED_TEXT);

		author[method](authoredId, "private");
		correct(author, authoredId, "newtool");
		expect(author[method](authoredId, "shared").body_text).toBe("Use newtool.");
		expect(offered(author).join()).toContain("Use newtool.");
	},
);

it("can't share beside a synced copy in the Space a pending copy would join", () => {
	const { author, authoredId } = devices;
	author.updateMemoryVisibility(authoredId, "private");
	replaceFromSecond(devices, "copy");
	author.db.prepare("UPDATE memory_items SET scope_id = NULL WHERE id = ?").run(authoredId);
	const before = storedState(author);

	expect(() => author.updateMemoryVisibility(authoredId, "shared")).toThrow(SHARING_REFUSAL);

	expect(storedState(author)).toEqual(before);
});

it.each(METHODS)("%s can't share a copy an update landed in after a synced one left", (method) => {
	const { author, authoredId } = devices;
	author[method](authoredId, "private");
	replaceFromSecond(devices, "copy");
	replaceFromSecond(devices, "nothing");
	returnCopy(devices);
	expect(author.get(authoredId)).toMatchObject({ body_text: SHARED_TEXT, rev: 3 });

	// Neither a local correction, the same text again, nor pruned history makes it this device's.
	author[method](authoredId, "private");
	correct(author, authoredId, "newtool");
	correct(author, authoredId, "oldtool");
	author.db.exec("DELETE FROM replication_ops; DELETE FROM local_memory_corrections");
	expect(author.get(authoredId)?.body_text).toBe(SHARED_TEXT);
	const before = storedState(author);

	expect(() => author[method](authoredId, "shared")).toThrow(SHARING_REFUSAL);

	expect(storedState(author)).toEqual(before);
	expect(offeredToNewcomer(author)).toEqual([]);
	expect(author.forgetForUser(authoredId)).toBe(true);
});
