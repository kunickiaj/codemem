import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { createCoordinatorApp } from "./coordinator-api.js";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	CANONICAL_PUBLIC_KEY,
	EXPECTED_KEY_ID,
} from "./coordinator-ed25519-key-id-test-fixtures.js";
import { SourceAttachmentOperations } from "./coordinator-source-attachment-operations.js";
import { ATTEMPTS } from "./coordinator-source-attachment-sql.js";
import type { CoordinatorScope, CoordinatorScopeMembership } from "./coordinator-store-contract.js";
import { readCoordinatorSyncConfig } from "./coordinator-sync-config.js";
import type { Database as CoreDatabase } from "./db.js";
import {
	installAuthoritativeLegacySourceHistory,
	LEGACY_SOURCE_HISTORY_SCHEMA_SQL,
	pinLegacySourceTransport,
	readLegacySourceHistoryState,
	releaseUncommittedLegacySourcePauses,
} from "./legacy-source-history-store.js";
import {
	clearRecipientPolicyDenyOverlay,
	putRecipientPolicyDenyOverlay,
} from "./recipient-policy-reconciliation.js";
import {
	fetchCoordinatorSourceHistory,
	getCachedScopeAuthorization,
	listCachedScopesForDevice,
	refreshConfiguredScopeMembershipCache,
	upsertCachedScopeMemberships,
} from "./scope-membership-cache.js";
import { refreshFixtureScopeMembershipCache as refreshScopeMembershipCache } from "./scope-membership-cache-test-fixtures.js";
import { endRetainedScopeAuthorization } from "./scope-membership-evidence.js";
import { verifySignature } from "./sync-auth.js";
import { fingerprintPublicKey } from "./sync-fingerprint.js";
import { ensureDeviceIdentity, loadPublicKey } from "./sync-identity.js";
import { initTestSchema } from "./test-utils.js";

function now(offsetMs = 0): string {
	return new Date(Date.UTC(2026, 4, 1, 12, 0, 0, offsetMs)).toISOString();
}

function scope(overrides: Partial<CoordinatorScope> = {}): CoordinatorScope {
	return {
		scope_id: "scope-acme",
		label: "Acme Work",
		kind: "team",
		authority_type: "coordinator",
		coordinator_id: "coord-a",
		group_id: "team-a",
		manifest_issuer_device_id: null,
		membership_epoch: 3,
		manifest_hash: "hash-scope",
		status: "active",
		created_at: now(),
		updated_at: now(),
		...overrides,
	};
}

function membership(
	overrides: Partial<CoordinatorScopeMembership> = {},
): CoordinatorScopeMembership {
	return {
		scope_id: "scope-acme",
		device_id: "device-a",
		role: "member",
		status: "active",
		membership_epoch: 3,
		coordinator_id: "coord-a",
		group_id: "team-a",
		manifest_issuer_device_id: null,
		manifest_hash: "hash-scope",
		signed_manifest_json: null,
		updated_at: now(),
		...overrides,
	};
}

function memberResponse() {
	return {
		authorization_version: 1,
		scope: scope(),
		items: [
			{
				membership: membership({ manifest_hash: "hash-scope" }),
				enrollment: {
					group_id: "team-a",
					device_id: "device-a",
					public_key: CANONICAL_PUBLIC_KEY,
					fingerprint: fingerprintPublicKey(CANONICAL_PUBLIC_KEY),
					identity_id: null,
					display_name: null,
					enabled: 1,
					created_at: now(),
				},
				key_id: EXPECTED_KEY_ID,
			},
		],
	};
}

let db: CoreDatabase | null = null;

afterEach(() => {
	vi.restoreAllMocks();
	db?.close();
	db = null;
});

function setup(path = ":memory:"): CoreDatabase {
	db = new Database(path);
	initTestSchema(db);
	return db;
}

describe("scope membership cache signed fixtures", () => {
	it("caches coordinator scopes and active memberships for deterministic device lookups", async () => {
		const local = setup();
		const result = await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [membership()],
			},
		});

		expect(result).toMatchObject({ status: "refreshed", coordinatorId: "coord-a" });
		const cached = listCachedScopesForDevice(local, "device-a", {
			now: new Date(now(1)),
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});
		expect(cached.freshness).toBe("fresh");
		expect(cached.memberships).toEqual([
			expect.objectContaining({
				scope_id: "scope-acme",
				device_id: "device-a",
				status: "active",
				scope: expect.objectContaining({ label: "Acme Work" }),
			}),
		]);
	});

	it("hydrates the cache through enrolled-device coordinator endpoints without an admin secret", async () => {
		const local = setup();
		const keysDir = mkdtempSync(join(tmpdir(), "codemem-scope-cache-keys-"));
		const previousFetch = globalThis.fetch;
		try {
			const seenUrls: string[] = [];
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				seenUrls.push(url);
				expect(init?.body ?? null).toBeNull();
				const headers = new Headers(init?.headers);
				expect(headers.get("X-Opencode-Device")).toBeTruthy();
				expect(headers.get("X-Opencode-Signature")).toBeTruthy();
				expect(headers.get("X-Opencode-Timestamp")).toBeTruthy();
				expect(headers.get("X-Opencode-Nonce")).toBeTruthy();
				if (url.endsWith("/v1/scopes?group_id=team-a")) {
					return new Response(JSON.stringify({ version: 1, items: [scope()] }), { status: 200 });
				}
				if (url.endsWith("/v1/scopes/scope-acme/members?group_id=team-a")) {
					return new Response(JSON.stringify(memberResponse()), { status: 200 });
				}
				return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
			}) as typeof fetch;

			const result = await refreshScopeMembershipCache(local, {
				groupIds: ["team-a"],
				coordinatorId: "https://coord.example.test",
				remoteUrl: "https://coord.example.test",
				adminSecret: null,
				keysDir,
				now: new Date(now()),
			});

			expect(result).toMatchObject({ status: "refreshed" });
			expect(seenUrls).toEqual([
				"https://coord.example.test/v1/scopes?group_id=team-a",
				"https://coord.example.test/v1/scopes/scope-acme/members?group_id=team-a",
			]);
			expect(
				getCachedScopeAuthorization(local, { deviceId: "device-a", scopeId: "scope-acme" }),
			).toMatchObject({ authorized: true, state: "authorized" });
		} finally {
			globalThis.fetch = previousFetch;
			rmSync(keysDir, { recursive: true, force: true });
		}
	});
});

