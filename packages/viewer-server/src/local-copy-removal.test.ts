import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { feedLocalCopyRevision } from "@codemem/core/feed-contract";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { backfillScopeIds, ensureScopeBackfillScopes } from "../../core/src/scope-backfill.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "../../core/src/scope-membership-cache-test-fixtures.js";
import { GROUP_ID, insertScope } from "../../core/src/team-recovery-test-fixtures.js";
import { createApp } from "./index.js";
import type { ViewerAuthorityOptions } from "./viewer-authority.js";

/*
 * The Feed of a Viewer on this machine can remove one copy of someone else's pre-Spaces memory.
 * Every other Viewer, copy and out-of-date request must leave the database alone.
 */

const NOW = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const LOCAL = "device-local";
const AUTHOR = "device-author";
const REVIEW = "legacy-shared-review";
const SPACE = "space-a";
const PORT = 38888;
const PATH = "/api/memories/remove-local-copy";
const HASH = "a".repeat(64);
const OFFER = { feed: { version: 1, local_copy_removal: { revision: HASH } } };
const CLAIM = JSON.stringify({ ...OFFER, ...OFFER.feed, import_metadata: OFFER });

type Listener = ReturnType<ViewerAuthorityOptions["getListenerAddress"]>;
const HERE: Listener = { host: "127.0.0.1", port: PORT, address: "127.0.0.1" };

let directory: string;
let store: MemoryStore;
let sessionId: number;

