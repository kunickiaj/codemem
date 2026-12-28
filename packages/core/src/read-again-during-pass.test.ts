import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readDeviceAnswers } from "./device-answers.js";
import type { DeviceQuestionKind } from "./device-questions.js";
import {
	change,
	type Db,
	FINGERPRINT,
	idFrom,
	pairingOf,
	SELF,
	SPACE,
	text,
} from "./memory-author-check-test-fixtures.js";
import { resumeProjectScopeSync } from "./project-scope-resume.js";
import { recordProjectScopeWithdrawal } from "./project-scope-withdrawal.js";
import { answerAsAda, LAPTOP, openUnconfirmedStore } from "./reassigned-device-test-fixtures.js";
import { SecretScanner } from "./secret-scanner.js";
import { readSnapshotResume } from "./snapshot-resume.js";
import * as syncAuth from "./sync-auth.js";
import type { RequestJsonExecutor } from "./sync-http-client.js";
import { syncScopedPeerPull } from "./sync-pass.js";
import { getReplicationCursor, setSyncResetState } from "./sync-replication.js";
import type { ReplicationOp, SyncMemorySnapshotItem } from "./types.js";

/*
 * The laptop's changed key is approved from another process while a pass runs that has refused its
 * memories before. What that pass has read may not count as read. The same goes for a stopped
 * Project that resumes, because a pass skips its changes until then.
 */

vi.mock("./memory-author-switch.js", () => ({ MEMORY_AUTHOR_CHECK_ENABLED: true }));

let db: Db;
beforeEach(async () => {
	vi.spyOn(syncAuth, "buildDirectPeerAuthHeaders").mockReturnValue({});
	db = await openUnconfirmedStore();
	db.exec(`INSERT INTO memory_author_keys(device_id, public_key, fingerprint, source, accepted_at)
		VALUES ('${LAPTOP}', 'other', 'other', 'paired', '2026-01-01')`);
});
afterEach(() => {
	vi.restoreAllMocks();
	db.close();
});

const idOf = (n: number) => `${idFrom(LAPTOP).slice(0, -1)}${n}`;
const written = (n: number): ReplicationOp =>
	change(LAPTOP, idOf(n), { payload: text(LAPTOP, { title: `memory ${n}` }), clock_rev: n });
const asItem = ({ entity_id, payload_json, ...op }: ReplicationOp): SyncMemorySnapshotItem => ({
	...{ entity_id, payload_json, op_type: "upsert", clock_rev: op.clock_rev },
	...{ clock_updated_at: op.clock_updated_at, clock_device_id: op.clock_device_id },
});
const cursorOf = ({ created_at, op_id }: ReplicationOp) => `${created_at}|${op_id}`;

function snapshotPage(ops: ReplicationOp[], params: URLSearchParams) {
	const page = Number(params.get("page_token") ?? 0);
	const next = page + 1 < ops.length ? String(page + 1) : null;
	const items = ops.slice(page, page + 1).map(asItem);
	return { items, has_more: next !== null, next_page_token: next };
}

function changesPage(ops: ReplicationOp[], params: URLSearchParams) {
	const since = params.get("since") ?? "";
	const op = ops.find((candidate) => cursorOf(candidate) > since);
	return { reset_required: false, ops: op ? [op] : [], next_cursor: op ? cursorOf(op) : null };
}

/**
 * The laptop with these memories in its history. One request brings one memory. `pruned` leaves only
 * its snapshot. `answerAt` answers the question, or runs `answer`, while the request with this number is
 * on its way, and the one with the number `failAt` fails.
 */
function laptop(
	ops: ReplicationOp[],
	{
		pruned = false,
		answerAt = 0,
		failAt = 0,
		asked = "approve_key" as DeviceQuestionKind,
		answer = () => expect(answerAsAda(db, LAPTOP, asked)).toBe(true),
		afterAnswer = () => {},
	} = {},
) {
	const last = ops.at(-1);
	const boundary = {
		...{ generation: 1, snapshot_id: "s", retained_floor_cursor: null },
		baseline_cursor: pruned && last ? cursorOf(last) : null,
	};
	setSyncResetState(db, boundary, SPACE);
	let requests = 0;
	const execute: RequestJsonExecutor = async (_method, url) => {
		if (++requests === answerAt) {
			answer();
			afterAnswer();
		}
		if (requests === failAt) throw new Error("connection lost");
		const { pathname, searchParams } = new URL(url);
		const page =
			pathname === "/v1/snapshot"
				? snapshotPage(ops, searchParams)
				: changesPage(pruned ? [] : ops, searchParams);
		return [200, { ...boundary, scope_id: SPACE, skipped: 0, ...page }];
	};
	const pass = (relay: Partial<Parameters<typeof syncScopedPeerPull>[1]> = {}) =>
		syncScopedPeerPull(db, {
			...{ peerDeviceId: LAPTOP, deviceId: SELF, baseUrl: "http://laptop.example.test:47337" },
			scope: {
				...{ scope_id: SPACE, label: SPACE, authority_type: "coordinator", membership_epoch: 1 },
				sync_reset: { ...boundary, scope_id: SPACE },
			},
			...{ requestExecutor: execute, scanner: new SecretScanner(), limit: 200 },
			...{ pinnedFingerprint: FINGERPRINT, pairingInstanceId: pairingOf(db, LAPTOP) },
			...relay,
		});
	const position = () => ({
		read: getReplicationCursor(db, LAPTOP, SPACE),
		page: readSnapshotResume(db, LAPTOP, {
			...{ ...boundary, scope_id: SPACE },
			...{ reset_required: true, reason: "initial_bootstrap" },
		}),
	});
	return { pass, position };
}