const fixtureCoordinatorUrl = "https://coord.example.test";
const historyTarget = { groupId: "team-a", sourceScopeId: "scope-acme" };

interface SignedScopeFixture {
	local: CoreDatabase;
	store: BetterSqliteCoordinatorStore;
	deviceId: string;
	keysDir: string;
	request: typeof globalThis.fetch;
	fetch: MockInstance<typeof globalThis.fetch>;
}

async function withSignedScope(
	test: (fixture: SignedScopeFixture) => Promise<void>,
	{ fileBacked = false } = {},
) {
	const keysDir = mkdtempSync(join(tmpdir(), "codemem-scope-cache-api-"));
	const local = setup(fileBacked ? join(keysDir, "device.sqlite") : ":memory:");
	const store = new BetterSqliteCoordinatorStore(":memory:");
	vi.spyOn(Date, "now").mockReturnValue(Date.parse(now()));
	try {
		const [deviceId, fingerprint] = ensureDeviceIdentity(local, { keysDir });
		const publicKey = loadPublicKey(keysDir);
		if (!publicKey) throw new Error("Missing fixture public key");
		await store.createGroup("team-a");
		await store.enrollDevice("team-a", {
			deviceId,
			publicKey,
			fingerprint,
		});
		await store.createScope({
			groupId: "team-a",
			scopeId: "scope-acme",
			label: "Acme Work",
			coordinatorId: "coord-a",
			membershipEpoch: 3,
		});
		await store.grantScopeMembership({
			scopeId: "scope-acme",
			deviceId,
			effectId: "fixture-grant",
			membershipEpoch: 4,
		});
		vi.spyOn(store, "close").mockResolvedValue(undefined);
		const app = createCoordinatorApp({
			storeFactory: () => store,
			runtime: { now: () => now(), adminSecret: () => "fixture-admin" },
			requestVerifier: async (input) =>
				verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
			requestRateLimit: { limiter: { check: () => ({ allowed: true, retryAfterS: 1 }) } },
		});
		const request: typeof globalThis.fetch = async (input, init) =>
			app.request(String(input), init);
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(request);
		await test({ local, store, deviceId, keysDir, request, fetch });
	} finally {
		vi.restoreAllMocks();
		await store.close();
		local.close();
		db = null;
		rmSync(keysDir, { recursive: true, force: true });
	}
}

it("refreshes nonempty versioned snapshots from the real signed API into the legacy cache", () =>
	withSignedScope(async ({ local, keysDir, deviceId, fetch }) => {
		// Act: no injected fetchers or admin credentials; both GETs verify real signatures in-process.
		const result = await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			remoteUrl: fixtureCoordinatorUrl,
			keysDir,
			now: new Date(now()),
		});
		// Assert: member epoch may exceed scope epoch; it need not equal it.
		expect(result).toMatchObject({
			status: "refreshed",
			groups: [{ scopeCount: 1, membershipCount: 1 }],
		});
		expect(
			getCachedScopeAuthorization(local, {
				deviceId,
				scopeId: "scope-acme",
				now: new Date(now(1)),
			}),
		).toMatchObject({
			authorized: true,
			freshness: "fresh",
			membership: { membership_epoch: 4 },
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(
			local.prepare("SELECT name FROM sqlite_master WHERE name = 'legacy_source_fences'").get(),
		).toBeUndefined();
	}));

function readSourceHistory(
	{ local, keysDir }: SignedScopeFixture,
	baseUrl = fixtureCoordinatorUrl,
) {
	return fetchCoordinatorSourceHistory(local, baseUrl, historyTarget, { keysDir });
}

function fixtureAttachmentOperations({ store }: SignedScopeFixture) {
	const db = store.db;
	const run = ({ sql, values, read }: Parameters<DeviceRemovalBackend["all"]>[0]) => {
		const statement = db.prepare(sql);
		return read ? { results: statement.all(...values) } : { meta: statement.run(...values) };
	};
	return new SourceAttachmentOperations({
		all: async (statement) => run(statement),
		batch: async (statements) => db.transaction(() => statements.map(run)).immediate(),
	});
}