beforeEach(async () => {
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_ACTOR_ID", "person-local");
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	directory = mkdtempSync(join(tmpdir(), "codemem-viewer-removal-"));
	store = new MemoryStore(join(directory, "mem.sqlite"), {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, LOCAL);
	ensureScopeBackfillScopes(store.db, NOW);
	insertScope(store.db, SPACE, GROUP_ID);
	store.db
		.prepare(
			`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch, updated_at)
			 VALUES (?, ?, 'member', 'active', 1, ?)`,
		)
		.run(SPACE, LOCAL, NOW);
	await refreshTestScopeRows(store.db);
	sessionId = store.startSession({ cwd: "/workspace/api", project: "api" });
});

afterEach(() => {
	store.close();
	rmSync(directory, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

type Fields = Record<string, string | number | null>;

/** A copy this device received from its author before Spaces. */
function receive(title: string, fields: Fields = {}): number {
	const row: Fields = {
		session_id: sessionId,
		kind: "discovery",
		title,
		body_text: `${title} is described well enough to list.`,
		created_at: NOW,
		updated_at: NOW,
		import_key: `${title}-${Object.values(fields).join("-")}`,
		origin_device_id: AUTHOR,
		actor_id: "person-author",
		actor_display_name: "Ada Author",
		visibility: "shared",
		metadata_json: "{}",
		rev: 1,
		active: 1,
		project: "api",
		scope_id: REVIEW,
		...fields,
	};
	const columns = Object.keys(row);
	return Number(
		store.db
			.prepare(
				`INSERT INTO memory_items(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			)
			.run(...Object.values(row)).lastInsertRowid,
	);
}

function change(id: number, fields: Fields) {
	const columns = Object.keys(fields);
	store.db
		.prepare(
			`UPDATE memory_items SET ${columns.map((name) => `${name} = ?`).join(", ")} WHERE id = ?`,
		)
		.run(...Object.values(fields), id);
}

const viewer = (
	authority: ViewerAuthorityOptions | undefined = { getListenerAddress: () => HERE },
) => createApp({ storeFactory: () => store, viewerAuthority: authority });
type Viewer = ReturnType<typeof viewer>;

function post(
	app: Viewer,
	body: unknown,
	options: { host?: string; headers?: HeadersInit; query?: string } = {},
) {
	const host = options.host ?? `127.0.0.1:${PORT}`;
	return app.request(`http://${host}${PATH}${options.query ?? ""}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Host: host, ...options.headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

async function list(app: Viewer, query = "?view=feed", host = `127.0.0.1:${PORT}`) {
	const response = await app.request(`http://${host}/api/observations${query}`, {
		headers: { Host: host },
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as { items: Record<string, unknown>[] }).items;
}

async function shownRevision(app: Viewer, id: number): Promise<string> {
	const revision = feedLocalCopyRevision((await list(app)).find((item) => item.id === id));
	if (!revision) throw new Error("The Feed doesn't offer the removal");
	return revision;
}

async function prepare(app: Viewer, id: number): Promise<string> {
	const response = await post(app, { memory_id: id, revision: await shownRevision(app, id) });
	const answer = (await response.json()) as { confirmation: string };
	expect(response.status, JSON.stringify(answer)).toBe(200);
	return answer.confirmation;
}

const isActive = (id: number) =>
	(store.db.prepare("SELECT active FROM memory_items WHERE id = ?").get(id) as { active: number })
		.active === 1;

/** Everything a refused request must leave alone. */
const everything = () =>
	["memory_items", "memory_copy_identities", "replication_op_copies", "replication_ops"].map(
		(table) => store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
	);

async function answerOf(response: Response) {
	return { status: response.status, body: await response.json() };
}

describe("the Feed", () => {
	it.each([REVIEW, null, ""])(
		"offers the removal of a readable copy in scope %j",
		async (scope_id) => {
			const id = receive("Shared copy", { scope_id });
			const before = everything();

			const item = (await list(viewer())).find((candidate) => candidate.id === id);

			expect(feedLocalCopyRevision(item)).toMatch(/^[a-f0-9]{64}$/);
			expect(everything()).toEqual(before);
		},
	);

	it("checks only copies that could be removed, and leaves other responses alone", async () => {
		const id = receive("Shared copy");
		receive("In a Space", { scope_id: SPACE });
		receive("Own memory", { actor_id: "person-local", origin_device_id: LOCAL });
		const read = vi.spyOn(store, "get");

		const raw = await list(viewer(), "");
		expect(read).not.toHaveBeenCalled();
		await list(viewer());

		expect(read.mock.calls).toEqual([[id]]);
		expect(raw).toHaveLength(3);
		for (const item of raw) expect(JSON.stringify(item)).not.toContain("local_copy_removal");
	});
});

describe("removing the copy", () => {
	it("shows the current copy, then removes only that one, and can be repeated", async () => {
		// Arrange
		const app = viewer();
		const id = receive("Shared copy");
		const sibling = receive("Shared copy", { import_key: "sibling" });
		// Act
		const prepared = await answerOf(
			await post(app, { memory_id: id, revision: await shownRevision(app, id) }),
		);
		const { confirmation } = prepared.body as { confirmation: string };
		// Assert: preparing changes no memory and returns only what a person can read. Nothing says who
		// wrote this copy, so it names nobody.
		expect(prepared).toEqual({
			status: 200,
			body: {
				status: "ready",
				confirmation: expect.stringMatching(/^[a-f0-9]{64}$/),
				revision: await shownRevision(app, id),
				memory: {
					kind: "discovery",
					title: "Shared copy",
					project: "api",
					created_at: NOW,
				},
			},
		});
		expect(isActive(id)).toBe(true);
		expect(await shownRevision(app, id)).toBeTruthy();
		// Act
		const removed = await post(app, { memory_id: id, confirmation });
		// Assert
		expect(removed.headers.get("Cache-Control")).toBe("no-store");
		expect(await answerOf(removed)).toEqual({ status: 200, body: { status: "removed" } });
		expect([isActive(id), isActive(sibling)]).toEqual([false, true]);
		expect((await list(app)).map((item) => item.id)).toEqual([sibling]);
		expect(store.db.prepare("SELECT * FROM replication_ops").all()).toEqual([]);
		// Act: the answer was lost, so the person tries both steps again.
		const after = everything();
		const again = { status: 200, body: { status: "already_removed" } };
		expect(await answerOf(await post(app, { memory_id: id, confirmation }))).toEqual(again);
		expect(await answerOf(await post(app, { memory_id: id, revision: HASH }))).toEqual(again);
		expect(everything()).toEqual(after);
	});
});

const rowOf = (id: number) =>
	store.db.prepare("SELECT * FROM memory_items WHERE id = ?").get(id) as Fields;
const identityOf = (id: number) =>
	store.db.prepare("SELECT copy_id FROM memory_copy_identities WHERE memory_id = ?").get(id);
const STALE = { status: 409, body: { error: "changed" } };

/** Stores another copy under the same ID, the same in every column but these. */
function replace(id: number, fields: Fields = {}) {
	const row = rowOf(id);
	store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
	receive("", { ...row, ...fields });
}

describe("a card whose copy was replaced or changed", () => {
	const setUp = async (identified: boolean) => {
		const app = viewer();
		const id = receive("Shared copy", { tags_text: "garden" });
		if (identified) await prepare(app, id);
		return { app, id, revision: await shownRevision(app, id) };
	};

	it.each<[string, { identified: boolean; edit: (id: number) => void }]>([
		[
			"another memory with the same ID, times and text",
			{ identified: false, edit: (id) => replace(id, { import_key: "another-memory" }) },
		],
		[
			"another memory like it, after the copy had an identity",
			{ identified: true, edit: (id) => replace(id, { import_key: "another-memory" }) },
		],
		[
			"another copy of the same memory, which has no identity yet",
			{ identified: true, edit: (id) => replace(id) },
		],
		["new tags only", { identified: false, edit: (id) => change(id, { tags_text: "orchard" }) }],
	])("isn't shown a confirmation for %s", async (_name, { identified, edit }) => {
		const { app, id, revision } = await setUp(identified);
		edit(id);
		const before = everything();

		expect(await answerOf(await post(app, { memory_id: id, revision }))).toEqual(STALE);

		expect(everything()).toEqual(before);
		expect(await shownRevision(app, id)).not.toBe(revision);
	});

	it.each([false, true])(
		"can't confirm another copy of the same memory that has its own identity (listed with one: %s)",
		async (identified) => {
			const { app, id, revision } = await setUp(identified);
			replace(id);
			const confirmation = await prepare(app, id);

			expect(await answerOf(await post(app, { memory_id: id, revision }))).toEqual(STALE);

			expect(await answerOf(await post(app, { memory_id: id, confirmation }))).toEqual({
				status: 200,
				body: { status: "removed" },
			});
		},
	);
});

describe("asking again about the same card", () => {
	it("works with the revision that came back, which the Feed then lists too", async () => {
		// Arrange
		const app = viewer();
		const id = receive("Shared copy");
		const listed = await shownRevision(app, id);
		expect(identityOf(id)).toBeUndefined();
		const ask = async (revision: string) =>
			(await (await post(app, { memory_id: id, revision })).json()) as Record<string, string>;
		// Act
		const first = await ask(listed);
		const again = await ask(String(first.revision));
		// Assert
		expect(identityOf(id)).toBeDefined();
		expect(again).toEqual(first);
		expect(await shownRevision(app, id)).toBe(first.revision);
		// The copy could have been replaced since a card listed it without an identity.
		expect(await answerOf(await post(app, { memory_id: id, revision: listed }))).toEqual(STALE);
	});

	it.each([null, ""])("works after sorting files a copy from scope %j", async (scope_id) => {
		const app = viewer();
		const id = receive("Shared copy", { scope_id });
		const revision = await shownRevision(app, id);

		backfillScopeIds(store.db);

		expect(rowOf(id).scope_id).toBe(REVIEW);
		expect((await post(app, { memory_id: id, revision })).status).toBe(200);
	});

	it("lets no other process write between checking the card and preparing the removal", async () => {
		const app = viewer();
		const id = receive("Shared copy");
		const revision = await shownRevision(app, id);
		const other = new Database(join(directory, "mem.sqlite"), { timeout: 0 });
		const ownership = store.buildOwnershipPredicate.bind(store);
		const writes: string[] = [];
		// Every read of the copy checks who owns it.
		vi.spyOn(store, "buildOwnershipPredicate").mockImplementation(() => {
			try {
				other.prepare("UPDATE memory_items SET title = title WHERE id = ?").run(id);
				writes.push("written");
			} catch (error) {
				writes.push((error as { code: string }).code);
			}
			return ownership();
		});

		const response = await post(app, { memory_id: id, revision });
		other.close();

		expect(response.status).toBe(200);
		expect(writes.length).toBeGreaterThan(1);
		expect(new Set(writes)).toEqual(new Set(["SQLITE_BUSY"]));
	});
});

describe("a request that is out of date", () => {
	const reuseId = (id: number, title: string) => {
		store.db.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
		receive(title, { id, import_key: "another-memory" });
	};

	it.each<[string, (id: number) => void]>([
		["has a newer version", (id) => change(id, { rev: 2, updated_at: LATER, body_text: "Newer." })],
		["has new text under the same version", (id) => change(id, { body_text: "Rewritten." })],
		["gave its ID to another memory", (id) => reuseId(id, "Another memory")],
		["gave its ID to a memory with the same title", (id) => reuseId(id, "Shared copy")],
	])("refuses one that %s, before and while confirming", async (_name, edit) => {
		// Arrange
		const app = viewer();
		const shown = receive("Shared copy", { body_text: "What the Feed showed." });
		const revision = await shownRevision(app, shown);
		edit(shown);
		// Act and assert
		expect(await answerOf(await post(app, { memory_id: shown, revision }))).toEqual(STALE);
		expect(isActive(shown)).toBe(true);
		// Arrange: this one changes while its confirmation is open.
		const open = receive("Shared copy", { body_text: "What was confirmed.", import_key: "open" });
		const confirmation = await prepare(app, open);
		edit(open);
		// Act and assert
		expect(await answerOf(await post(app, { memory_id: open, confirmation }))).toEqual(STALE);
		expect(isActive(open)).toBe(true);
	});

	it("refuses a copy when anything its card shows has changed", async () => {
		const app = viewer();
		const id = receive("Shared copy", { narrative: "Before.", facts: '["Before"]' });
		const revision = await shownRevision(app, id);
		const before = rowOf(id);

		for (const field of ["rev", "created_at", "updated_at", "kind", "project", "title"].concat([
			"subtitle",
			"body_text",
			"narrative",
			"facts",
			"tags_text",
			"actor_id",
			"actor_display_name",
			"origin_device_id",
			"origin_source",
			"trust_state",
			"import_key",
		])) {
			change(id, { [field]: field === "rev" ? 2 : `another ${field}` });
			const answer = await answerOf(await post(app, { memory_id: id, revision }));
			expect(answer, field).toEqual(STALE);
			change(id, { [field]: before[field] ?? null });
		}
		expect((await post(app, { memory_id: id, revision })).status).toBe(200);
	});

	it.each<[string, Fields]>([
		["this person's own memory", { actor_id: "person-local", origin_device_id: LOCAL }],
		["a memory in a Space", { scope_id: SPACE }],
		["a copy its author made private", { visibility: "private", workspace_kind: "personal" }],
		["a copy whose metadata claims it", { scope_id: SPACE, metadata_json: CLAIM }],
	])("neither offers nor removes %s", async (_name, fields) => {
		const memory_id = receive("Other memory", fields);
		const before = everything();
		const app = viewer();

		for (const item of await list(app)) expect(item.feed).not.toHaveProperty("local_copy_removal");
		expect(await answerOf(await post(app, { memory_id, revision: HASH }))).toEqual({
			status: 409,
			body: { error: "not_eligible" },
		});
		expect(everything()).toEqual(before);
	});

	it("answers the same for a missing copy and one this device can't read", async () => {
		const unreadable = receive("Secret title", { scope_id: "space-elsewhere" });
		const before = everything();

		for (const memory_id of [unreadable, 999_999])
			for (const step of [{ revision: HASH }, { confirmation: HASH }])
				expect(await answerOf(await post(viewer(), { memory_id, ...step }))).toEqual({
					status: 404,
					body: { error: "not_found" },
				});
		expect(everything()).toEqual(before);
	});

	it("refuses a copy filed in a Space while its confirmation is open", async () => {
		const app = viewer();
		const id = receive("Shared copy");
		const confirmation = await prepare(app, id);
		change(id, { scope_id: SPACE });

		const answer = await answerOf(await post(app, { memory_id: id, confirmation }));

		expect(answer).toEqual({ status: 409, body: { error: "not_eligible" } });
		expect(isActive(id)).toBe(true);
	});
});

describe("a request that can't be answered", () => {
	it.each<unknown>([
		"not json",
		null,
		{},
		{ memory_id: 1 },
		{ memory_id: "1", revision: HASH },
		{ memory_id: 0, revision: HASH },
		{ memory_id: 1.5, confirmation: HASH },
		{ memory_id: 1, confirmation: true },
		{ memory_id: 1, confirmation: HASH.toUpperCase() },
		{ memory_id: 1, revision: HASH, confirmation: HASH },
		{ memory_id: 1, confirmation: HASH, force: true },
	])("refuses the request %j", async (body) => {
		receive("Shared copy");
		const before = everything();

		expect(await answerOf(await post(viewer(), body))).toEqual({
			status: 400,
			body: { error: "invalid_request" },
		});
		expect(everything()).toEqual(before);
	});

	it("asks to try again while another process is writing", async () => {
		const app = viewer();
		const id = receive("Shared copy");
		const revision = await shownRevision(app, id);
		const confirmation = await prepare(app, id);
		store.db.pragma("busy_timeout = 1");
		const writer = new Database(join(directory, "mem.sqlite"));
		writer.exec("BEGIN IMMEDIATE");

		try {
			for (const step of [{ revision }, { confirmation }])
				expect(await answerOf(await post(app, { memory_id: id, ...step }))).toEqual({
					status: 503,
					body: { error: "busy" },
				});
		} finally {
			writer.close();
		}
		expect(isActive(id)).toBe(true);
	});

	it("hides the text of an unexpected error", async () => {
		const id = receive("Shared copy");
		vi.spyOn(store, "get").mockImplementation(() => {
			throw new Error("no such column: secret_path");
		});

		expect(await answerOf(await post(viewer(), { memory_id: id, revision: HASH }))).toEqual({
			status: 500,
			body: { error: "removal_failed" },
		});
	});

	it("doesn't act on a GET", async () => {
		const id = receive("Shared copy");
		const app = viewer();
		const confirmation = await prepare(app, id);

		const response = await app.request(
			`http://127.0.0.1:${PORT}${PATH}?memory_id=${id}&confirmation=${confirmation}`,
			{ headers: { Host: `127.0.0.1:${PORT}` } },
		);

		expect(response.status).toBe(404);
		expect(isActive(id)).toBe(true);
	});
});

describe("who may ask", () => {
	it.each<[string, ViewerAuthorityOptions | null]>([
		[
			"is on the network",
			{ getListenerAddress: () => ({ ...HERE, host: "0.0.0.0", address: "0.0.0.0" }) },
		],
		[
			"has a local name and a network address",
			{ getListenerAddress: () => ({ ...HERE, host: "localhost", address: "192.0.2.10" }) },
		],
		["has no known address", { getListenerAddress: () => ({ host: "127.0.0.1", port: PORT }) }],
		["passes no listener", null],
	])("offers and removes nothing on a Viewer that %s", async (_name, authority) => {
		// Arrange: the switch that opens other changes to the network doesn't open this one.
		vi.stubEnv("CODEMEM_VIEWER_ALLOW_NETWORK_ADMIN", "1");
		const id = receive("Shared copy");
		const revision = await shownRevision(viewer(), id);
		const confirmation = await prepare(viewer(), id);
		const before = everything();
		const app = createApp({ storeFactory: () => store, viewerAuthority: authority ?? undefined });
		// Act and assert
		for (const item of await list(app)) expect(item.feed).not.toHaveProperty("local_copy_removal");
		for (const step of [{ revision }, { confirmation }])
			expect(await answerOf(await post(app, { memory_id: id, ...step }))).toEqual({
				status: 403,
				body: { error: "local_viewer_required" },
			});
		expect(everything()).toEqual(before);
	});

	it("keeps the Host, Origin, target and listening checks", async () => {
		const id = receive("Shared copy");
		const confirmation = await prepare(viewer(), id);
		const before = everything();
		const request = { memory_id: id, confirmation };
		const listening = viewer({ getListenerAddress: () => null });

		const statuses = [
			await post(viewer(), request, { host: `attacker.example:${PORT}` }),
			await post(viewer(), request, { headers: { Origin: "https://attacker.example" } }),
			await post(viewer(), request, { query: "?db_path=/another/mem.sqlite" }),
			await post(listening, request),
		].map((response) => response.status);

		expect(statuses).toEqual([403, 403, 409, 403]);
		expect(everything()).toEqual(before);
	});
});
