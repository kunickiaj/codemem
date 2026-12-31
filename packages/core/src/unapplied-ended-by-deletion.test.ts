import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { idFrom } from "./memory-author-check-test-fixtures.js";
import { initTestSchema, insertTestPeer, insertTestSession } from "./test-utils.js";
import {
	endDeleted,
	noteUnappliedOp,
	recordingUnapplied,
	type UnappliedReason,
} from "./unapplied-changes.js";

const AUTHOR = "device-author";
const MEMBER = "device-member";
const SPACE = "space-team";
const STAMP = "2026-12-01T00:00:00.000Z";
const KEY = idFrom(AUTHOR);
const OLD_KEY = "old-memory";

let db: InstanceType<typeof Database>;
beforeEach(() => {
	db = new Database(":memory:");
	initTestSchema(db);
	for (const peer of [AUTHOR, MEMBER]) insertTestPeer(db, peer);
});
afterEach(() => db.close());

const op = (
	clock_rev: number,
	{ key = KEY, writer = AUTHOR, op_type = "upsert", side = "" } = {},
) => ({
	op_id: `${op_type}-${clock_rev}-${side}`,
	entity_id: key,
	op_type,
	clock_rev,
	clock_updated_at: STAMP,
	clock_device_id: writer,
	device_id: writer,
	payload_json: side ? JSON.stringify({ side }) : null,
});

const source = (peerDeviceId: string, stream = SPACE) =>
	({ peerDeviceId, stream, path: "pull" }) as const;

const count = () => db.prepare("SELECT COUNT(*) FROM unapplied_changes").pluck().get();

interface Case {
	reason?: UnappliedReason;
	listed?: ReturnType<typeof op>;
	from?: string;
	stream?: string;
	deletion?: ReturnType<typeof op>;
	sender?: string;
	liveIn?: string;
}

/** Lists a version, and then applies a deletion. Says whether the version is still listed. */
function staysListed({
	reason = "unclear_move",
	listed = op(3),
	from = AUTHOR,
	stream = SPACE,
	deletion = op(4, { op_type: "delete" }),
	sender = AUTHOR,
	liveIn,
}: Case): boolean {
	recordingUnapplied(db, () => noteUnappliedOp(db, source(from, stream), listed, reason));
	expect(count()).toBe(1);
	if (liveIn)
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			visibility, active, metadata_json, import_key, scope_id, rev)
			VALUES (?, 'discovery', 'Title', 'body', ?, ?, 'shared', 1, '{}', ?, ?, 9)`).run(
			insertTestSession(db),
			STAMP,
			STAMP,
			listed.entity_id,
			liveIn,
		);
	endDeleted(db, { peerDeviceId: sender, scopeId: SPACE }, deletion);
	return count() === 1;
}

const oldMemory = { key: OLD_KEY };
const deletes = { op_type: "delete" };

it.each<[string, Case]>([
	["an unclear move", { listed: op(3, { op_type: "reassign_scope", side: "new" }) }],
	["an unclear update", {}],
	["a change with two copies", { reason: "two_copies" }],
	["a change that a choice doesn't settle", { reason: "copies_not_settled" }],
	["an update without a text", { reason: "without_text" }],
	["an earlier deletion", { reason: "several_copies", listed: op(3, deletes) }],
	["an old memory", { listed: op(3, oldMemory), deletion: op(4, { ...oldMemory, ...deletes }) }],
	["a memory that is also live in another Space", { liveIn: "space-other" }],
])("the author's deletion ends the entry of %s", (_what, change) => {
	expect(staysListed(change)).toBe(false);
});

it.each<[string, Case]>([
	["a copy is still live in that Space", { liveIn: SPACE }],
	[
		"it was a move out of that Space",
		{ listed: op(3, { op_type: "reassign_scope", side: "old" }) },
	],
	["the listed version is newer than the deletion", { listed: op(5) }],
	["the change was refused for its author", { reason: "author_not_checked" }],
	["the change couldn't be read", { reason: "unreadable" }],
	["it was listed for another Space", { stream: "space-other" }],
	["it came from another device", { from: MEMBER }],
	["another device wrote the listed version", { listed: op(3, { writer: MEMBER }) }],
	[
		"another member deleted the memory",
		{
			from: MEMBER,
			sender: MEMBER,
			listed: op(3, { writer: MEMBER }),
			deletion: op(4, { ...deletes, writer: MEMBER }),
		},
	],
	["another device passed the deletion on", { from: MEMBER, sender: MEMBER }],
])("the entry stays when %s", (_what, change) => {
	expect(staysListed(change)).toBe(true);
});
