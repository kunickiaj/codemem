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
	const SPACE = "space-named";
	const by = (...devices: Array<string | null>) => ({ devices, localDeviceId: "device-local" });
	let db: InstanceType<typeof Database>;
	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
	});
	afterEach(() => db.close());

	const addCopy = (scopeId: string, visibility = "shared") => {
		const session = db
			.prepare("INSERT INTO sessions(started_at) VALUES ('2026-01-01')")
			.run().lastInsertRowid;
		db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
			import_key, scope_id, visibility)
			VALUES (?, 'discovery', 'note', 'text', '2026-01-01', '2026-01-01', ?, ?, ?)`).run(
			session,
			KEY,
			scopeId,
			visibility,
		);
	};

	it.each<[what: string, copies: Array<[scopeId: string, visibility?: string]>, waits: boolean]>([
		["two shared copies there", [[SPACE], [SPACE]], true],
		["a private and a shared copy there", [[SPACE, "private"], [SPACE]], true],
		["one shared copy there", [[SPACE], ["space-other"]], true],
		[
			"two private copies there",
			[
				[SPACE, "private"],
				[SPACE, "private"],
			],
			false,
		],
		["only a private copy there", [[SPACE, "private"], ["space-other"]], false],
		["no copy there", [["space-other"], ["space-third"]], false],
	])("lets the author's deletion wait for a choice in its Space: %s", (_what, copies, waits) => {
		for (const copy of copies) addCopy(...copy);
		const deletion = { entity_id: KEY, op_type: "delete", scope_id: SPACE };

		expect(reasonForUnclearCopy(db, "two_copies", deletion, by(AUTHOR, AUTHOR))).toBe(
			waits ? "two_copies" : "copies_not_settled",
		);
	});

	it("lets the author's deletion wait when this device has no ID to check access with", () => {
		addCopy(SPACE);
		addCopy(SPACE);
		const deletion = { entity_id: KEY, op_type: "delete", scope_id: SPACE };
		const unnamed = { devices: [AUTHOR], localDeviceId: "" };
		expect(reasonForUnclearCopy(db, "two_copies", deletion, unnamed)).toBe("two_copies");
	});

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
		addCopy(SPACE);
		addCopy(SPACE);
		const { sender, writer, ...item } = {
			scope_id: SPACE,
			sender: AUTHOR as string | null,
			writer: AUTHOR,
			op_type: "upsert",
			entity_id: KEY,
			...change,
		};
		for (const reason of ["two_copies", "several_copies"] as const)
			expect(reasonForUnclearCopy(db, reason, item, by(sender, writer))).toBe(
				settled ? reason : "copies_not_settled",
			);
		expect(reasonForUnclearCopy(db, "unclear_move", item, by(sender, writer))).toBe("unclear_move");
	});
});