const held = () => db.prepare("SELECT title FROM memory_items ORDER BY title").pluck().all();
const NOTHING_READ = { read: [null, null], page: null };
const three = [written(1), written(2), written(3)];
const allThree = ["memory 1", "memory 2", "memory 3"];
/** A memory of this device, so that a snapshot is merged page by page. */
function writeHere(): void {
	db.prepare("INSERT OR IGNORE INTO sessions(id, started_at) VALUES (1, '2026-12-01')").run();
	const id = idFrom(SELF);
	db.prepare(`INSERT INTO memory_items(session_id, kind, title, body_text, created_at, updated_at,
		import_key, rev, active, visibility, scope_id, origin_device_id)
		SELECT 1, 'discovery', 'mine', '', '2026-12-01', '2026-12-01', ?, 1, 1, 'shared', ?, ?`).run(
		...[id, SPACE, SELF],
	);
}

it("refuses, moves on and never comes back when nobody answers", async () => {
	const { pass } = laptop(three, { pruned: true });
	for (const _pass of [1, 2, 3]) expect(await pass()).toMatchObject({ ok: true, opsIn: 0 });
	expect(held()).toEqual([]);
});

it.each([
	["is reading changes", { answerAt: 5 }, "changes"],
	["takes its first snapshot", { answerAt: 2, pruned: true }, "snapshot"],
])("reads everything from the start when the answer comes while it %s", async (_, options, how) => {
	const { pass, position } = laptop(three, options);
	// The snapshot has three pages, and each of the passes after it reads one change.
	const before = how === "changes" ? 2 : 0;
	for (let index = 0; index < before; index++) await pass();
	expect(held()).toEqual([]);
	expect(await pass()).toMatchObject({ ok: true });
	expect(position()).toEqual(NOTHING_READ);
	for (const _pass of [1, 2, 3, 4]) expect(await pass()).toMatchObject({ ok: true });
	expect(held()).toEqual(allThree);
	expect(position().read).not.toEqual(NOTHING_READ.read);
});

it.each([2, 3])("reads every page again when the answer comes with page %s", async (answerAt) => {
	writeHere();
	const { pass, position } = laptop(three, { answerAt, pruned: true });
	expect(await pass()).toMatchObject({ ok: true });
	expect(held()).not.toContain("memory 1");
	expect(position()).toEqual(NOTHING_READ);
	expect(await pass()).toMatchObject({ ok: true });
	expect(held()).toEqual([...allThree, "mine"]);
	expect(position().read[0]).toBe(cursorOf(three[2] as ReplicationOp));
});

it("doesn't go on from a later page when the pass stops after the answer", async () => {
	writeHere();
	const { pass, position } = laptop(three, { answerAt: 2, failAt: 3, pruned: true });
	expect(await pass()).toMatchObject({ ok: false });
	expect(position()).toEqual(NOTHING_READ);
	expect(await pass()).toMatchObject({ ok: true });
	expect(held()).toEqual([...allThree, "mine"]);
});

it("starts over as well when the laptop was confirmed as an own device", async () => {
	const { pass, position } = laptop(three, { answerAt: 5, asked: "confirm_own_device" });
	for (const _pass of [1, 2, 3]) expect(await pass()).toMatchObject({ ok: true });
	expect(position()).toEqual(NOTHING_READ);
});

it("starts over as well when the confirmation has ended again before the pass does", async () => {
	const { pass, position } = laptop(three, {
		...{ answerAt: 5, asked: "confirm_own_device" },
		afterAnswer: () => db.exec("DELETE FROM own_device_grants"),
	});
	for (const _pass of [1, 2, 3]) expect(await pass()).toMatchObject({ ok: true });
	expect(position()).toEqual(NOTHING_READ);
});

it("saves nothing for a relay pass that started before the answer", async () => {
	const { pass, position } = laptop(three);
	const deviceAnswers = readDeviceAnswers(db);
	expect(answerAsAda(db, LAPTOP, "approve_key")).toBe(true);
	expect(await pass({ deviceAnswers, completedNullBaseline: true })).toMatchObject({ ok: true });
	expect(position()).toEqual(NOTHING_READ);
});

it("saves its position when it records the first key of a device", async () => {
	db.exec("DELETE FROM memory_author_keys");
	const { pass, position } = laptop(three, { pruned: true });
	expect(await pass()).toMatchObject({ ok: true, opsIn: 3 });
	expect(db.prepare("SELECT source FROM memory_author_keys").all()).toHaveLength(1);
	expect(position().read[0]).toBe(cursorOf(three[2] as ReplicationOp));
});

it("reads a stopped Project from the start when it resumes while a pass waits for changes", async () => {
	db.exec("DELETE FROM memory_author_keys");
	const now = "2026-12-10T00:00:00.000Z";
	const project = { scopeId: SPACE, canonicalProjectIdentity: "project", groupId: "group-1", now };
	const resume = () => resumeProjectScopeSync(db, { scopeId: SPACE, deviceId: SELF, now });
	const ops = three.slice(0, 1);
	const { pass, position } = laptop(ops, {
		answerAt: 4,
		answer: () => expect(resume()).toMatchObject({ resumed: true }),
	});
	for (const _pass of [1, 2]) await pass();
	ops.push(...three.slice(1));
	recordProjectScopeWithdrawal(db, project);
	await pass();
	expect(held()).toEqual(["memory 1"]);
	expect(position().read[0]).toBe(cursorOf(three[1] as ReplicationOp));
	expect(await pass()).toMatchObject({ ok: true });
	expect(position()).toEqual(NOTHING_READ);
	for (const _pass of [1, 2, 3]) expect(await pass()).toMatchObject({ ok: true });
	expect(held()).toEqual(allThree);
});