async function prepareHistoryFixture(fixture: SignedScopeFixture) {
	const { deviceId } = fixture;
	const ops = fixtureAttachmentOperations(fixture);
	const key = {
		...historyTarget,
		attemptId: "fixture-attempt",
		assignmentId: "fixture-assignment",
		destinationScopeId: `managed-project:${"a".repeat(64)}`,
	};
	const approval = await ops.preview(key, deviceId, { createDestination: true });
	if (!approval) throw new Error("expected isolated attachment approval");
	expect(
		await ops.prepareApproved(approval, {
			adminDeviceId: deviceId,
			expiresAtMs: Date.UTC(2099, 0),
		}),
	).toEqual({ kind: "prepared" });
	return key;
}

describe("explicit signed source history read", () => {
	it("returns the matched context without installing it", () =>
		withSignedScope(async (fixture) => {
			const { local, fetch, deviceId } = fixture;
			const empty = await readSourceHistory(fixture);
			if (!empty) throw new Error("fixture history unavailable");
			expect(empty.history).toMatchObject({
				...historyTarget,
				sourceGeneration: 0,
				entries: [],
				complete: true,
				version: 2,
			});
			const key = await prepareHistoryFixture(fixture);
			const fetched = await readSourceHistory(fixture);
			if (!fetched) throw new Error("fixture history unavailable");
			const { request, history } = fetched;
			expect(request).toEqual({ ...historyTarget, nonce: expect.any(String) });
			expect(request.nonce).not.toBe(empty.request.nonce);
			expect(history).toMatchObject({
				...historyTarget,
				request_nonce: request.nonce,
				complete: true,
				sourceGeneration: 1,
				entries: [{ key, state: "prepared", participantDeviceIds: [deviceId] }],
			});
			expect(fetch).toHaveBeenLastCalledWith(
				`${fixtureCoordinatorUrl}/v1/project-moves?group_id=team-a&source_scope_id=scope-acme`,
				expect.objectContaining({ redirect: "error", method: "GET" }),
			);
			expect(readLegacySourceHistoryState(local, historyTarget.sourceScopeId)).toEqual({
				kind: "untracked",
			});
			expect(
				local.prepare("SELECT name FROM sqlite_master WHERE name = 'legacy_source_fences'").get(),
			).toBeUndefined();
			local.exec(LEGACY_SOURCE_HISTORY_SCHEMA_SQL);
			installAuthoritativeLegacySourceHistory(local, history, request);
			expect(() =>
				installAuthoritativeLegacySourceHistory(local, empty.history, empty.request),
			).toThrow("legacy_source_history_stale");
			expect(readLegacySourceHistoryState(local, historyTarget.sourceScopeId)).toEqual({
				kind: "prepared",
				generation: 1,
				attemptId: key.attemptId,
			});
		}));

	it("rejects a previously valid response when the next request has a fresh nonce", () =>
		withSignedScope(async (fixture) => {
			const first = await readSourceHistory(fixture);
			expect(first?.history.sourceGeneration).toBe(0);
			fixture.fetch.mockResolvedValueOnce(Response.json(first?.history));
			await expect(readSourceHistory(fixture)).rejects.toThrow("legacy_source_history_unbound");
			expect(readLegacySourceHistoryState(fixture.local, historyTarget.sourceScopeId)).toEqual({
				kind: "untracked",
			});
		}));

	it.each([
		[{ complete: false }, "legacy_source_history_incomplete"],
		[{ sourceGeneration: 1 }, "legacy_source_history_incomplete"],
		[{ groupId: "another-group" }, "legacy_source_history_incomplete"],
		[{ sourceScopeId: "another-source" }, "legacy_source_history_incomplete"],
		[{ request_nonce: undefined }, "legacy_source_history_unbound"],
	])("rejects a response with changed %o", (change, error) =>
		withSignedScope(async (fixture) => {
			fixture.fetch.mockImplementationOnce(async (input, init) => {
				const signed = await fixture.request(input, init);
				expect(signed.status).toBe(200);
				return Response.json({ ...(await signed.json()), ...change });
			});
			await expect(readSourceHistory(fixture)).rejects.toThrow(error);
		}),
	);

	it("does not treat a legacy Project move list as complete source history", () =>
		withSignedScope(async (fixture) => {
			fixture.fetch.mockResolvedValueOnce(Response.json({ moves: [] }));
			await expect(readSourceHistory(fixture)).rejects.toThrow("legacy_source_history_unbound");
		}));

	it("reports unavailable storage without manufacturing or installing history", () =>
		withSignedScope(async (fixture) => {
			fixture.store.db.exec("DROP INDEX coordinator_source_attachment_pending");
			expect(await readSourceHistory(fixture)).toBeNull();
			expect(readLegacySourceHistoryState(fixture.local, historyTarget.sourceScopeId)).toEqual({
				kind: "untracked",
			});
		}));

	it("propagates authorization failure for a different source", () =>
		withSignedScope(async ({ local, keysDir }) => {
			await expect(
				fetchCoordinatorSourceHistory(
					local,
					fixtureCoordinatorUrl,
					{ ...historyTarget, sourceScopeId: "another-source" },
					{ keysDir },
				),
			).rejects.toThrow("(403)");
		}));

	it("does not send an authenticated request over HTTP or use an ambiguous base URL", () =>
		withSignedScope(async (fixture) => {
			await expect(readSourceHistory(fixture, "http://coord.example.test")).rejects.toThrow(
				"source_history_requires_https",
			);
			await expect(
				readSourceHistory(fixture, `${fixtureCoordinatorUrl}?group_id=wrong`),
			).rejects.toThrow("source_history_invalid_coordinator_url");
			expect(fixture.fetch).not.toHaveBeenCalled();
		}));
});

