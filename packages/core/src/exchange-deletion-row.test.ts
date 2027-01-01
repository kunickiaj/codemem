/*
 * What a deletion removes when it arrives as a change, and as a row of a start over, on a device that
 * stores the memory twice. A row removes older shared copies in its Space that a change leaves for a
 * person's choice or lists. It keeps the copies that a change keeps elsewhere, and private ones. In a
 * start over that only brings back skipped changes, a row leaves what the change left.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDeviceAnswers } from "./device-answers.js";
import { applySpacePage, newApplyPace } from "./exchange-apply.js";
import { startExchange } from "./exchange-log.js";
import { openExchangeStream, spaceStream } from "./exchange-positions.js";
import { applyRowsPage } from "./exchange-start-apply.js";
import { saveRemovalsRead, saveStart } from "./exchange-start-reading.js";
import { readPairingInstanceId } from "./pairing-instance.js";
import type { MoveClock } from "./project-move-arrival-plan.js";
import { recordDeletionWithoutRow } from "./project-move-deletion-evidence.js";
import { pairedSender, pairedSnapshotSender } from "./test-utils.js";
import {
	AUTHOR,
	at,
	type Copy,
	type Db,
	ELSEWHERE,
	hold,
	KEY,
	LOCAL,
	NAMED,
	OWN,
	openSharingStore,
} from "./two-copies-test-fixtures.js";

// The coordinator of these Spaces is set up here. Otherwise their content is held back.
vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

let db: Db;

beforeEach(async () => {
	db = await openSharingStore();
	startExchange(db);
});

afterEach(() => db.close());

function reading(peerDeviceId: string) {
	const pairingInstanceId = readPairingInstanceId(db, peerDeviceId) ?? "";
	const of = { peerDeviceId, stream: spaceStream(NAMED), pairingInstanceId };
	const { attempt, savedPages } = openExchangeStream(db, of, {
		writerLogId: "log",
		acceptFilterHash: "a".repeat(64),
	});
	return { ...of, deviceAnswers: readDeviceAnswers(db), attempt, savedPages };
}

interface Deletion {
	sender: string;
	key: string;
}

const version = ({ sender, key }: Deletion) => ({
	entity_id: key,
	op_type: "delete" as const,
	clock_rev: 5,
	clock_updated_at: at(5),
	clock_device_id: sender,
});

/** A version of the text from before the deletion. */
const OLDER_TEXT = {
	op_type: "upsert" as const,
	clock_rev: 3,
	clock_updated_at: at(3),
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "older",
		body_text: "text",
		visibility: "shared",
		scope_id: NAMED,
		origin_device_id: AUTHOR,
	}),
};

async function sendChange(deletion: Deletion, text?: typeof OLDER_TEXT): Promise<void> {
	const { sender } = deletion;
	const paired = pairedSender(db, sender);
	const op = {
		...version(deletion),
		op_id: "deletion",
		entity_type: "memory_item",
		payload_json: null,
		device_id: sender,
		created_at: at(5),
		scope_id: NAMED,
		...text,
		...(text && { op_id: "older-text" }),
	};
	const applied = await applySpacePage(db, {
		reading: reading(sender),
		page: {
			answer: "page",
			ops: [op],
			positions: [{ after: 1, kind: "position", value: "next" }],
			more: false,
		},
		localDeviceId: LOCAL,
		options: {
			...paired,
			inboundScopeValidation: {
				peerDeviceId: sender,
				pinnedFingerprint: paired.admittedFingerprint,
			},
		},
		pace: newApplyPace(),
	} as Parameters<typeof applySpacePage>[1]);
	expect(applied.stopped).toBeNull();
}

/** What the row says of the deletion, where that differs from `version`. */
type Named = Partial<ReturnType<typeof version>>;

