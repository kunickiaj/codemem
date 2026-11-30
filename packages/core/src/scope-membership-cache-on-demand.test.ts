import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ed25519KeyId } from "./coordinator-ed25519-key-id.js";
import { CANONICAL_PUBLIC_KEY } from "./coordinator-ed25519-key-id-test-fixtures.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import { connect } from "./db.js";
import { relayPeerScopes } from "./relay-peer-reachability.js";
import {
	refreshConfiguredScopeMembershipCache,
	refreshProjectMovesBeforeSync,
	refreshScopeMembershipCache,
} from "./scope-membership-cache.js";
import {
	cacheMember,
	cacheScope,
	cacheTime,
	cacheWireSnapshot,
} from "./scope-membership-cache-test-fixtures.js";
import { prepareScopeServingStore } from "./scope-serving-proof-store.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { requestJson } from "./sync-http-client.js";
import { ensureDeviceIdentity } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";
import {
	forgetTransitionedTransferWindows,
	isTransitionedScope,
	transitionedTransferAllowed,
} from "./transitioned-transfer-window.js";

vi.mock("./sync-http-client.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./sync-http-client.js")>()),
	requestJson: vi.fn(),
}));

const coordinatorId = "https://coord.example.test";
const config = {
	...readCoordinatorSyncConfig({}),
	syncEnabled: true,
	syncCoordinatorUrl: coordinatorId,
	syncCoordinatorGroups: ["group-a"],
	syncCoordinatorAdminSecret: "test-secret",
};
const request = vi.mocked(requestJson);
let directory: string;
let db: ReturnType<typeof connect>;
let dbPath: string;
let keysDir: string;
let snapshot: ReturnType<typeof cacheWireSnapshot>;
const scope = cacheScope({ coordinator_id: coordinatorId, kind: "managed_project" });

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(cacheTime));
	vi.stubEnv("CODEMEM_SYNC_KEY_STORE", "file");
	directory = mkdtempSync(join(tmpdir(), "codemem-demand-refresh-"));
	dbPath = join(directory, "mem.sqlite");
	keysDir = join(directory, "keys");
	db = connect(dbPath);
	initTestSchema(db);
	const [localId] = ensureDeviceIdentity(db, { keysDir });
	const localKey = db.prepare("SELECT public_key FROM sync_device").pluck().get() as string;
	db.prepare(
		"INSERT INTO sync_peers(peer_device_id, public_key, pinned_fingerprint, created_at) VALUES (?, ?, ?, ?)",
	).run("peer-a", CANONICAL_PUBLIC_KEY, fingerprintPublicKey(CANONICAL_PUBLIC_KEY), cacheTime);
	snapshot = cacheWireSnapshot(scope, [cacheMember(scope, localId), cacheMember(scope, "peer-a")]);
	const local = snapshot.items.find((item) => item.membership.device_id === localId);
	if (!local?.enrollment) throw new Error("Missing synthetic local authorization");
	const keyId = await ed25519KeyId(localKey);
	if (!keyId) throw new Error("Invalid synthetic authorization key");
	snapshot = {
		...snapshot,
		items: snapshot.items.map((item) =>
			item === local
				? {
						...local,
						enrollment: {
							...local.enrollment,
							public_key: localKey,
							fingerprint: fingerprintPublicKey(localKey),
						},
						key_id: keyId,
					}
				: item,
		),
	};
	request.mockImplementation(
		async (_method, url) =>
			[200, url.includes("/members?") ? snapshot : catalogueOrMoves(url)] as Awaited<
				ReturnType<typeof requestJson>
			>,
	);
	const seeded = await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath });
	expect(seeded, JSON.stringify(seeded)).toMatchObject({ status: "refreshed" });
	request.mockClear();
});

function catalogueOrMoves(url: string) {
	if (url.includes("/project-moves?")) return { moves: [] };
	return { version: 1, items: [scope] };
}

