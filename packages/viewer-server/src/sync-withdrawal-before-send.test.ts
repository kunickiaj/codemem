import "../../core/src/exchange-off-test-fixtures.js";
import { dirname, join } from "node:path";
import { fingerprintPublicKey, type MemoryStore } from "@codemem/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCoordinatorApp } from "../../core/src/coordinator-api.js";
import { setupStore } from "../../core/src/coordinator-auth-store-test-fixtures.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import { refreshScopeMembershipCache } from "../../core/src/scope-membership-cache.js";
import { verifySignature } from "../../core/src/sync-auth.js";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import { getSyncChannelProgress } from "../../core/src/sync-channel-progress.js";
import { getReplicationCursor, setReplicationCursor } from "../../core/src/sync-replication.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";
import {
	isPageRequest,
	observePageReplies,
	type ScopedPage,
} from "./sync-withdrawal-test-fixtures.js";

const COORDINATOR = "https://coordinator.example.test";
const GROUP = "withdrawal-group";
const SPACES = { Alpha: "space-alpha", Other: "space-other" };
const INITIAL_CURSOR = "2025-01-01T00:00:00Z|initial";
type Project = keyof typeof SPACES;
type Mode = "relay" | "noise-direct";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

/** Two devices enrolled at a real coordinator, sharing both Spaces. */
async function sharedSpaces(mode: Mode) {
	const { store: coordinator, db } = setupStore("SQLite");
	cleanups.push(() => db.close());
	const f = await passFixture({ mode });
	cleanups.push(f.cleanup);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_URL", COORDINATOR);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUPS", GROUP);
	const { localDeviceId, localPublicKey, peerDeviceId, peerPublicKey } = f.remote;
	await coordinator.createGroup(GROUP);
	for (const [deviceId, publicKey] of [
		[localDeviceId, localPublicKey],
		[peerDeviceId, peerPublicKey],
	] as const)
		await coordinator.enrollDevice(GROUP, {
			deviceId,
			publicKey,
			fingerprint: fingerprintPublicKey(publicKey),
		});
	for (const scopeId of Object.values(SPACES)) {
		await coordinator.createScope({
			scopeId,
			groupId: GROUP,
			label: scopeId,
			kind: "team",
			membershipEpoch: 1,
			coordinatorId: COORDINATOR,
		});
		for (const deviceId of [localDeviceId, peerDeviceId])
			await coordinator.grantScopeMembership({
				deviceId,
				scopeId,
				effectId: `start:${scopeId}:${deviceId}`,
			});
	}
	vi.spyOn(coordinator, "close").mockResolvedValue(undefined);
	const app = createCoordinatorApp({
		storeFactory: () => coordinator,
		runtime: { adminSecret: () => "fixture", now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
	});
	vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
		app.request(new Request(input, init)),
	);
	return { ...f, coordinator };
}
type Fixture = Awaited<ReturnType<typeof sharedSpaces>>;

async function refresh(store: MemoryStore, keysDir: string, visible: Project[]) {
	const result = await refreshScopeMembershipCache(store.db, {
		remoteUrl: COORDINATOR,
		groupIds: [GROUP],
		keysDir,
		dbPath: store.dbPath,
	});
	expect(result.groups).toMatchObject([{ status: "refreshed" }]);
	await confirmTestProjectSpaces(store.db, {
		coordinatorUrl: COORDINATOR,
		groupId: GROUP,
		records: Object.fromEntries(visible.map((project) => [project, SPACES[project]])),
	});
}
const refreshSender = (f: Fixture) =>
	refresh(f.remote.store, join(dirname(f.remote.peerKeysDir), "local-keys"), ["Alpha", "Other"]);
const refreshReceiver = (f: Fixture, visible: Project[]) =>
	refresh(f.client, f.remote.peerKeysDir, visible);

function capture(store: MemoryStore, project: Project) {
	const session = store.startSession({
		cwd: "",
		project,
		user: "fixture",
		metadata: { project_name_source: "chosen" },
	});
	store.remember(session, "decision", project, `${project} memory`, 0.8, [], {
		visibility: "shared",
	});
}