/** A start over whose removals are read already, up to the page of rows that has the deletion. */
function sendRow(
	deletion: Deletion,
	{
		readAgain = false,
		text,
		named,
	}: { readAgain?: boolean; text?: typeof OLDER_TEXT; named?: Named } = {},
): void {
	const { sender } = deletion;
	const readAgainFrom = {
		peerDeviceId: sender,
		pinnedFingerprint: pairedSender(db, sender).admittedFingerprint,
	};
	const answer = { mark: "mark", removals_from: "from", page: "page", others_page: "others" };
	const started = saveStart(db, reading(sender), answer, readAgain ? { readAgainFrom } : {});
	const payload = {
		scope_id: NAMED,
		origin_device_id: AUTHOR,
		active: 0,
		deleted_at: at(5),
		has_deleted_at: true,
		inactive_kind: "deleted",
	};
	const { stopped } = applyRowsPage(db, {
		reading: saveRemovalsRead(db, started, { more: false, stopped: null }),
		localDeviceId: LOCAL,
		direct: true,
		step: { others: false, mark: "mark" },
		answer: {
			items: [{ ...version(deletion), ...named, payload_json: JSON.stringify(payload), ...text }],
			next: null,
		},
		options: pairedSnapshotSender(db, LOCAL, sender),
	} as Parameters<typeof applyRowsPage>[1]);
	expect(stopped).toBeNull();
}

/** The copies still in use, and why the deletion waits or is listed. */
function left(): string {
	const read = (sql: string) => db.prepare(sql).pluck().all();
	return [
		...read("SELECT title FROM memory_items WHERE active = 1 ORDER BY title"),
		...read("SELECT 'waits' FROM exchange_waiting"),
		...read("SELECT reason FROM unapplied_changes"),
	].join(", ");
}

const first: Copy = { title: "first" };
const second: Copy = { title: "second" };
const hidden: Copy = { title: "private", private: true };
const elsewhere: Copy = { title: "elsewhere", space: ELSEWHERE };
const unshared: Copy = { title: "unshared", space: "space-not-shared" };
/** An ID that names no creator, as early releases made them. */
const OLD_KEY = "an-old-id";

interface Case extends Partial<Deletion> {
	copies: Copy[];
	change: string;
	/** As the first thing that arrives about the deletion. */
	row: string;
	/** In a later start over that isn't about this memory. */
	rowAfterChange: string;
}

const CASES: Record<string, Case> = {
	"by the author, both copies there": {
		copies: [first, second],
		change: "first, second, waits",
		row: "",
		rowAfterChange: "first, second, waits",
	},
	"by the author, one of them private": {
		copies: [first, hidden],
		change: "first, private, waits",
		row: "private",
		rowAfterChange: "first, private, waits",
	},
	"by the author, one of them elsewhere": {
		copies: [first, elsewhere],
		change: "elsewhere",
		row: "elsewhere",
		rowAfterChange: "elsewhere",
	},
	"passed on by another own device, both copies there": {
		sender: OWN,
		copies: [first, second],
		change: "first, second, copies_not_settled",
		row: "",
		rowAfterChange: "",
	},
	"passed on by another own device, one of them private": {
		sender: OWN,
		copies: [first, hidden],
		change: "first, private, copies_not_settled",
		row: "private",
		rowAfterChange: "private, copies_not_settled",
	},
	"passed on by another own device, one of them in a Space that isn't shared": {
		sender: OWN,
		copies: [first, unshared],
		change: "first, unshared, copy_in_unshared_space",
		row: "unshared, copy_in_unshared_space",
		rowAfterChange: "unshared, copy_in_unshared_space",
	},
	"for an old ID, both copies there": {
		key: OLD_KEY,
		copies: [first, second],
		change: "first, second, copies_not_settled",
		row: "",
		rowAfterChange: "",
	},
	"for an old ID, one of them elsewhere": {
		key: OLD_KEY,
		copies: [first, elsewhere],
		change: "elsewhere, first, copies_not_settled",
		row: "elsewhere",
		rowAfterChange: "elsewhere",
	},
	"for an old ID, one of them in a Space that isn't shared": {
		key: OLD_KEY,
		copies: [first, unshared],
		change: "first, unshared, copy_in_unshared_space",
		row: "unshared, copy_in_unshared_space",
		rowAfterChange: "unshared, copy_in_unshared_space",
	},
};

