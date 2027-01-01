import "../../core/src/exchange-off-test-fixtures.js";
import { dirname, join } from "node:path";
import { MemoryStore, syncOnce } from "@codemem/core";
import { afterEach, expect, it, vi } from "vitest";
import { createPeerHttpExecutor } from "../../core/src/peer-http-client.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import { refreshTestScopeRows } from "../../core/src/scope-membership-cache-test-fixtures.js";
import {
	getSyncResetState,
	personalScopeGrantStatusForPeer,
} from "../../core/src/sync-replication.js";
import { createSyncChannelDispatcher } from "./sync-channel-dispatch.js";
import { ORIGIN, SCOPE, signedRequest } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

/*
 * An author marks a memory filed in a Team Space as private. The recipient is in the Team and in
 * the author's personal Space, so only the sender's snapshot filter keeps the memory from it. Each
 * test reads the bytes the author's device returned, since the recipient refuses such a page only
 * after it arrives. In one test the Projects are in the personal Space.
 */

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "fixture-group";

const cleanups: (() => unknown)[] = [];
const externalFetch = vi.fn(async () => {
	throw new Error("isolated");
});

afterEach(async () => {
	expect(externalFetch).not.toHaveBeenCalled();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	externalFetch.mockClear();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

type Fixture = Awaited<ReturnType<typeof passFixture>>;

/** Lets both devices into the author's personal Space, beside the Team Space they share. */
async function joinPersonalSpace(f: Fixture, actorId: string) {
	const scopeId = `personal:${actorId}`;
	const { localDeviceId, localPublicKey, peerDeviceId, peerPublicKey } = f.remote;
	for (const { db } of [f.remote.store, f.client]) {
		db.prepare(`INSERT INTO replication_scopes(scope_id, label, kind, authority_type, coordinator_id,
			group_id, membership_epoch, status, created_at, updated_at)
			SELECT ?, 'Personal', 'personal', authority_type, coordinator_id, group_id,
			membership_epoch, status, created_at, updated_at FROM replication_scopes WHERE scope_id = ?`).run(
			scopeId,
			SCOPE,
		);
		db.prepare(`INSERT INTO scope_memberships(scope_id, device_id, role, status, membership_epoch,
			updated_at) SELECT ?, device_id, role, status, membership_epoch, updated_at
			FROM scope_memberships WHERE scope_id = ?`).run(scopeId, SCOPE);
		await refreshTestScopeRows(db, {
			[localDeviceId]: localPublicKey,
			[peerDeviceId]: peerPublicKey,
		});
	}
	const grant = { peerDeviceId, actorId };
	expect(personalScopeGrantStatusForPeer(f.remote.store.db, grant).authorized).toBe(true);
}

/** Both devices, with the author's Projects in the Team Space or in the personal one. */
async function devices(filedIn: "team" | "personal" = "team") {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_INCLUDE", undefined);
	vi.stubEnv("CODEMEM_SYNC_PROJECTS_EXCLUDE", undefined);
	const f = await passFixture({ mode: "noise-direct" });
	cleanups.push(f.cleanup);
	const author = new MemoryStore(f.remote.store.dbPath, {
		keysDir: join(dirname(f.remote.store.dbPath), "local-keys"),
		runtimeSigningKey: { deviceId: f.remote.localDeviceId, publicKey: f.remote.localPublicKey },
	});
	cleanups.push(() => author.close());
	await joinPersonalSpace(f, author.actorId);
	vi.stubGlobal("fetch", externalFetch);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
	const scopeId = filedIn === "team" ? SCOPE : `personal:${author.actorId}`;
	for (const { db } of [f.remote.store, f.client])
		await confirmTestProjectSpaces(db, {
			coordinatorUrl: COORDINATOR,
			groupId: GROUP,
			records: { Alpha: scopeId, Beta: scopeId },
		});
	return { f, author };
}

function remember(author: MemoryStore, project: string, title = project): number {
	const session = author.startSession({
		cwd: "",
		project,
		user: "fixture",
		metadata: { project_name_source: "chosen" },
	});
	return author.remember(session, "decision", title, `${title} body`, 0.8, [], {
		visibility: "shared",
	});
}

/** The memories the recipient can read, with the revision it holds. */
function held(f: Fixture) {
	return f.client.db
		.prepare(`SELECT title || '/' || visibility || '/' || rev FROM memory_items
			WHERE active = 1 ORDER BY title`)
		.pluck()
		.all();
}

/** The recipient's row for Alpha: which memory it is, and its text. */
function heldAlpha(f: Fixture) {
	return f.client.db
		.prepare("SELECT id, import_key, body_text FROM memory_items WHERE title = 'Alpha'")
		.all();
}

/** Runs one sync pass on the recipient. Returns its Team result and all the author's device sent. */
async function pull(f: Fixture) {
	const replies: string[] = [];
	f.control.afterDispatch = (request, response) => {
		const { pathname, searchParams } = new URL(request.url);
		const body = new TextDecoder().decode(response.bodyBytes);
		replies.push(`${pathname} ${searchParams.get("scope_id")} ${body}`);
		return response;
	};
	const result = await syncOnce(f.client.db, f.remote.localDeviceId, [ORIGIN], {
		keysDir: f.remote.peerKeysDir,
		dbPath: f.client.dbPath,
		scanner: f.client.scanner,
		requestExecutor: createPeerHttpExecutor({ factory: f.factory }),
	});
	const team = result.perScopeResults?.find((scope) => scope.scope_id === SCOPE);
	const fromTeamSnapshot = replies.filter((reply) => reply.startsWith(`/v1/snapshot ${SCOPE} `));
	return { team, sent: replies.join("\n"), snapshots: fromTeamSnapshot.length };
}

it("a first Team snapshot and the pass after it send no private bytes, and deliver the rest", async () => {
	// Arrange
	const { f, author } = await devices();
	const alpha = remember(author, "Alpha");
	remember(author, "Beta");
	author.updateMemoryVisibilityForUser(alpha, "private");

	// Act
	const first = await pull(f);
	const second = await pull(f);

	// Assert
	expect.soft(first.snapshots).toBe(1);
	expect.soft(first.sent).toContain("Beta body");
	for (const pass of [first, second]) {
		expect.soft(pass.team?.ok, pass.team?.error).toBe(true);
		expect.soft(pass.sent).not.toContain("Alpha body");
	}
	expect(held(f)).toEqual(["Beta/shared/1"]);
});

it("the author's own Space sends what is shared and nothing private, also when it starts over", async () => {
	// Arrange
	const { f, author } = await devices("personal");
	const addPair = (when: string) => {
		const hidden = remember(author, "Alpha", `${when} hidden`);
		author.updateMemoryVisibilityForUser(hidden, "private");
		remember(author, "Beta", when);
	};
	addPair("First");

	// Act
	const sent = [(await pull(f)).sent];
	addPair("Later");
	sent.push((await pull(f)).sent);
	f.client.db.exec("DELETE FROM replication_cursors; DELETE FROM replication_cursors_v2;");
	sent.push((await pull(f)).sent);

	// Assert
	expect.soft(sent[0]).toContain("First body");
	expect.soft(sent[1]).toContain("Later body");
	expect.soft(sent[2]).toContain("Later body");
	expect.soft(sent.join()).not.toContain("hidden");
	expect(held(f)).toEqual(["First/shared/1", "Later/shared/1"]);
});

it.each([
	{ copy: "shared", mark: {} },
	// Releases before 0.52 accepted a private memory in a Team snapshot.
	{ copy: "private", mark: { visibility: "private", workspace_kind: "personal", rev: 2 } },
])("a later Team snapshot leaves the $copy copy the recipient already holds", async ({ mark }) => {
	// Arrange: the recipient read Alpha earlier, and must start the Team again.
	const { f, author } = await devices();
	const alpha = remember(author, "Alpha");
	await pull(f);
	for (const [column, value] of Object.entries(mark))
		f.client.db.prepare(`UPDATE memory_items SET ${column} = ?`).run(value);
	const earlier = held(f);
	expect(earlier).toHaveLength(1);
	const earlierAlpha = heldAlpha(f);
	expect(earlierAlpha).toMatchObject([{ body_text: "Alpha body" }]);
	author.updateMemoryVisibilityForUser(alpha, "private");
	remember(author, "Beta");
	f.client.db.exec("DELETE FROM replication_cursors; DELETE FROM replication_cursors_v2;");

	// Act
	const { team, sent, snapshots } = await pull(f);

	// Assert
	expect.soft(snapshots).toBe(1);
	expect.soft(team?.ok, team?.error).toBe(true);
	expect.soft(sent).not.toContain("Alpha body");
	expect.soft(heldAlpha(f)).toEqual(earlierAlpha);
	expect(held(f)).toEqual([...earlier, "Beta/shared/1"]);
});

it("signed requests for each page of a Team snapshot, and repeats of them, get no private bytes", async () => {
	// Arrange
	const { f, author } = await devices();
	const titles = ["One", "Two", "Three", "Four"];
	for (const title of titles) {
		remember(author, "Beta", title);
		author.updateMemoryVisibilityForUser(remember(author, "Alpha", `Hidden ${title}`), "private");
	}
	const dispatch = createSyncChannelDispatcher({ storeFactory: f.remote.storeFactory });
	const boundary = getSyncResetState(f.remote.store.db, SCOPE);
	const read = async (pageToken: string | null) => {
		const query = new URLSearchParams({
			scope_id: SCOPE,
			limit: "1",
			generation: String(boundary.generation),
			snapshot_id: boundary.snapshot_id,
			...(boundary.baseline_cursor && { baseline_cursor: boundary.baseline_cursor }),
			...(pageToken && { page_token: pageToken }),
		});
		const response = await dispatch(signedRequest(f.remote, { target: `/v1/snapshot?${query}` }));
		expect(response.status).toBe(200);
		return new TextDecoder().decode(response.bodyBytes);
	};

	// Act
	const pages: string[] = [];
	let token: string | null = null;
	do {
		const page = await read(token);
		expect(await read(token)).toBe(page);
		pages.push(page);
		token = JSON.parse(page).next_page_token;
	} while (token);

	// Assert
	const items = pages.flatMap((page) => JSON.parse(page).items as { payload_json: string }[]);
	const delivered = items.map((item) => JSON.parse(item.payload_json).title);
	expect.soft(pages.length).toBeGreaterThanOrEqual(titles.length);
	expect.soft(delivered.sort()).toEqual([...titles].sort());
	expect(pages.join("\n")).not.toContain("Hidden");
});