afterEach(() => {
	db.close();
	rmSync(directory, { recursive: true, force: true });
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("Project move startup refresh", () => {
	it.each([404, 501, 503])(
		"treats a coordinator without a move log (%i) as no moves",
		async (status) => {
			request.mockImplementation(async (_method, url) => {
				if (url.includes("/project-moves?")) return [status, { error: "unavailable" }];
				return [200, url.includes("/members?") ? snapshot : catalogueOrMoves(url)] as Awaited<
					ReturnType<typeof requestJson>
				>;
			});
			expect(
				(
					await refreshConfiguredScopeMembershipCache(
						db,
						{ ...config, syncBoundaryMigrationEnabled: true },
						{ keysDir, dbPath },
					)
				).status,
			).toBe("refreshed");
			expect(request.mock.calls.some(([, url]) => url.includes("/project-moves?"))).toBe(true);
		},
	);

	it.each(["failure", "timeout"])(
		"starts after the first refresh attempt ends in %s",
		async (outcome) => {
			request.mockImplementation(async (_method, _url, options) => {
				if (outcome === "failure") throw new Error("coordinator offline");
				const signal = options?.signal;
				if (!signal) throw new Error("missing refresh deadline");
				return new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
				);
			});
			await refreshProjectMovesBeforeSync(
				db,
				{ ...config, syncBoundaryMigrationEnabled: true },
				{ keysDir, dbPath, timeoutMs: 50 },
			);
			expect(request).toHaveBeenCalledOnce();
			if (outcome === "timeout") expect(request.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
		},
	);
});

describe("on-demand scope authorization", () => {
	it("reads the group's move log with the current device's signature", async () => {
		const older = { ...scope, scope_id: "team:group-a:default", kind: "team_default" };
		const sourceSnapshot = {
			...snapshot,
			scope: older,
			items: snapshot.items.map((item) => ({
				...item,
				membership: {
					...item.membership,
					scope_id: older.scope_id,
				},
			})),
		};
		request.mockImplementation(async (_method, url) => {
			if (url.includes("/v1/project-moves?")) return [200, { moves: [] }];
			if (url.includes("/members?"))
				return [200, url.includes(encodeURIComponent(older.scope_id)) ? sourceSnapshot : snapshot];
			return [200, { version: 1, items: [scope, older] }];
		});

		expect(
			(await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath })).status,
		).toBe("refreshed");

		expect(request).toHaveBeenCalledWith(
			"GET",
			`${coordinatorId}/v1/project-moves?group_id=group-a`,
			expect.objectContaining({
				redirect: "error",
				headers: expect.objectContaining({
					"X-Opencode-Device": db.prepare("SELECT device_id FROM sync_device").pluck().get(),
					"X-Opencode-Signature": expect.stringMatching(/^v2:/u),
				}),
			}),
		);
	});

	it("revalidates the 61-second stale cache before the next 120-second daemon tick", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 61_000));
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).toHaveBeenCalledTimes(3);
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(1);
	});

	it("does not make a coordinator request while configured authorization is fresh", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 59_000));
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).not.toHaveBeenCalled();
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(1);
	});

	it("preserves the daemon's unconditional refresh behavior", async () => {
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath });
		expect(request).toHaveBeenCalledTimes(3);
	});

	it("ignores stale cache records for authorities that are not configured", async () => {
		db.prepare(`INSERT INTO scope_membership_cache_state
			(coordinator_id, group_id, last_refresh_at, last_success_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(
			"https://other.example.test",
			"old-group",
			"2026-01-01",
			"2026-01-01",
			"2026-01-01",
		);
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).not.toHaveBeenCalled();
	});

	it("does not initialize a missing local identity during on-demand refresh", async () => {
		db.prepare("DELETE FROM sync_device").run();
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).not.toHaveBeenCalled();
		expect(db.prepare("SELECT COUNT(*) AS count FROM sync_device").get()).toEqual({ count: 0 });
	});

	it("leaves relay unavailable when coordinator revalidation fails", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 61_000));
		request.mockRejectedValue(new Error("synthetic coordinator unavailable"));
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
		const row = db.prepare("SELECT last_success_at FROM scope_membership_cache_state").get();
		expect(row).toEqual({ last_success_at: cacheTime });
	});

	it("does not restore a peer that the fresh snapshot removes", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 61_000));
		snapshot = {
			...snapshot,
			items: snapshot.items.filter((item) => item.membership.device_id !== "peer-a"),
		};
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).toHaveBeenCalledTimes(3);
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
	});

	it("does not authorize relay from malformed fresh enrollment evidence", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 61_000));
		snapshot = {
			...snapshot,
			items: snapshot.items.map((item) => ({ ...item, key_id: "0".repeat(64) })),
		};
		const refreshed = await refreshConfiguredScopeMembershipCache(db, config, {
			keysDir,
			dbPath,
			onlyIfStale: true,
		});
		expect(refreshed.status).toBe("stale");
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
	});
});

describe("on-demand refresh of a transitioned group", () => {
	/** A coordinator that echoes the nonce each signed request carries. */
	function echoingCoordinator() {
		request.mockImplementation(async (_method, url, options) => {
			const nonce = (options?.headers as Record<string, string> | undefined)?.["X-Opencode-Nonce"];
			const body = url.includes("/members?") ? snapshot : catalogueOrMoves(url);
			return [200, { ...body, request_nonce: nonce }] as Awaited<ReturnType<typeof requestJson>>;
		});
	}

	beforeEach(() => {
		prepareScopeServingStore(
			db,
			{ coordinatorId, groupId: "group-a", generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62" },
			[],
		);
		forgetTransitionedTransferWindows();
		echoingCoordinator();
	});

	it("refreshes a fresh cache when this process has no window yet", async () => {
		vi.setSystemTime(new Date(Date.parse(cacheTime) + 59_000));
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
		const result = await refreshConfiguredScopeMembershipCache(db, config, {
			keysDir,
			dbPath,
			onlyIfStale: true,
		});
		expect(result.status).toBe("refreshed");
		expect(request).toHaveBeenCalledTimes(3);
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(1);
		request.mockClear();
		await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath, onlyIfStale: true });
		expect(request).not.toHaveBeenCalled();
	});

	it("does not open the window from answers that echo another request's nonce", async () => {
		request.mockImplementation(
			async (_method, url) =>
				[
					200,
					{
						...(url.includes("/members?") ? snapshot : { version: 1, items: [scope] }),
						request_nonce: "a-cached-nonce",
					},
				] as Awaited<ReturnType<typeof requestJson>>,
		);
		const result = await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath });
		expect(result.status).toBe("stale");
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
	});
});

describe("a transitioned group's refresh over plain HTTP", () => {
	it("is refused even when a stale answer echoes the matching nonce", async () => {
		prepareScopeServingStore(
			db,
			{ coordinatorId, groupId: "group-a", generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62" },
			[],
		);
		forgetTransitionedTransferWindows();
		// Anyone on the path can copy the request's nonce into an earlier answer.
		request.mockImplementation(async (_method, url, options) => {
			const nonce = (options?.headers as Record<string, string> | undefined)?.["X-Opencode-Nonce"];
			const body = url.includes("/members?") ? snapshot : catalogueOrMoves(url);
			return [200, { ...body, request_nonce: nonce }] as Awaited<ReturnType<typeof requestJson>>;
		});
		const result = await refreshScopeMembershipCache(db, {
			coordinatorId,
			groupIds: ["group-a"],
			remoteUrl: "http://coord.example.test",
			keysDir,
			dbPath,
		});
		expect(result).toMatchObject({ status: "stale" });
		expect(result.groups[0]?.error).toContain("HTTPS");
		expect(request).not.toHaveBeenCalled();
		expect(relayPeerScopes(db, "peer-a", coordinatorId)).toHaveLength(0);
	});
});

describe("a transitioned group under a coordinator URL override", () => {
	const recordedAuthorities = () => ({
		scope: db
			.prepare("SELECT coordinator_id, group_id FROM replication_scopes WHERE scope_id = ?")
			.get(scope.scope_id),
		members: db
			.prepare("SELECT DISTINCT coordinator_id, group_id FROM scope_memberships WHERE scope_id = ?")
			.all(scope.scope_id),
	});
	const peer = { deviceId: "peer-a", expectedPublicKey: CANONICAL_PUBLIC_KEY };

	beforeEach(() => {
		prepareScopeServingStore(
			db,
			{ coordinatorId, groupId: "group-a", generation: "ddc460b1-6dd8-4489-ab5c-799c2319af62" },
			[],
		);
		forgetTransitionedTransferWindows();
		// Every answer names the scope's original authority and echoes the request's nonce.
		request.mockImplementation(async (_method, url, options) => {
			const nonce = (options?.headers as Record<string, string> | undefined)?.["X-Opencode-Nonce"];
			const body = url.includes("/members?") ? snapshot : catalogueOrMoves(url);
			return [200, { ...body, request_nonce: nonce }] as Awaited<ReturnType<typeof requestJson>>;
		});
	});

	it.each([
		["a plain HTTP URL", "http://coord.example.test"],
		["the same host over plain HTTP with a path", "http://coord.example.test/v1"],
	])("refuses %s before fetching and leaves the scope's authority alone", async (_label, url) => {
		const before = recordedAuthorities();

		const result = await refreshConfiguredScopeMembershipCache(
			db,
			{ ...config, syncCoordinatorUrl: url },
			{ keysDir, dbPath },
		);

		expect(result.status).toBe("stale");
		expect(result.groups[0]?.error).toContain("HTTPS");
		expect(request).not.toHaveBeenCalled();
		expect(recordedAuthorities()).toEqual(before);
		expect(recordedAuthorities().scope).toEqual({
			coordinator_id: coordinatorId,
			group_id: "group-a",
		});
		expect(isTransitionedScope(db, { ...scope, coordinator_id: url })).toBe(true);
		expect(transitionedTransferAllowed(db, scope.scope_id, peer)).toBe(false);
	});

	it("refuses an HTTPS override whose answers name the recorded authority, and stores nothing", async () => {
		const before = recordedAuthorities();

		const result = await refreshConfiguredScopeMembershipCache(
			db,
			{ ...config, syncCoordinatorUrl: "https://other.example.test" },
			{ keysDir, dbPath },
		);

		expect(request).toHaveBeenCalled();
		expect(result.status).toBe("stale");
		expect(recordedAuthorities()).toEqual(before);
		expect(transitionedTransferAllowed(db, scope.scope_id, peer)).toBe(false);
	});

	it("still renews the window from the recorded HTTPS coordinator", async () => {
		const result = await refreshConfiguredScopeMembershipCache(db, config, { keysDir, dbPath });

		expect(result.status, JSON.stringify(result)).toBe("refreshed");
		expect(transitionedTransferAllowed(db, scope.scope_id, peer)).toBe(true);
	});
});
