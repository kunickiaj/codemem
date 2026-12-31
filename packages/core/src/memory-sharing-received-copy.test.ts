import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { memoryWrittenHere } from "./memory-copy-provenance.js";
import {
	METHODS,
	offeredToGrantee,
	offeredToNewcomer,
	openSamePersonDevices,
	PERSONAL_SPACE,
	perMethod,
	returnCopy,
	type SamePersonDevices,
	SHARED_TEXT,
	SHARING_REFUSAL,
	storedState,
} from "./memory-sharing-test-fixtures.js";
import type { MemoryStore } from "./store.js";
import { recordReplicationOp } from "./sync-replication.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

vi.mock("./project.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./project.js")>()),
	resolveGitRepositoryIdentity: () => null,
}));
vi.mock("./vectors.js", () => ({ storeVectors: vi.fn(async () => {}) }));

let devices: SamePersonDevices;

beforeEach(async () => {
	devices = await openSamePersonDevices({ oneActorId: true });
});

afterEach(() => {
	devices.close();
	vi.unstubAllEnvs();
});

/** Replaces "oldtool" in the memory's text. */
function correct(store: MemoryStore, id: number): void {
	const { body, revision, visibility, audience } = store.memoryCorrectionForUser(id);
	const span = { start: 4, end: body.indexOf("."), replacement: "newtool" };
	const audienceToken = audience?.token;
	store.memoryCorrectionForUser(id, { body, revision, visibility, audienceToken, ...span });
}

it.each(METHODS)("%s returns a shared copy from my other device unchanged", (method) => {
	const { second, copyId } = devices;
	// Read first: a store's first snapshot page records its sync boundary.
	const offered = offeredToNewcomer(second);
	const [copy, before] = [second.get(copyId), storedState(second)];

	const result = second[method](copyId, "shared");

	expect(result).toEqual(copy);
	expect(result).toMatchObject({ visibility: "shared", rev: 1 });
	expect(storedState(second)).toEqual(before);
	// What the copy's Space could already read continues.
	expect(offered.join()).toContain(SHARED_TEXT);
	expect(offeredToNewcomer(second)).toEqual(offered);
});

it.each(METHODS)("%s can't share a copy from my other device after Only me", (method) => {
	const { second, copyId } = devices;
	const hidden = {
		visibility: "private",
		workspace_kind: "personal",
		workspace_id: PERSONAL_SPACE,
	};
	expect(second[method](copyId, "private")).toMatchObject({ ...hidden, rev: 2 });
	expect(offeredToNewcomer(second)).toEqual([]);
	const before = storedState(second);

	expect(() => second[method](copyId, "shared")).toThrow(SHARING_REFUSAL);

	expect(storedState(second)).toEqual(before);
	expect(offeredToNewcomer(second)).toEqual([]);
	expect(second.forgetForUser(copyId)).toBe(true);
});

it.each(METHODS)("%s shares the memory again on the device that created it", (method) => {
	const { author, authoredId } = devices;
	correct(author, authoredId);
	author[method](authoredId, "private");
	expect(offeredToNewcomer(author)).toEqual([]);

	const result = author[method](authoredId, "shared");

	expect(result).toMatchObject({ visibility: "shared", workspace_kind: "shared", rev: 4 });
	const offered = offeredToNewcomer(author);
	expect(offered).not.toEqual([]);
	for (const item of offered) expect(item).toMatch(/^4 .*Use newtool\./u);
});

const forget = (store: MemoryStore, id: number) => store.forget(id);

it.each(perMethod({ correction: correct, Forget: forget }))(
	"$method can't share text that came back over the creator's $name",
	({ value, method }) => {
		const { author, authoredId } = devices;
		value(author, authoredId);
		returnCopy(devices);
		// The update landed in the creator's own copy, which still shows it was created here.
		expect(author.get(authoredId)).toMatchObject({ active: 1, body_text: SHARED_TEXT, rev: 3 });
		expect(memoryWrittenHere(author.db, authoredId, author.deviceId)).toBe(true);
		expect(author[method](authoredId, "private").visibility).toBe("private");
		// A Forget still sends its deletion, which carries no text.
		expect(offeredToNewcomer(author).join()).not.toContain(SHARED_TEXT);
		const before = storedState(author);

		expect(() => author[method](authoredId, "shared")).toThrow(SHARING_REFUSAL);

		expect(storedState(author)).toEqual(before);
		expect(offeredToNewcomer(author).join()).not.toContain(SHARED_TEXT);
	},
);

/** The workspace on the row, the one in its metadata, and how many items the grantee is sent. */
const personalCopies: Record<string, [string, string, number]> = {
	"names another person's Space": ["personal:someone", PERSONAL_SPACE, 0],
	"names another person's Space only in its metadata": [PERSONAL_SPACE, "personal:someone", 0],
	"names only its author's Space": [PERSONAL_SPACE, PERSONAL_SPACE, 2],
};