async function readyToPull(options: { mode: Mode; page: ScopedPage }) {
	const f = await sharedSpaces(options.mode);
	await refreshSender(f);
	await refreshReceiver(f, ["Alpha", "Other"]);
	capture(f.remote.store, "Alpha");
	capture(f.remote.store, "Other");
	if (options.page === "/v1/ops")
		setReplicationCursor(
			f.client.db,
			f.remote.localDeviceId,
			{ lastApplied: INITIAL_CURSOR },
			SPACES.Alpha,
		);
	return f;
}

const alphaPage = (path: ScopedPage) => ({ path, scopeId: SPACES.Alpha });

/** Runs `change` once the sender has built its Alpha page but has not sent any of it. */
function afterPagePrepared(f: Fixture, page: ScopedPage, change: () => Promise<unknown>) {
	const prepared: string[] = [];
	f.control.afterDispatch = async (request, response) => {
		if (!isPageRequest(request, alphaPage(page))) return response;
		expect(response.status).toBe(200);
		prepared.push(Buffer.from(response.bodyBytes).toString());
		await change();
		return response;
	};
	return prepared;
}

function alphaProgress(f: Fixture) {
	const peer = f.remote.localDeviceId;
	return {
		cursor: getReplicationCursor(f.client.db, peer, SPACES.Alpha),
		completed: getSyncChannelProgress(f.client.db, peer, SPACES.Alpha),
	};
}
const memories = (store: MemoryStore, project: Project) =>
	store.db
		.prepare("SELECT body_text FROM memory_items WHERE scope_id = ? ORDER BY body_text")
		.pluck()
		.all(SPACES[project]);
const pull = (f: Fixture, project: Project) =>
	syncScopedChannelOnce({ ...f.options, scopeId: SPACES[project] });

const recipient = (f: Fixture) => ({
	deviceId: f.remote.peerDeviceId,
	scopeId: SPACES.Alpha,
	actorType: "admin" as const,
});
async function withdraw(f: Fixture) {
	const revoked = f.coordinator.revokeScopeMembership({ ...recipient(f), effectId: "withdraw" });
	expect(await revoked).toBe(true);
	await refreshSender(f);
}

const withdrawals = {
	"both devices know": async (f: Fixture) => {
		await withdraw(f);
		await refreshReceiver(f, ["Other"]);
	},
	"only the sender knows": withdraw,
	"a new grant is refused": async (f: Fixture) => {
		await withdraw(f);
		await expect(
			(async () =>
				f.coordinator.grantScopeMembership({ ...recipient(f), effectId: "grant-again" }))(),
		).rejects.toMatchObject({ code: "scope_membership_revoked" });
		await refreshSender(f);
		await refreshReceiver(f, ["Other"]);
	},
};
type Withdrawal = keyof typeof withdrawals;

const MODES: Mode[] = ["relay", "noise-direct"];
const PAGES: ScopedPage[] = ["/v1/ops", "/v1/snapshot"];
const channels = MODES.flatMap((mode) => PAGES.map((page) => ({ mode, page })));

describe.each(channels)("a prepared $page page over $mode", ({ mode, page }) => {
	it.each(Object.keys(withdrawals) as Withdrawal[])(
		"is replaced by a refusal once access is withdrawn and %s",
		async (withdrawal) => {
			// Arrange
			const f = await readyToPull({ mode, page });
			const before = alphaProgress(f);
			const replies = observePageReplies(alphaPage(page));
			const prepared = afterPagePrepared(f, page, () => withdrawals[withdrawal](f));
			// Act
			const result = await pull(f, "Alpha");
			f.control.afterDispatch = undefined;
			// Assert: the page held the memory, and the receiver got only the refusal.
			expect(prepared).toEqual([expect.stringContaining("Alpha memory")]);
			expect(replies).toEqual([[403, { error: "scope_rejected" }]]);
			expect(result).toMatchObject({ ok: false, opsIn: 0, opsOut: 0 });
			expect(memories(f.client, "Alpha")).toEqual([]);
			expect(alphaProgress(f)).toEqual(before);
			expect(await pull(f, "Other")).toMatchObject({ ok: true });
			expect(memories(f.client, "Other")).toEqual(["Other memory"]);
		},
	);

	it("arrives when access has not changed, including after another Space is withdrawn", async () => {
		const f = await readyToPull({ mode, page });
		const replies = observePageReplies(alphaPage(page));
		const prepared = afterPagePrepared(f, page, async () => {
			await f.coordinator.revokeScopeMembership({
				...recipient(f),
				scopeId: SPACES.Other,
				effectId: "withdraw-other",
			});
			await refreshSender(f);
		});

		const result = await pull(f, "Alpha");

		expect(prepared).toHaveLength(1);
		expect(replies).toEqual([[200, JSON.parse(prepared[0] ?? "")]]);
		expect(result).toMatchObject({ ok: true, opsIn: 1 });
		expect(memories(f.client, "Alpha")).toEqual(["Alpha memory"]);
		expect(await pull(f, "Other")).toMatchObject({ ok: false });
		expect(memories(f.client, "Other")).toEqual([]);
	});
});