function optedInRefresh(
	{ local, keysDir }: SignedScopeFixture,
	legacySourcesByGroup = new Map([[historyTarget.groupId, new Set([historyTarget.sourceScopeId])]]),
) {
	return refreshScopeMembershipCache(local, {
		groupIds: [historyTarget.groupId],
		coordinatorId: "coord-a",
		remoteUrl: fixtureCoordinatorUrl,
		keysDir,
		legacySourcesByGroup,
		now: new Date(now()),
	});
}

function isHistoryRequest(input: unknown) {
	return new URL(String(input)).searchParams.has("source_scope_id");
}

const held = { kind: "history_required" };
const baseline = { kind: "installed", generation: 0 };

function historyState(fixture: SignedScopeFixture) {
	return readLegacySourceHistoryState(fixture.local, historyTarget.sourceScopeId);
}

it("recovers a pinned source with settings off only after current authenticated terminal history", () =>
	withSignedScope(async (fixture) => {
		const { local, keysDir, store, fetch, request } = fixture;
		const { groupId, sourceScopeId } = historyTarget;
		const key = await prepareHistoryFixture(fixture);
		pinLegacySourceTransport(local, fixtureCoordinatorUrl, groupId, new Set([sourceScopeId]));
		const config = readCoordinatorSyncConfig({
			sync_coordinator_url: fixtureCoordinatorUrl,
			sync_coordinator_group: groupId,
			sync_boundary_migration: "off",
		});
		const refresh = () =>
			refreshConfiguredScopeMembershipCache(local, config, {
				keysDir,
				onlyIfStale: true,
			});
		await refresh();
		expect(historyState(fixture)).toEqual({
			kind: "prepared",
			generation: 1,
			attemptId: key.attemptId,
		});
		store.db
			.prepare(`UPDATE ${ATTEMPTS} SET expires_at_ms = 1 WHERE attempt_id = ?`)
			.run(key.attemptId);
		expect(await fixtureAttachmentOperations(fixture).cancelExpired(key)).toEqual({
			kind: "cancelled",
		});
		fetch.mockImplementation(async (input, init) => {
			const response = await request(input, init);
			return isHistoryRequest(input)
				? Response.json({ ...(await response.json()), request_nonce: "older-request" })
				: response;
		});
		await refresh();
		expect(historyState(fixture)).toEqual(held);
		fetch.mockImplementation(request);
		await refresh();
		expect(historyState(fixture)).toEqual({ kind: "installed", generation: 1 });
	}));

it.each(["prepared", "committed"] as const)(
	"reads no history for a released Space while the coordinator's move is %s",
	(coordinatorState) =>
		withSignedScope(async (fixture) => {
			const { local, keysDir, fetch, request } = fixture;
			const { groupId, sourceScopeId } = historyTarget;
			await prepareHistoryFixture(fixture);
			// What 0.51 left behind: the Space pinned and its prepared move installed.
			pinLegacySourceTransport(local, fixtureCoordinatorUrl, groupId, new Set([sourceScopeId]));
			const config = readCoordinatorSyncConfig({
				sync_coordinator_url: fixtureCoordinatorUrl,
				sync_coordinator_group: groupId,
			});
			await refreshConfiguredScopeMembershipCache(local, config, { keysDir });
			expect(historyState(fixture)).toMatchObject({ kind: "prepared" });
			releaseUncommittedLegacySourcePauses(local);
			const historyReads: string[] = [];
			fetch.mockImplementation(async (input, init) => {
				const response = await request(input, init);
				if (!isHistoryRequest(input)) return response;
				historyReads.push(String(input));
				const body = await response.json();
				const entries = body.entries.map((entry: object) => ({
					...entry,
					state: coordinatorState,
				}));
				return Response.json({ ...body, entries });
			});

			await refreshConfiguredScopeMembershipCache(local, config, { keysDir });

			expect(historyReads).toEqual([]);
			expect(historyState(fixture)).toEqual({ kind: "installed", generation: 1 });
			expect(
				local.prepare("SELECT count(*) FROM legacy_source_cutoff_attempts").pluck().get(),
			).toBe(0);
		}),
);