it.each(perMethod(personalCopies))(
	"$method private sends nothing new when a personal copy $name",
	({ value, method }) => {
		const { author, authoredId: memoryId } = devices;
		const [workspace, inMetadata, items] = value;
		author.db
			.prepare(`UPDATE memory_items SET scope_id = ?, workspace_kind = 'personal', workspace_id = ?,
			metadata_json = json_object('workspace_id', ?) WHERE id = ?`)
			.run(PERSONAL_SPACE, workspace, inMetadata, memoryId);
		recordReplicationOp(author.db, { memoryId, opType: "upsert", deviceId: author.deviceId });
		// One op and one snapshot item, or neither.
		expect(offeredToGrantee(author)).toHaveLength(items);

		expect(author[method](memoryId, "private").visibility).toBe("private");

		expect(offeredToGrantee(author)).toHaveLength(items);
	},
);

/** Two memories saved here in one session with one title, the first shared and the second private. */
function rememberTwins(store: MemoryStore, workspace?: string): [number, number] {
	const session = store.startSession({ cwd: "/fixture", project: "fixture" });
	const save = (visibility: string) =>
		store.remember(session, "discovery", "Twin", `Twin body, ${visibility}.`, 0.8, [], {
			visibility,
			...(workspace && { workspace_id: workspace }),
		});
	return [save("shared"), save("private")];
}

const stored = ({ db }: MemoryStore, id: number) =>
	db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as Record<string, unknown>;

it.each(METHODS)("%s private works beside a private memory with the same title", (method) => {
	const { author } = devices;
	const [id, twin] = rememberTwins(author, "personal:someone");
	for (const each of [id, twin]) author.reassignMemoryScope(each, PERSONAL_SPACE);
	const [before, twinBefore] = [stored(author, id), stored(author, twin)];
	expect(twinBefore).toMatchObject({
		dedup_key: before.dedup_key,
		workspace_id: "personal:someone",
	});
	expect(offeredToGrantee(author)).toEqual([]);

	const result = author[method](id, "private");

	expect(result).toMatchObject({
		visibility: "private",
		workspace_kind: "personal",
		workspace_id: "personal:someone",
		body_text: "Twin body, shared.",
		rev: Number(before.rev) + 1,
	});
	expect(result.metadata_json.workspace_id).toBe("personal:someone");
	expect(stored(author, id)).toMatchObject({ active: 1, dedup_key: null });
	expect(stored(author, twin)).toEqual(twinBefore);
	expect(offeredToGrantee(author)).toEqual([]);
	expect(offeredToNewcomer(author).join()).not.toContain("Twin body");
});

const noCollision: Record<string, (store: MemoryStore, twin: number) => unknown> = {
	"was forgotten": (store, twin) => store.forget(twin),
	"names another workspace": ({ db }, twin) =>
		db.prepare("UPDATE memory_items SET workspace_id = 'personal:other' WHERE id = ?").run(twin),
};

it.each(perMethod(noCollision))(
	"$method private keeps the title key when the private memory $name",
	({ value, method }) => {
		const { author } = devices;
		const [id, twin] = rememberTwins(author, "personal:someone");
		value(author, twin);
		const { dedup_key } = stored(author, id);
		expect(dedup_key).toEqual(expect.any(String));

		expect(author[method](id, "private").visibility).toBe("private");

		expect(stored(author, id)).toMatchObject({ dedup_key, workspace_id: "personal:someone" });
	},
);

it.each(METHODS)(
	"%s drops the key only for Only me, not to share beside a shared twin",
	(method) => {
		const { author } = devices;
		const [id, twin] = rememberTwins(author);
		const before = [stored(author, id), stored(author, twin)];

		expect(() => author[method](twin, "shared")).toThrow("UNIQUE constraint failed");
		expect([stored(author, id), stored(author, twin)]).toEqual(before);
		const offered = offeredToNewcomer(author).join();
		expect(offered).toContain("Twin body, shared.");
		expect(offered).not.toContain("Twin body, private.");

		expect(author[method](id, "private")).toMatchObject({ workspace_id: PERSONAL_SPACE });
		expect(stored(author, id).dedup_key).toBeNull();
		expect(stored(author, twin)).toEqual(before[1]);
		expect(offeredToNewcomer(author).join()).not.toContain("Twin body");
	},
);

it.each(METHODS)(
	"%s private keeps the memory as it is when the write fails otherwise",
	(method) => {
		const { author, authoredId } = devices;
		author.db.exec(`CREATE TRIGGER other_failure BEFORE UPDATE ON memory_items
		WHEN NEW.dedup_key IS NOT NULL BEGIN SELECT RAISE(ABORT, 'another failure'); END`);
		const before = stored(author, authoredId);

		expect(() => author[method](authoredId, "private")).toThrow("another failure");

		expect(stored(author, authoredId)).toEqual(before);
	},
);
