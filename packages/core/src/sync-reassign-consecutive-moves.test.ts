import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyReplicationOps,
	parseReassignScopePayload,
	recordScopeReassignment,
} from "./sync-replication.js";
import { initTestSchema, pairedSender } from "./test-utils.js";
import type { ReplicationOp } from "./types.js";

/*
 * A receiver that filed the author's first move from a snapshot keeps the Space copy the move
 * retired beside the live Project copy. When the author moves the memory again, with no
 * snapshot of the next scope, the second move must leave exactly one live copy there.
 */

const NOW = "2026-12-01T10:00:00.000Z";
const AUTHOR = "device-author";
const RECEIVER = "device-receiver";
const KEY = "memory:key";
const SPACE = "space-home";
const PROJECT = "managed-project:garden";
const NEXT = "managed-project:orchard";

type Db = InstanceType<typeof Database>;
type Move = { oldSide: ReplicationOp; newSide: ReplicationOp };

function holdCopy(db: Db, scopeId: string): number {
	const session = db
		.prepare("INSERT INTO sessions(started_at, project) VALUES (?, 'garden')")
		.run(NOW);
	return Number(
		db
			.prepare(`INSERT INTO memory_items(
				session_id, kind, title, body_text, confidence, tags_text, active, created_at,
				updated_at, metadata_json, import_key, rev, visibility, scope_id, origin_device_id
			) VALUES (?, 'discovery', 'title', 'body', 0.8, '', 1, ?, ?, '{}', ?, 2, 'shared', ?, ?)`)
			.run(Number(session.lastInsertRowid), NOW, NOW, KEY, scopeId, AUTHOR).lastInsertRowid,
	);
}

/** The author moves its memory from the Space to the Project, then on to the next scope. */
function authorMoves(): { first: Move; second: Move } {
	const author = new Database(":memory:");
	try {
		initTestSchema(author);
		const memoryId = holdCopy(author, SPACE);
		const move = (operationId: string, oldScopeId: string, newScopeId: string) => {
			recordScopeReassignment(author, {
				operationId,
				memoryId,
				oldScopeId,
				newScopeId,
				deviceId: AUTHOR,
				createdAt: NOW,
			});
			const sides = author
				.prepare("SELECT * FROM replication_ops WHERE op_type = 'reassign_scope'")
				.all() as ReplicationOp[];
			const side = (name: "old" | "new") => {
				const op = sides.find((candidate) => {
					const payload = parseReassignScopePayload(candidate);
					return payload.operation_id === operationId && payload.side === name;
				});
				if (!op) throw new Error(`missing ${name} side of ${operationId}`);
				return op;
			};
			return { oldSide: side("old"), newSide: side("new") };
		};
		return {
			first: move("first-move", SPACE, PROJECT),
			second: move("second-move", PROJECT, NEXT),
		};
	} finally {
		author.close();
	}
}

/** A later edit from the author in the next scope, built from the second move's new side. */
function laterEdit(newSide: ReplicationOp): ReplicationOp {
	const payload = JSON.parse(newSide.payload_json ?? "{}") as Record<string, unknown>;
	delete payload.side;
	return {
		...newSide,
		op_id: "edit-after-second-move",
		op_type: "upsert",
		clock_rev: newSide.clock_rev + 1,
		clock_updated_at: "2026-12-01T10:30:00.000Z",
		payload_json: JSON.stringify({ ...payload, title: "edited" }),
	};
}

describe("a second move on a receiver that kept the first move's retired Space copy", () => {
	let db: Db;
	let moves: ReturnType<typeof authorMoves>;
	let spaceCopy: number;
	let projectCopy: number;

	beforeEach(() => {
		db = new Database(":memory:");
		initTestSchema(db);
		moves = authorMoves();
		spaceCopy = holdCopy(db, SPACE);
		projectCopy = holdCopy(db, PROJECT);
		const retired = receive(moves.first.oldSide);
		expect(retired).toMatchObject({ applied: 1, errors: [] });
	});

	afterEach(() => db.close());

	function receive(op: ReplicationOp) {
		return applyReplicationOps(db, [op], RECEIVER, undefined, pairedSender(db, AUTHOR));
	}

	function rows() {
		return db
			.prepare(
				"SELECT id, scope_id, active, title FROM memory_items WHERE import_key = ? ORDER BY id",
			)
			.all(KEY) as Array<{ id: number; scope_id: string; active: number; title: string }>;
	}

	function stored(op: ReplicationOp) {
		return db.prepare("SELECT 1 FROM replication_ops WHERE op_id = ?").get(op.op_id) !== undefined;
	}

	function expectOneLiveCopyInNext() {
		expect(rows().filter(({ active }) => active === 1)).toEqual([
			expect.objectContaining({ scope_id: NEXT }),
		]);
	}

	it.each([
		{ order: "the old side first", sides: ["oldSide", "newSide"] as const },
		{ order: "the new side first", sides: ["newSide", "oldSide"] as const },
	])(
		"ends with one live copy in the next scope with $order, and takes a later edit",
		({ sides }) => {
			const ops = sides.map((side) => moves.second[side]);
			const edit = laterEdit(moves.second.newSide);

			for (const op of ops) expect(receive(op).errors).toEqual([]);
			expectOneLiveCopyInNext();
			expect(receive(edit)).toMatchObject({ applied: 1, errors: [] });

			expectOneLiveCopyInNext();
			expect(rows().find(({ active }) => active === 1)?.title).toBe("edited");
			expect([...ops, edit].map(stored)).toEqual([true, true, true]);
		},
	);

	it("files the Project copy itself in the next scope and keeps the Space copy retired", () => {
		receive(moves.second.oldSide);
		receive(moves.second.newSide);

		expect(rows()).toEqual([
			expect.objectContaining({ id: spaceCopy, scope_id: SPACE, active: 0 }),
			expect.objectContaining({ id: projectCopy, scope_id: NEXT, active: 1 }),
		]);
	});

	/** The second move's new side with some move fields changed, still a valid op. */
	function alteredNewSide(change: Record<string, unknown>): ReplicationOp {
		const base = moves.second.newSide;
		const payload = { ...JSON.parse(base.payload_json ?? "{}"), ...change };
		return {
			...base,
			op_id: `altered-${Object.keys(change).join("-")}`,
			clock_rev: payload.revision,
			scope_id: payload.new_scope_id,
			payload_json: JSON.stringify({ ...payload, scope_id: payload.new_scope_id }),
		};
	}

	it.each([
		{ name: "another operation", change: { operation_id: "other-move" } },
		{ name: "another revision", change: { revision: 9 } },
		{ name: "another destination", change: { new_scope_id: "managed-project:other" } },
		{ name: "another source", change: { old_scope_id: SPACE } },
	])("still skips a new side from $name once both copies are retired", ({ change }) => {
		receive(moves.second.oldSide);
		const before = rows();
		const op = alteredNewSide(change);

		const result = receive(op);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(rows()).toEqual(before);
		expect(stored(op)).toBe(false);
	});

	it("still skips the first move's new side once the second move has retired both copies", () => {
		receive(moves.second.oldSide);
		const before = rows();

		const result = receive(moves.first.newSide);

		expect(result).toMatchObject({ applied: 0, skipped: 1, errors: [] });
		expect(rows()).toEqual(before);
		expect(stored(moves.first.newSide)).toBe(false);
	});
});