describe("opted-in source history refresh", () => {
	it("holds the exact selected group and sources before requesting installed history", () =>
		withSignedScope(async (fixture) => {
			const { groupId, sourceScopeId } = historyTarget;
			const missing = "source-not-in-catalog";
			const unrelated = "unrefreshed-group-source";
			const selection = new Map([
				[groupId, new Set([sourceScopeId, missing])],
				["unrefreshed-group", new Set([unrelated])],
			]);
			const requested: string[] = [];
			fixture.fetch.mockImplementation(async (input, init) => {
				expect(historyState(fixture)).toEqual(held);
				if (isHistoryRequest(input)) requested.push(new URL(String(input)).search);
				return fixture.request(input, init);
			});
			await expect(optedInRefresh(fixture, selection)).resolves.toMatchObject({
				status: "refreshed",
				groups: [{ scopeCount: 1, membershipCount: 1 }],
			});
			expect(requested).toEqual(["?group_id=team-a&source_scope_id=scope-acme"]);
			expect(historyState(fixture)).toEqual(baseline);
			expect(readLegacySourceHistoryState(fixture.local, missing)).toEqual(held);
			expect(readLegacySourceHistoryState(fixture.local, unrelated)).toEqual({ kind: "untracked" });
		}));

	it("keeps an existing source held after a failed network refresh and database reopen", () =>
		withSignedScope(
			async (fixture) => {
				expect((await optedInRefresh(fixture)).status).toBe("refreshed");
				expect(historyState(fixture)).toEqual(baseline);
				fixture.fetch.mockImplementationOnce(async () => {
					expect(historyState(fixture)).toEqual(held);
					throw new Error("fixture network unavailable");
				});
				expect((await optedInRefresh(fixture)).status).toBe("stale");
				const reopened = new Database(fixture.local.name, { readonly: true, fileMustExist: true });
				try {
					expect(readLegacySourceHistoryState(reopened, historyTarget.sourceScopeId)).toEqual(held);
				} finally {
					reopened.close();
				}
				expect((await optedInRefresh(fixture)).status).toBe("refreshed");
				expect(historyState(fixture)).toEqual(baseline);
			},
			{ fileBacked: true },
		));

	it("does not fetch or install history from an unbound membership refresh", () =>
		withSignedScope(async (fixture) => {
			fixture.fetch.mockImplementationOnce(async (input, init) => {
				const catalog = await fixture.request(input, init);
				return Response.json({ ...(await catalog.json()), request_nonce: undefined });
			});
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			expect(historyState(fixture)).toEqual(held);
			expect(fixture.fetch).toHaveBeenCalledTimes(2);
		}));

	it.each([
		[{ groupId: "wrong-group" }],
		[{ sourceScopeId: "wrong-source" }],
		[{ request_nonce: "previous-request" }],
		[{ complete: false }],
	])("keeps the hold for invalid history %o while refreshing legacy membership", (change) =>
		withSignedScope(async (fixture) => {
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			fixture.fetch.mockImplementation(async (input, init) => {
				const response = await fixture.request(input, init);
				if (!isHistoryRequest(input)) return response;
				expect(response.status).toBe(200);
				return Response.json({ ...(await response.json()), ...change });
			});
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			expect(historyState(fixture)).toEqual(held);
		}),
	);

	it("does not clear a hold using lower-generation history bound to a fresh request", () =>
		withSignedScope(async (fixture) => {
			const empty = await readSourceHistory(fixture);
			if (!empty) throw new Error("fixture history unavailable");
			const key = await prepareHistoryFixture(fixture);
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			expect(historyState(fixture)).toMatchObject({
				kind: "prepared",
				generation: 1,
				attemptId: key.attemptId,
			});
			fixture.fetch.mockImplementation(async (input, init) => {
				const response = await fixture.request(input, init);
				if (!isHistoryRequest(input)) return response;
				const { request_nonce } = await response.json();
				return Response.json({ ...empty.history, request_nonce });
			});
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			expect(historyState(fixture)).toEqual(held);
			fixture.fetch.mockImplementation(fixture.request);
			expect((await optedInRefresh(fixture)).status).toBe("refreshed");
			expect(historyState(fixture)).toMatchObject({ kind: "prepared", generation: 1 });
		}));
});

describe("overlapping source history refreshes", () => {
	it("does not install history when a local removal supersedes the membership snapshot", () =>
		withSignedScope(async (fixture) => {
			fixture.fetch.mockImplementation(async (input, init) => {
				const response = await fixture.request(input, init);
				if (isHistoryRequest(input))
					fixture.local
						.transaction(() => endRetainedScopeAuthorization(fixture.local, [fixture.deviceId]))
						.immediate();
				return response;
			});
			await expect(optedInRefresh(fixture)).resolves.toMatchObject({
				status: "stale",
				groups: [{ error: "Current scope snapshot superseded by a device removal." }],
			});
			expect(historyState(fixture)).toEqual(held);
		}));

	it("does not let delayed history clear a hold from a newer refresh with unavailable history", () =>
		withSignedScope(async (fixture) => {
			const waiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let historyReads = 0;
			fixture.fetch.mockImplementation(async (input, init) => {
				if (!isHistoryRequest(input)) return fixture.request(input, init);
				if (++historyReads !== 1) return new Response(null, { status: 503 });
				const response = await fixture.request(input, init);
				waiting.resolve();
				await release.promise;
				return response;
			});
			const older = optedInRefresh(fixture);
			try {
				await Promise.race([
					waiting.promise,
					older.then(() => {
						throw new Error("older refresh did not request history");
					}),
				]);
				expect((await optedInRefresh(fixture)).status).toBe("refreshed");
				expect(historyState(fixture)).toEqual(held);
			} finally {
				release.resolve();
				await older;
			}
			expect((await older).status).toBe("stale");
			expect(historyState(fixture)).toEqual(held);
		}));

	it("keeps a newer hold when the older refresh finishes first", () =>
		withSignedScope(async (fixture) => {
			const olderFetched = Promise.withResolvers<void>();
			const newerFetching = Promise.withResolvers<void>();
			const releaseOlder = Promise.withResolvers<void>();
			const releaseNewer = Promise.withResolvers<void>();
			let historyReads = 0;
			fixture.fetch.mockImplementation(async (input, init) => {
				if (!isHistoryRequest(input)) return fixture.request(input, init);
				if (++historyReads === 1) {
					const response = await fixture.request(input, init);
					olderFetched.resolve();
					await releaseOlder.promise;
					return response;
				}
				newerFetching.resolve();
				await releaseNewer.promise;
				return new Response(null, { status: 503 });
			});
			const older = optedInRefresh(fixture);
			let newer: ReturnType<typeof optedInRefresh> | undefined;
			try {
				await Promise.race([olderFetched.promise, older]);
				newer = optedInRefresh(fixture);
				await Promise.race([newerFetching.promise, newer]);
				releaseOlder.resolve();
				expect((await older).status).toBe("stale");
				expect(historyState(fixture)).toEqual(held);
			} finally {
				releaseOlder.resolve();
				releaseNewer.resolve();
				await Promise.all([older, newer]);
			}
			expect(historyState(fixture)).toEqual(held);
		}));
});