describe("a deletion of a memory that is stored twice", () => {
	describe.each(Object.entries(CASES))(
		"%s",
		(_name, { sender = AUTHOR, key = KEY, ...expected }) => {
			const deletion = { sender, key };
			beforeEach(() => {
				for (const copy of expected.copies) hold(db, copy, key);
			});

			it("as a change", async () => {
				await sendChange(deletion);
				expect(left()).toBe(expected.change);
			});

			it("as a row", () => {
				sendRow(deletion);
				expect(left()).toBe(expected.row);
			});

			it("as a change, and later as a row", async () => {
				await sendChange(deletion);
				sendRow(deletion);
				expect(left()).toBe(expected.rowAfterChange);
			});

			it("as a change, and later as a row while skipped changes are read again", async () => {
				await sendChange(deletion);
				const readAgain = () => sendRow(deletion, { readAgain: true });
				// Nothing is read again while a person has to choose.
				if (expected.change.endsWith("waits")) expect(readAgain).toThrow("position_refused");
				else readAgain();
				expect(left()).toBe(expected.change);
			});
		},
	);
});

describe("a deletion held back while this Space has no copy", () => {
	it.each(["as a change", "as a row"])(
		"keeps older text out once the other copy is gone, when the text arrives %s",
		async (how) => {
			const deletion = { sender: AUTHOR, key: OLD_KEY };
			hold(db, unshared, OLD_KEY);
			sendRow(deletion);
			expect(left()).toBe("unshared, copy_in_unshared_space");
			db.prepare("DELETE FROM memory_items").run();

			if (how === "as a change") await sendChange(deletion, OLDER_TEXT);
			else sendRow(deletion, { text: OLDER_TEXT });

			expect(db.prepare("SELECT title FROM memory_items WHERE active = 1").all()).toEqual([]);
		},
	);
});

describe("the record of a deletion that no row is stored for", () => {
	const deletion = { sender: AUTHOR, key: OLD_KEY };
	const recorded = () =>
		db
			.prepare(`SELECT author_device_id AS filedUnder, clock_rev AS rev FROM memory_tombstones
				WHERE import_key = ? ORDER BY author_device_id`)
			.all(OLD_KEY);
	const newer = (rev: number): Named => ({ clock_rev: rev, clock_updated_at: at(rev) });

	beforeEach(() => hold(db, unshared, OLD_KEY));

	it("is one per memory and Space for a sender, whatever device the rows name", () => {
		for (const device of ["device-1", "device-2", "device-3", "device-4"])
			sendRow(deletion, { named: { clock_device_id: device } });

		expect(recorded()).toEqual([{ filedUnder: `dropped-row:${AUTHOR}`, rev: 5 }]);
	});

	it.each([
		["the newer one comes second", [5, 7]],
		["the older one comes second", [7, 5]],
	])("keeps the newer of the sender's two deletions when %s", async (_when, revisions) => {
		for (const rev of revisions) sendRow(deletion, { named: newer(rev) });

		expect(recorded()).toEqual([{ filedUnder: `dropped-row:${AUTHOR}`, rev: 7 }]);
		db.prepare("DELETE FROM memory_items").run();
		await sendChange(deletion, { ...OLDER_TEXT, clock_rev: 6, clock_updated_at: at(6) });
		expect(db.prepare("SELECT title FROM memory_items WHERE active = 1").all()).toEqual([]);
	});

	// Only the author's rows reach the record today, so the second sender's is made here.
	const recordedForBoth = () => {
		sendRow(deletion);
		const clock: MoveClock = [5, at(5), AUTHOR];
		recordDeletionWithoutRow(db, { key: OLD_KEY, scopeId: NAMED, clock, sender: OWN });
		expect(recorded()).toEqual([
			{ filedUnder: `dropped-row:${AUTHOR}`, rev: 5 },
			{ filedUnder: `dropped-row:${OWN}`, rev: 5 },
		]);
		db.prepare("DELETE FROM memory_items").run();
	};

	it("ends what was listed when the deletion applies, also with one for each sender", () => {
		recordedForBoth();
		sendRow(deletion);
		expect(left()).toBe("");
	});

	it("doesn't keep out a newer version, also with one for each sender", async () => {
		recordedForBoth();
		const title = OLDER_TEXT.payload_json.replace('"older"', '"newer"');
		const newerText = { ...OLDER_TEXT, clock_rev: 6, clock_updated_at: at(6) };
		await sendChange(deletion, { ...newerText, payload_json: title });

		const live = db.prepare("SELECT title FROM memory_items WHERE active = 1").pluck().all();
		expect(live).toEqual(["newer"]);
	});
});