/** What a person or another codemem process can do to a memory while its page waits to go out. */
const memoryChanges = {
	"it is forgotten": (f: Fixture) => {
		const id = f.remote.store.db.prepare("SELECT MAX(id) FROM memory_items WHERE scope_id = ?");
		f.remote.store.forget(id.pluck().get(SPACES.Alpha) as number);
	},
	"another process turns it private": (f: Fixture) =>
		elsewhere(f, "UPDATE memory_items SET visibility = 'private' WHERE scope_id = 'space-alpha'"),
	"another process excludes its Project for this device": (f: Fixture) =>
		elsewhere(f, `UPDATE sync_peers SET projects_exclude_json = '["Alpha"]'`),
};

function elsewhere(f: Fixture, sql: string) {
	const db = new Database(f.remote.store.dbPath);
	try {
		expect(db.prepare(sql).run().changes).toBeGreaterThan(0);
	} finally {
		db.close();
	}
}

describe.each(MODES)("a memory in prepared changes over %s", (mode) => {
	it.each(Object.keys(memoryChanges) as (keyof typeof memoryChanges)[])(
		"does not go out once %s, and the next pull goes on",
		async (change) => {
			const f = await readyToPull({ mode, page: "/v1/ops" });
			const before = alphaProgress(f);
			const replies = observePageReplies(alphaPage("/v1/ops"));
			const prepared = afterPagePrepared(f, "/v1/ops", async () => memoryChanges[change](f));

			const result = await pull(f, "Alpha");
			f.control.afterDispatch = undefined;

			expect(prepared).toEqual([expect.stringContaining("Alpha memory")]);
			expect(replies).toEqual([[503, { error: "transfer_paused" }]]);
			expect(result).toMatchObject({ ok: false, opsIn: 0 });
			expect(alphaProgress(f)).toEqual(before);
			expect(await pull(f, "Alpha")).toMatchObject({ ok: true });
			expect(memories(f.client, "Alpha")).not.toContain("Alpha memory");
		},
	);
});

it.each(MODES)(
	"a deletion still arrives over %s when its Project is excluded while its page waits",
	async (mode) => {
		const f = await readyToPull({ mode, page: "/v1/snapshot" });
		expect(await pull(f, "Alpha")).toMatchObject({ ok: true });
		expect(memories(f.client, "Alpha")).toEqual(["Alpha memory"]);
		const before = alphaProgress(f);
		memoryChanges["it is forgotten"](f);
		capture(f.remote.store, "Alpha");
		const exclude = memoryChanges["another process excludes its Project for this device"];
		const prepared = afterPagePrepared(f, "/v1/ops", async () => exclude(f));

		expect(await pull(f, "Alpha")).toMatchObject({ ok: true, opsIn: 1 });

		expect(prepared).toEqual([expect.stringContaining("Alpha memory")]);
		const stored = "SELECT active FROM memory_items WHERE scope_id = 'space-alpha'";
		expect(f.client.db.prepare(stored).pluck().all()).toEqual([0]);
		expect(alphaProgress(f)).toEqual(before);
	},
);