it.each([
	["unversioned catalog", { items: [scope()] }, memberResponse()],
	["unsupported catalog", { version: 2, items: [scope()] }, memberResponse()],
	["malformed catalog", { version: 1, items: [null] }, memberResponse()],
	["raw members", { version: 1, items: [scope()] }, { items: [membership()] }],
	[
		"unsupported members",
		{ version: 1, items: [scope()] },
		{ ...memberResponse(), authorization_version: 2 },
	],
	[
		"malformed member",
		{ version: 1, items: [scope()] },
		{ ...memberResponse(), items: [{ membership: {} }] },
	],
	[
		"duplicate member",
		{ version: 1, items: [scope()] },
		{ ...memberResponse(), items: [...memberResponse().items, ...memberResponse().items] },
	],
	[
		"catalog snapshot source mismatch",
		{ version: 1, items: [scope()] },
		{ ...memberResponse(), scope: scope({ coordinator_id: "foreign" }) },
	],
])("rejects %s without replacing the last successful cache", async (_name, catalog, members) => {
	// Arrange: preserve prior success through the public lookup API, without querying private tables.
	const local = setup();
	await refreshScopeMembershipCache(local, {
		groupIds: ["team-a"],
		coordinatorId: "coord-a",
		now: new Date(now()),
		fetchers: { listScopes: async () => [scope()], listMemberships: async () => [membership()] },
	});
	const before = listCachedScopesForDevice(local, "device-a", { now: new Date(now()) });
	const keysDir = mkdtempSync(join(tmpdir(), "codemem-scope-cache-invalid-"));
	vi.spyOn(globalThis, "fetch").mockImplementation(
		async (input) =>
			new Response(JSON.stringify(String(input).includes("/members?") ? members : catalog)),
	);
	try {
		// Act
		const result = await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			remoteUrl: "https://coord.example.test",
			keysDir,
			now: new Date(now(2)),
		});
		const after = listCachedScopesForDevice(local, "device-a", { now: new Date(now(3)) });
		// Assert
		expect(result.status).toBe("stale");
		expect(after.freshness).toBe("stale");
		expect(after.memberships).toEqual(before.memberships);
		expect(after.cacheStates[0]?.last_success_at).toBe(before.cacheStates[0]?.last_success_at);
	} finally {
		rmSync(keysDir, { recursive: true, force: true });
	}
});

describe("scope membership cache", () => {
	it("keeps cached authorization visible as stale when coordinator refresh fails", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [membership()],
			},
		});

		const stale = await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(2)),
			fetchers: {
				listScopes: async () => {
					throw new Error("coordinator offline");
				},
				listMemberships: async () => [],
			},
		});

		expect(stale.status).toBe("stale");
		const cached = listCachedScopesForDevice(local, "device-a", {
			now: new Date(now(3)),
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});
		expect(cached.freshness).toBe("stale");
		expect(cached.memberships).toHaveLength(1);

		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(4)),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [membership()],
			},
		});

		expect(
			listCachedScopesForDevice(local, "device-a", {
				now: new Date(now(5)),
				authority: { coordinatorId: "coord-a", groupId: "team-a" },
			}).freshness,
		).toBe("fresh");
	});
});

