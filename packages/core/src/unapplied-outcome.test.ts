import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { idFrom } from "./memory-author-check-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";
import type { UnappliedReason } from "./unapplied-changes.js";
import { reasonForUnclearCopy, unappliedOutcome } from "./unapplied-outcome.js";

/** Typed by reason, so a new one also needs a line here. */
const EXPECTED: Record<UnappliedReason, "waits" | "left_out"> = {
	two_copies: "waits",
	several_copies: "waits",
	copies_not_settled: "left_out",
	unclear_move: "left_out",
	unclear_placement: "left_out",
	author_not_checked: "left_out",
	unreadable: "left_out",
	without_text: "left_out",
};

it.each(Object.entries(EXPECTED))("a change that is %s: %s", (reason, outcome) => {
	expect(unappliedOutcome(reason as UnappliedReason)).toBe(outcome);
});

describe("a change that could mean several copies", () => {
	const AUTHOR = "device-author";
	const MEMBER = "device-member";
	const KEY = idFrom(AUTHOR);
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => db.close());

	it.each([
		["the author's edit", {}, true],
		["the author's deletion", { op_type: "delete" }, true],
		["the author's move", { op_type: "reassign_scope" }, false],
		["another member's edit", { sender: MEMBER, writer: MEMBER }, false],
		["another member's deletion", { sender: MEMBER, writer: MEMBER, op_type: "delete" }, false],
		["the author's edit, passed on by a member", { sender: MEMBER }, false],
		["a member's edit, passed on by the author", { writer: MEMBER }, false],
		["an edit from an unnamed sender", { sender: null }, false],
		["an edit of an old memory that names no author", { entity_id: "old-memory" }, false],
	])("waits only when picking a copy settles it: %s", (_what, change, settled) => {
		const { sender, writer, ...item } = {
			sender: AUTHOR as string | null,
			writer: AUTHOR,
			op_type: "upsert",
			entity_id: KEY,
			...change,
		};
		for (const reason of ["two_copies", "several_copies"] as const)
			expect(reasonForUnclearCopy(db, reason, item, [sender, writer])).toBe(
				settled ? reason : "copies_not_settled",
			);
		expect(reasonForUnclearCopy(db, "unclear_move", item, [sender, writer])).toBe("unclear_move");
	});
});
