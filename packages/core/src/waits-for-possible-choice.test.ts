/*
 * A change waits for a person only while choosing a copy ends the wait. Whether a text waits doesn't
 * show its author that this device holds a copy in a Space it lost.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { setCopyAside } from "./copies-set-aside.js";
import { chooseCopy, previewCopyChoice } from "./copy-choice.js";
import { ensureMemoryLocalCaptureSchema } from "./memory-local-capture.js";
import { recordProjectBoundaryMigration } from "./project-boundary-migration-records.js";
import { refuseDevice } from "./space-denial-test-fixtures.js";
import { MemoryStore } from "./store.js";
import { type ApplyReplicationOpsOptions, applyReplicationOps } from "./sync-replication.js";
import { insertTestSession, pairedSender } from "./test-utils.js";
import {
	AUTHOR,
	at,
	type Copy,
	ELSEWHERE,
	hold,
	KEY,
	LOCAL,
	NAMED,
	OTHER_PERSON,
	openSharingStore,
	SNAPSHOTS,
	THIRD,
} from "./two-copies-test-fixtures.js";
import { listedForCopyChoice } from "./unapplied-changes.js";
import { readUnappliedChanges, unappliedLines } from "./unapplied-changes-status.js";

vi.mock("./coordinator-settings.js", () => ({ coordinatorGap: () => null }));

/** The Space that this device lost its access to. */
const LOST = THIRD;
let directory: string;
let store: MemoryStore;
let sender: ApplyReplicationOpsOptions;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-possible-choice-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	const path = join(directory, "mem.sqlite");
	(await openSharingStore(path)).close();
	store = new MemoryStore(path, {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
	store.db.pragma("synchronous = OFF");
	sender = { ...pairedSender(store.db, AUTHOR), unappliedStream: NAMED };
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const run = (sql: string, ...values: unknown[]) => store.db.prepare(sql).run(...values);
const forget = (id: number) =>
	run("UPDATE memory_items SET active = 0, deleted_at = ? WHERE id = ?", at(3), id);
const endAccess = () =>
	run(
		"UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ? AND device_id = ?",
		LOST,
		LOCAL,
	);

const recordMove = (sourceScopeId: string, boundaryScopeId: string) =>
	recordProjectBoundaryMigration(store.db, {
		sourceScopeId,
		boundaryScopeId,
		state: "committed",
		generation: 1,
		additionalSourceScopeIds: [],
	});

/** The last one is an edit that says the memory is deleted. */
type Kind = "upsert" | "delete" | "upsert, deleted";

/** The author's text at this revision. A deletion says the same. */
const version = (key: string, rev: number) => ({
	entity_id: key,
	clock_device_id: AUTHOR,
	clock_rev: rev,
	clock_updated_at: at(rev),
	payload_json: JSON.stringify({
		kind: "discovery",
		title: "sent text",
		body_text: "sent",
		active: 1,
		deleted_at: null,
		visibility: "shared",
		scope_id: NAMED,
		origin_device_id: AUTHOR,
	}),
});

const deletedText = (key: string, rev: number) =>
	JSON.stringify({
		...JSON.parse(version(key, rev).payload_json),
		active: 0,
		deleted_at: at(rev),
	});

/** Sends the author's change, and gives the reason it is listed for now, if it is. */
function send(key: string, type: Kind, rev: number): string | null {
	run("DELETE FROM unapplied_changes");
	const change = {
		...version(key, rev),
		...(type === "upsert, deleted" && { payload_json: deletedText(key, rev) }),
		op_id: `${key}-${rev}`,
		entity_type: "memory_item",
		op_type: type === "delete" ? "delete" : "upsert",
		device_id: AUTHOR,
		created_at: at(rev),
		scope_id: NAMED,
	};
	// What a check says about a Space counts for one batch.
	const inboundScopeValidation = {
		peerDeviceId: AUTHOR,
		pinnedFingerprint: sender.admittedFingerprint,
	};
	const options = { ...sender, inboundScopeValidation };
	const { errors } = applyReplicationOps(store.db, [change], LOCAL, undefined, options);
	expect(errors).toEqual([]);
	const listed = store.db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
	return (listed[0] as string | undefined) ?? null;
}

const waits = (reason: string | null) => reason === "two_copies" || reason === "several_copies";

/** Uses this copy. False when that is refused. */
function choose(keepId: number): boolean {
	const found = previewCopyChoice(store, keepId);
	if (found.status !== "choice") return false;
	const { shown } = found.choice;
	return chooseCopy(store, { keepId, shown, now: at(4) }).status === "chosen";
}

interface State extends Omit<Copy, "title"> {
	is?: "forgotten" | "inactive" | "set aside";
}

const STATES: Record<string, State> = {
	here: {},
	"here, private": { private: true },
	elsewhere: { space: ELSEWHERE },
	"here, forgotten": { is: "forgotten" },
	"elsewhere, forgotten": { space: ELSEWHERE, is: "forgotten" },
	"elsewhere, inactive": { space: ELSEWHERE, is: "inactive" },
	lost: { space: LOST },
	"lost, forgotten": { space: LOST, is: "forgotten" },
	"elsewhere, private": { space: ELSEWHERE, private: true },
	"elsewhere, set aside": { space: ELSEWHERE, is: "set aside" },
};
/** Copies that the change isn't simply newer than, or that name their place. */
const SPECIAL: Record<string, State> = {
	"here, newer": { rev: 7 },
	"elsewhere, newer": { space: ELSEWHERE, rev: 7 },
	"here, placed": { placement: "placement-here" },
	"elsewhere, placed": { space: ELSEWHERE, placement: "placement-elsewhere" },
};

function keep({ is, ...copy }: State, key: string): number {
	const id = hold(store.db, { title: "stored", ...copy }, key);
	if (is === "forgotten") forget(id);
	if (is === "inactive") run("UPDATE memory_items SET active = 0 WHERE id = ?", id);
	if (is === "set aside") setCopyAside(store.db, id, at(3));
	return id;
}

/** They count like a forgotten copy elsewhere and a lost one, so only the pairs have them. */
const ONLY_IN_PAIRS = ["elsewhere, inactive", "lost, forgotten"];

/** Every combination of two and of three states, the same state more than once included. */
function combinations(): string[][] {
	const names = Object.keys(STATES);
	const pairs = names.flatMap((a, i) => names.slice(i).map((b) => [a, b]));
	const often = names.filter((name) => !ONLY_IN_PAIRS.includes(name));
	const threes = often.flatMap((a, i) =>
		often.slice(i).flatMap((b, j) => often.slice(i + j).map((c) => [a, b, c])),
	);
	return [...pairs, ...threes];
}

let lastKey = 0;
const nextKey = () => KEY.replace(/\d{12}$/, String(++lastKey).padStart(12, "0"));
const build = (names: readonly string[], key: string) =>
	names.map((name) => keep((STATES[name] ?? SPECIAL[name]) as State, key));

/** Whether the change is applied after the person picks one of the copies, whichever it is. */
const choiceApplies = (names: readonly string[], type: Kind): boolean =>
	names.some((_name, index) => {
		const key = nextKey();
		const ids = build(names, key);
		return choose(ids[index] as number) && send(key, type, 6) === null;
	});

const isLost = (name: string) => name.startsWith("lost");

describe("the author's change, for every combination of two and three copies", () => {
	it.each<[type: Kind, copies: number]>([
		["upsert", 2],
		["upsert", 3],
		["delete", 2],
		["delete", 3],
	])("waits exactly if a choice applies it: %s, %i copies", (type, copies) => {
		endAccess();
		const wrong: string[] = [];
		for (const names of combinations().filter(({ length }) => length === copies)) {
			// A lost copy still counts for a text, so a choice can end the wait without applying it.
			if (type === "upsert" && names.some(isLost)) continue;
			const key = nextKey();
			build(names, key);
			const reason = send(key, type, 5);
			if (reason && waits(reason) !== choiceApplies(names, type))
				wrong.push(`${names.join(" | ")}: ${reason}`);
		}
		expect(wrong).toEqual([]);
	});
});

/**
 * What the author sees of its change: whether it waits. If so, also whether it still does at the two
 * passes after the person chose a copy, for each copy that they can choose.
 */
function seenByAuthor(names: readonly string[], type: Kind): { waits: boolean; chosen: string[] } {
	const first = nextKey();
	build(names, first);
	if (!waits(send(first, type, 5))) return { waits: false, chosen: [] };
	const chosen = names.flatMap((name, index) => {
		const key = nextKey();
		const ids = build(names, key);
		if (!choose(ids[index] as number)) return [];
		return [`${name}: ${[1, 2].map(() => waits(send(key, type, 5)))}`];
	});
	return { waits: true, chosen };
}

/** Every one and every two readable copies. */
function readableSets(): string[][] {
	const names = [...Object.keys(STATES).filter((name) => !isLost(name)), ...Object.keys(SPECIAL)];
	const pairs = names.flatMap((a, i) => names.slice(i).map((b) => [a, b]));
	return [...names.map((name) => [name]), ...pairs];
}

/** The copies after whose choice the device reads again for a text that a snapshot left out. */
function readAgainAfter(names: readonly string[], type: Kind, deliver: Deliver): string[] {
	return names.filter((name, index) => {
		if (isLost(name)) return false;
		run("DELETE FROM unapplied_changes");
		const key = nextKey();
		const ids = build(names, key);
		const payload = type === "upsert, deleted" && { payload_json: deletedText(key, 5) };
		deliver(store.db, AUTHOR, [{ ...version(key, 5), ...payload, op_type: "upsert" }]);
		const listed = listedForCopyChoice(store.db, key).length > 0;
		return choose(ids[index] as number) && listed;
	});
}

it.each<[type: Kind, names: [string, string], moved: [] | [from: string, to: string]]>([
	["upsert", ["here", "elsewhere"], []],
	["upsert, deleted", ["here", "here, newer"], [NAMED, ELSEWHERE]],
	["upsert, deleted", ["here", "here, newer"], [ELSEWHERE, NAMED]],
])("reads again after a choice, also beside a lost copy: %s, %j", (type, names, [from, to]) => {
	endAccess();
	if (from && to) recordMove(from, to);
	const [, merge] = SNAPSHOTS[0];
	for (const lost of [[], ["lost"]])
		expect(readAgainAfter([...names, ...lost], type, merge)).toEqual(names);
});

/** In parts, because all of them together can take longer than one test may. */
describe.each([1, 2, 3])("a lost copy beside one or two others, part %i of 3", (part) => {
	const sets = readableSets().filter((_names, index) => index % 3 === part - 1);

	it.each<[type: Kind, when: string, moved: [] | [from: string, to: string]]>([
		["upsert", "as it is", []],
		["upsert, deleted", "after the Project moved away", [NAMED, ELSEWHERE]],
		["upsert, deleted", "after the Project moved here", [ELSEWHERE, NAMED]],
	])("isn't shown by reading again after a snapshot: %s, %s", (type, _when, [from, to]) => {
		endAccess();
		if (from && to) recordMove(from, to);
		const [, merge] = SNAPSHOTS[0];
		for (const names of sets) {
			const without = readAgainAfter(names, type, merge);
			expect([names, readAgainAfter([...names, "lost"], type, merge)]).toEqual([names, without]);
		}
	});

	it.each<[type: Kind, when: string, moved: [] | [from: string, to: string]]>([
		["upsert", "as it is", []],
		["delete", "as it is", []],
		["upsert", "after the Project moved away", [NAMED, ELSEWHERE]],
		["upsert", "after the Project moved here", [ELSEWHERE, NAMED]],
		["upsert, deleted", "after the Project moved away", [NAMED, ELSEWHERE]],
	])("isn't shown to the author by a wait: %s, %s", (type, _when, [from, to]) => {
		endAccess();
		if (from && to) recordMove(from, to);
		for (const names of sets) {
			const without = seenByAuthor(names, type);
			for (const lost of ["lost", "lost, forgotten"])
				expect([names, lost, seenByAuthor([...names, lost], type)]).toEqual([names, lost, without]);
			// Every wait can be ended.
			if (without.waits)
				expect([names, without.chosen]).toEqual([
					names,
					expect.arrayContaining([expect.stringMatching(/: false,false$/)]),
				]);
		}
	});
});

/** What a deletion by the author leaves of the readable copies, and why it is listed if it is. */
function afterDeletion(names: readonly string[], how: (key: string) => void): string {
	run("DELETE FROM unapplied_changes");
	const key = nextKey();
	build(names, key);
	how(key);
	const copies = store.db
		.prepare("SELECT scope_id, active FROM memory_items WHERE import_key = ? AND scope_id <> ?")
		.all(key, LOST);
	const listed = store.db.prepare("SELECT kind, reason FROM unapplied_changes").all();
	return JSON.stringify([copies, listed]);
}

describe("a copy in a Space that this device lost", () => {
	it.each<[string, (key: string) => void]>([
		["change", (key) => send(key, "delete", 5)],
		...SNAPSHOTS.map(([name, deliver]): [string, (key: string) => void] => [
			`${name} snapshot`,
			(key) => deliver(store.db, AUTHOR, [{ ...version(key, 5), op_type: "delete" }]),
		]),
	])("doesn't change what an author's deletion does: %s", (_how, how) => {
		endAccess();
		const others = combinations().filter((names) => !names.some((name) => name.startsWith("lost")));
		for (const names of others.filter(({ length }) => length === 2))
			expect([names, afterDeletion([...names, "lost"], how)]).toEqual([
				names,
				afterDeletion(names, how),
			]);
	});

	it("is named nowhere, and the text arrives once that copy is gone", () => {
		endAccess();
		const [here, , lost] = build(["here", "elsewhere", "lost"], KEY) as [number, number, number];
		run("UPDATE memory_items SET title = 'Title in the lost Space' WHERE id = ?", lost);
		expect(send(KEY, "upsert", 5)).toBe("two_copies");
		expect(previewCopyChoice(store, here)).toMatchObject({
			choice: { others: [{ space: { id: ELSEWHERE } }] },
		});
		expect(choose(here)).toBe(true);
		for (const _pass of [1, 2]) expect(send(KEY, "upsert", 5)).toBe("copies_not_settled");

		const { entries, ...report } = readUnappliedChanges(store.db, {
			visibleScopeIds: () => store.visibleScopeIds(),
			titleOf: (id) => store.get(id)?.title ?? null,
		});
		expect(entries).toEqual([]);
		expect(JSON.stringify(report)).not.toMatch(/lost Space|space-third|copies/);
		expect(unappliedLines(report)).toEqual([
			expect.stringMatching(/^1 change was not applied in Spaces not available on this device\./),
		]);

		run("DELETE FROM memory_items WHERE id = ?", lost);
		expect(send(KEY, "upsert", 5)).toBeNull();
	});
});

/** The readable copies that a snapshot of this deletion leaves in use, and the one in the lost Space. */
function leftBySnapshot(copies: readonly State[], writer: string, deliver: Deliver): string[] {
	const key = nextKey();
	const ids = copies.map((copy) => keep(copy, key));
	const deletion = { ...version(key, 5), op_type: "delete" as const, clock_device_id: writer };
	deliver(store.db, writer, [deletion]);
	const inUse = store.db
		.prepare("SELECT id FROM memory_items WHERE import_key = ? AND active = 1")
		.pluck()
		.all(key) as number[];
	return ids.flatMap((id, index) => (inUse.includes(id) ? [NAMES[index] as string] : []));
}
type Deliver = (typeof SNAPSHOTS)[number][1];
const NAMES = ["one", "other", "third", "lost"];

describe("two shared copies in the Space of a deletion, beside one in a lost Space", () => {
	beforeEach(endAccess);

	it("wait for a choice, so a start over leaves them alone too", () => {
		build(["here", "here", "lost"], KEY);
		expect(send(KEY, "delete", 5)).toBe("two_copies");
	});

	it.each(SNAPSHOTS)("go with the author's %s snapshot, and nothing else does", (how, deliver) => {
		const beside = (third: State): State[] => [{}, {}, third, { space: LOST }];
		const privateCopy = beside({ private: true });
		const newerCopy = beside({ rev: 7 });

		expect(leftBySnapshot(privateCopy, AUTHOR, deliver)).toEqual(["third", "lost"]);
		expect(leftBySnapshot(privateCopy, OTHER_PERSON, deliver)).toEqual(NAMES);
		// A replacing snapshot removes a newer shared copy too, with or without the lost one.
		const newer = leftBySnapshot(newerCopy, AUTHOR, deliver);
		expect(newer).toEqual(how === "merged" ? NAMES : ["lost"]);
		expect(leftBySnapshot(newerCopy.slice(0, 3), AUTHOR, deliver)).toEqual(
			newer.filter((name) => name !== "lost"),
		);
	});
});

/** Changes what is stored about this device's access, and gives a function that puts it back. */
function changeAccess(statements: readonly string[]): () => void {
	const tables = [
		"replication_scopes",
		"scope_memberships",
		"scope_membership_authorization_evidence",
		"scope_membership_cache_state",
	];
	for (const table of tables) run(`CREATE TEMP TABLE kept_${table} AS SELECT * FROM main.${table}`);
	for (const sql of statements)
		store.db.exec(
			sql.replace("$LOST", `scope_id = '${LOST}'`).replace("$HERE", `device_id = '${LOCAL}'`),
		);
	return () => {
		for (const table of tables) {
			run(`DELETE FROM main.${table}`);
			run(`INSERT INTO main.${table} SELECT * FROM temp.kept_${table}`);
			run(`DROP TABLE temp.kept_${table}`);
		}
	};
}
const NO_MEMBERSHIP = "DELETE FROM scope_memberships WHERE $LOST AND $HERE";

describe("a text beside a copy in a Space", () => {
	it.each<[what: string, statements: string[]]>([
		[
			"with no proof",
			["DELETE FROM scope_membership_authorization_evidence WHERE $LOST AND $HERE"],
		],
		[
			"that changed since",
			["UPDATE scope_memberships SET membership_epoch = 0 WHERE $LOST AND $HERE"],
		],
		[
			"of a coordinator that hasn't answered",
			[NO_MEMBERSHIP, "UPDATE scope_membership_cache_state SET last_success_at = NULL"],
		],
		[
			"of a coordinator that failed to answer",
			[NO_MEMBERSHIP, "UPDATE scope_membership_cache_state SET last_error = 'offline'"],
		],
	])("waits while access isn't known, and is offered afterwards: %s", (_what, statements) => {
		const ids = build(["here", "lost"], KEY);
		const restore = changeAccess(statements);
		expect(send(KEY, "upsert", 5)).toBe("two_copies");

		restore();

		expect(send(KEY, "upsert", 5)).toBe("two_copies");
		expect(previewCopyChoice(store, ids[0] as number)).toMatchObject({
			choice: { others: [{ space: { id: LOST } }] },
		});
		expect(choose(ids[0] as number)).toBe(true);
		expect(send(KEY, "upsert", 5)).toBeNull();
	});

	it.each<[what: string, statement: string]>([
		["that it was removed from", "UPDATE scope_memberships SET status = 'revoked'"],
		["that the coordinator's answer doesn't give it", "DELETE FROM scope_memberships"],
	])("is listed when this device has no access: %s", (_what, statement) => {
		build(["here", "lost"], KEY);
		run(`${statement} WHERE scope_id = ? AND device_id = ?`, LOST, LOCAL);
		expect(send(KEY, "upsert", 5)).toBe("copies_not_settled");
	});

	it.each<[what: string, prepare: (lost: number) => void]>([
		["was set aside", (lost) => setCopyAside(store.db, lost, at(3))],
		[
			"is in a Space that its author left too",
			() => run("UPDATE scope_memberships SET status = 'revoked' WHERE scope_id = ?", LOST),
		],
	])("waits when a lost copy doesn't count, because it %s", (_what, prepare) => {
		const [here, , lost] = build(["here", "elsewhere", "lost"], KEY) as [number, number, number];
		endAccess();
		prepare(lost);
		expect(send(KEY, "upsert", 5)).toBe("two_copies");
		expect(choose(here)).toBe(true);
		expect(send(KEY, "upsert", 5)).toBeNull();
	});

	it.each(SNAPSHOTS)("counts as lost for a %s snapshot too", (_how, deliver) => {
		recordMove(NAMED, LOST);
		const reasons = () => {
			run("DELETE FROM unapplied_changes");
			const key = nextKey();
			build(["here, forgotten", "here, forgotten", "lost"], key);
			deliver(store.db, AUTHOR, [{ ...version(key, 5), op_type: "delete" }]);
			return store.db.prepare("SELECT reason FROM unapplied_changes").pluck().all();
		};
		expect(reasons()).toEqual(["several_copies"]);
		const reasonsWhen = (statement: string) => {
			const restore = changeAccess([statement]);
			const found = reasons();
			restore();
			return found;
		};
		expect(reasonsWhen("DELETE FROM replication_scopes WHERE $LOST")).toEqual(["several_copies"]);
		expect(reasonsWhen("UPDATE replication_scopes SET status = 'archived' WHERE $LOST")).toEqual([
			"copies_not_settled",
		]);
		endAccess();
		expect(reasons()).toEqual(["copies_not_settled"]);
	});

	it("is listed when the coordinator refuses this device", () => {
		build(["here", "lost"], KEY);
		const [coordinatorId, groupId] = store.db
			.prepare("SELECT coordinator_id, group_id FROM replication_scopes WHERE scope_id = ?")
			.raw()
			.get(LOST) as [string, string];
		refuseDevice(store, { coordinatorId, groupId });
		expect(send(KEY, "upsert", 5)).toBe("copies_not_settled");
	});

	it("waits beside a copy in a Space that only this device has", () => {
		build(["here", "lost"], KEY);
		changeAccess([
			NO_MEMBERSHIP,
			"UPDATE replication_scopes SET authority_type = 'local' WHERE $LOST",
		]);
		expect(send(KEY, "upsert", 5)).toBe("two_copies");
	});
});

describe("a memory that was written on this device", () => {
	it.each(["with its present ID", "before it had one"])("waits for no choice: %s", (when) => {
		const here = store.remember(insertTestSession(store.db), "discovery", "written here", "text");
		const key = store.db.prepare("SELECT import_key FROM memory_items").pluck().get() as string;
		const received = hold(store.db, { title: "other" }, key);
		if (when === "before it had one") {
			ensureMemoryLocalCaptureSchema(store.db);
			run("INSERT INTO memory_local_capture VALUES (1, 'capture', ?)", at(1));
			run(`INSERT INTO memory_local_capture_adoption
				SELECT 'capture', device_id, public_key, fingerprint, created_at FROM sync_device`);
			for (const trigger of store.db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?")
				.pluck()
				.all("memory_source_bindings"))
				run(`DROP TRIGGER ${trigger}`);
			run("UPDATE memory_source_bindings SET source_device_id = 'capture'");
		}
		expect(previewCopyChoice(store, received)).toEqual({
			status: "written_here",
			use_instead: here,
		});
		for (const type of ["upsert", "delete"] as const) expect(waits(send(key, type, 5))).toBe(false);
	});
});