describe("scope membership cache policy denial", () => {
	it("keeps an exact policy deny ahead of stale active membership until foundation clearing", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope(), scope({ scope_id: "scope-oss" })],
				listMemberships: async (_groupId, scopeId) => [
					membership({ scope_id: scopeId }),
					membership({ scope_id: scopeId, device_id: "device-b" }),
				],
			},
		});
		putRecipientPolicyDenyOverlay(local, {
			canonicalProjectIdentity: "project:acme",
			scopeId: "scope-acme",
			deviceId: "device-a",
			generation: 7,
			reasonCode: "pending_revoke",
			now: now(1),
		});

		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(2)),
			fetchers: {
				listScopes: async () => {
					throw new Error("coordinator offline");
				},
				listMemberships: async () => [],
			},
		});

		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
				now: new Date(now(60_000)),
			}),
		).toMatchObject({ authorized: false, state: "policy_denied", freshness: "stale" });
		expect(
			getCachedScopeAuthorization(local, { deviceId: "device-a", scopeId: "scope-oss" }),
		).toMatchObject({ authorized: true, state: "authorized" });
		expect(
			getCachedScopeAuthorization(local, { deviceId: "device-b", scopeId: "scope-acme" }),
		).toMatchObject({ authorized: true, state: "authorized" });
		expect(
			listCachedScopesForDevice(local, "device-a").memberships.map((item) => item.scope_id),
		).toEqual(["scope-oss"]);
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(3)),
			fetchers: {
				listScopes: async () => [scope({ membership_epoch: 8 }), scope({ scope_id: "scope-oss" })],
				listMemberships: async (_groupId, scopeId) =>
					scopeId === "scope-acme"
						? [membership({ device_id: "device-b", membership_epoch: 8 })]
						: [
								membership({ scope_id: scopeId }),
								membership({ scope_id: scopeId, device_id: "device-b" }),
							],
			},
		});
		expect(
			getCachedScopeAuthorization(local, { deviceId: "device-a", scopeId: "scope-acme" }),
		).toMatchObject({ authorized: false, state: "policy_denied" });

		expect(
			clearRecipientPolicyDenyOverlay(local, {
				canonicalProjectIdentity: "project:acme",
				scopeId: "scope-acme",
				deviceId: "device-a",
				verifiedGeneration: 8,
			}),
		).toBe(true);
		expect(
			getCachedScopeAuthorization(local, { deviceId: "device-a", scopeId: "scope-acme" }),
		).toMatchObject({ authorized: false, state: "revoked" });
	});
});

describe("scope membership cache authority mapping", () => {
	it("filters device lookups by requested coordinator and group authority", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a", "team-b"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async (groupId) => [
					scope({
						scope_id: groupId === "team-a" ? "scope-acme" : "scope-oss",
						group_id: groupId,
					}),
				],
				listMemberships: async (groupId, scopeId) => [
					membership({ group_id: groupId, scope_id: scopeId }),
				],
			},
		});

		const teamA = listCachedScopesForDevice(local, "device-a", {
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});
		const teamB = listCachedScopesForDevice(local, "device-a", {
			authority: { coordinatorId: "coord-a", groupId: "team-b" },
		});

		expect(teamA.memberships.map((item) => item.scope_id)).toEqual(["scope-acme"]);
		expect(teamB.memberships.map((item) => item.scope_id)).toEqual(["scope-oss"]);
	});

	it("normalizes null legacy coordinator source with an explicit group", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "https://coord.example",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope({ coordinator_id: null })],
				listMemberships: async () => [membership({ coordinator_id: null })],
			},
		});

		const authorization = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
			now: new Date(now(1)),
		});
		expect(authorization).toMatchObject({ authorized: true, freshness: "fresh" });
		expect(authorization.membership).toMatchObject({
			coordinator_id: "https://coord.example",
			group_id: "team-a",
		});
	});
});

describe("scope membership cache missing authorization", () => {
	it("distinguishes fresh no-authorization from stale unknown authorization", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [],
			},
		});

		const freshMiss = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
			now: new Date(now(1)),
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});
		expect(freshMiss).toMatchObject({
			authorized: false,
			state: "not_authorized",
			freshness: "fresh",
		});

		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(2)),
			fetchers: {
				listScopes: async () => {
					throw new Error("coordinator offline");
				},
				listMemberships: async () => [],
			},
		});

		const staleMiss = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
			now: new Date(now(3)),
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});
		expect(staleMiss).toMatchObject({
			authorized: false,
			state: "not_authorized",
			freshness: "stale",
		});
	});
});

describe("scope membership cache omission reconciliation", () => {
	it("reconciles removed memberships on a successful authoritative refresh", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [membership()],
			},
		});
		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
				now: new Date(now(1)),
			}).authorized,
		).toBe(true);

		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(2)),
			fetchers: {
				listScopes: async () => [scope({ membership_epoch: 4 })],
				listMemberships: async () => [],
			},
		});

		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
				now: new Date(now(3)),
			}),
		).toMatchObject({ authorized: false, state: "revoked", freshness: "fresh" });
	});

	it("reconciles omitted scopes on a successful authoritative refresh", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope()],
				listMemberships: async () => [membership()],
			},
		});

		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(1)),
			fetchers: {
				listScopes: async () => [],
				listMemberships: async () => [],
			},
		});

		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
				now: new Date(now(2)),
			}),
		).toMatchObject({ authorized: false, state: "scope_inactive", freshness: "fresh" });
		expect(listCachedScopesForDevice(local, "device-a").memberships).toEqual([]);
	});

	it("does not re-archive a scope that stays omitted", async () => {
		const local = setup();
		const refresh = (offsetMs: number, scopes: CoordinatorScope[]) =>
			refreshScopeMembershipCache(local, {
				groupIds: ["team-a"],
				coordinatorId: "coord-a",
				now: new Date(now(offsetMs)),
				fetchers: {
					listScopes: async () => scopes,
					listMemberships: async () => (scopes.length > 0 ? [membership()] : []),
				},
			});
		const archivedScope = () =>
			local
				.prepare("SELECT status, updated_at FROM replication_scopes WHERE scope_id = 'scope-acme'")
				.get();
		await refresh(0, [scope()]);
		await refresh(1, []);
		const firstArchive = archivedScope();

		await refresh(2, []);

		expect(firstArchive).toEqual({ status: "archived", updated_at: now(1) });
		expect(archivedScope()).toEqual(firstArchive);
	});

	it("restores unchanged peer memberships when an enrolled device regains scope visibility", async () => {
		const local = setup();
		const fetch = async (visible: boolean) =>
			refreshScopeMembershipCache(local, {
				groupIds: ["team-a"],
				coordinatorId: "coord-a",
				now: new Date(now(visible ? 2 : 1)),
				fetchers: {
					listScopes: async () => (visible ? [scope()] : []),
					listMemberships: async () => [membership(), membership({ device_id: "device-peer" })],
				},
			});

		await fetch(true);
		await fetch(false);
		await fetch(true);

		expect(
			getCachedScopeAuthorization(local, { deviceId: "device-a", scopeId: "scope-acme" }),
		).toMatchObject({ authorized: true, state: "authorized" });
		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-peer",
				scopeId: "scope-acme",
			}),
		).toMatchObject({ authorized: true, state: "authorized" });
	});
});

describe("scope membership cache revocation epochs", () => {
	it.each([7, 8])("does not let active epoch %s resurrect an epoch 8 revocation", (epoch) => {
		const local = setup();
		upsertCachedScopeMemberships(local, [membership({ membership_epoch: 8, status: "revoked" })]);
		upsertCachedScopeMemberships(local, [
			membership({ membership_epoch: epoch, status: "active" }),
		]);

		const authorization = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
		});
		expect(authorization).toMatchObject({
			authorized: false,
			state: "revoked",
		});
	});

	it("allows regrant only when the membership epoch advances", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope({ membership_epoch: 9 })],
				listMemberships: async () => [],
			},
		});
		upsertCachedScopeMemberships(local, [membership({ membership_epoch: 8, status: "revoked" })]);
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now(1)),
			fetchers: {
				listScopes: async () => [scope({ membership_epoch: 9 })],
				listMemberships: async () => [membership({ membership_epoch: 9, status: "active" })],
			},
		});

		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
				now: new Date(now(2)),
			}),
		).toMatchObject({ authorized: true, state: "authorized" });
	});
});

describe("scope membership cache authorization lookups", () => {
	it("detects stale membership epochs without listing the scope as authorized", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-a"],
			coordinatorId: "coord-a",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope({ membership_epoch: 5 })],
				listMemberships: async () => [],
			},
		});
		// A legacy row is inserted directly to test lookup, not trusted current authorization.
		upsertCachedScopeMemberships(local, [membership({ membership_epoch: 3 })]);

		expect(
			getCachedScopeAuthorization(local, {
				deviceId: "device-a",
				scopeId: "scope-acme",
			}),
		).toMatchObject({
			authorized: false,
			state: "stale_epoch",
			epoch: { membership_epoch: 3, required_epoch: 5, stale: true },
		});
		expect(listCachedScopesForDevice(local, "device-a").memberships).toEqual([]);
	});

	it("includes revocation limitation payloads for revoked memberships", () => {
		const local = setup();
		upsertCachedScopeMemberships(local, [membership({ membership_epoch: 8, status: "revoked" })]);

		const authorization = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
		});

		expect(authorization.revocation).toEqual({
			scope_id: "scope-acme",
			device_id: "device-a",
			membership_epoch: 8,
			prevents_future_sync: true,
			deletes_already_copied_data: false,
			message:
				"Revocation blocks future sync for this Space. It does not remove data already copied to the revoked device; offline devices, backups, copied databases, malicious peers, or old versions may retain data.",
		});
	});

	it("does not authorize active memberships when scope metadata is missing", () => {
		const local = setup();
		upsertCachedScopeMemberships(local, [membership()]);

		const authorization = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
		});

		expect(authorization).toMatchObject({
			authorized: false,
			state: "scope_unknown",
			freshness: "unknown",
			scope: null,
		});
		expect(listCachedScopesForDevice(local, "device-a").memberships).toEqual([]);
	});

	it("does not authorize a membership from a different requested authority", async () => {
		const local = setup();
		await refreshScopeMembershipCache(local, {
			groupIds: ["team-b"],
			coordinatorId: "coord-b",
			now: new Date(now()),
			fetchers: {
				listScopes: async () => [scope({ coordinator_id: "coord-b", group_id: "team-b" })],
				listMemberships: async () => [
					membership({ coordinator_id: "coord-b", group_id: "team-b" }),
				],
			},
		});

		const authorization = getCachedScopeAuthorization(local, {
			deviceId: "device-a",
			scopeId: "scope-acme",
			authority: { coordinatorId: "coord-a", groupId: "team-a" },
		});

		expect(authorization).toMatchObject({
			authorized: false,
			state: "not_authorized",
			scope: null,
		});
	});
});
